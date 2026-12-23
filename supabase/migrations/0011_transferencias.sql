-- ============================================================
-- 0011 · Transferencias entre almacenes (TOs)
--
--   - Rol 'supply_chain': captura solicitudes, autoriza cambios y cancela.
--   - transferencias / _lineas / _lotes / _cambios / _eventos.
--   - transferencia_crear() y transferencia_aplicar(): únicas escrituras del
--     backend. Guardan el cambio y su evento en la misma transacción.
--
-- `version` evita que dos personas (o un reintento) escriban sobre el mismo
-- estado: aplicar con una versión vieja falla con errcode WM409.
-- `operacion` guarda la llamada a NetSuite en curso, para poder retomarla si
-- se corta a la mitad.
--
-- Los ids *_ns_id, articulo_id, lote_id, to_id e if_id son internalid de NetSuite.
-- Solo service role, como el resto. Idempotente.
-- ============================================================

begin;

insert into roles (clave, nombre, descripcion)
select 'supply_chain', 'Supply Chain',
       'Transferencias entre almacenes: solicitudes, autorización de cambios y cancelación'
where not exists (select 1 from roles where clave = 'supply_chain');

create table if not exists transferencias (
  id bigserial primary key,
  -- Identifica la operación en NetSuite (externalid): única entre ambientes
  clave uuid unique not null default gen_random_uuid(),
  folio text unique not null,
  version int not null default 1,
  estado text not null default 'solicitada' check (estado in (
    'solicitada','por_autorizar','en_revision','por_aprobar',
    'preparada','en_riel','enviada','cancelada')),
  origen_ns_id text not null,
  origen_nombre text not null,
  destino_ns_id text not null,
  destino_nombre text not null,
  solicitado_por text not null,
  notas text,
  requiere_aprobacion boolean not null default false,
  operacion jsonb,
  to_id text,
  to_tranid text,
  if_id text,
  if_tranid text,
  if_intento int not null default 1,
  motivo_cancelacion text,
  creado_por bigint references usuarios (id) on delete set null,
  ultimo_avance_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (origen_ns_id <> destino_ns_id)
);

create index if not exists idx_transferencias_estado on transferencias (estado, updated_at desc);
create unique index if not exists idx_transferencias_to on transferencias (to_id) where to_id is not null;
create unique index if not exists idx_transferencias_if on transferencias (if_id) where if_id is not null;

create table if not exists transferencia_lineas (
  id bigserial primary key,
  transferencia_id bigint not null references transferencias (id) on delete cascade,
  articulo_id text not null,
  sku text not null,
  descripcion text,
  m2_solicitados numeric(14,5) not null check (m2_solicitados > 0),
  variacion_pct numeric(5,2) not null check (variacion_pct between 0 and 100),
  unique (transferencia_id, articulo_id)
);

create table if not exists transferencia_lotes (
  id bigserial primary key,
  transferencia_id bigint not null references transferencias (id) on delete cascade,
  linea_id bigint not null references transferencia_lineas (id) on delete cascade,
  lote_id text not null,
  lote text not null,
  m2 numeric(14,5) not null check (m2 > 0),
  -- sugerido: propuesto por Supply Chain, sin apartar
  -- apartado: va en la transferencia · propuesto: apartado mientras se decide un cambio
  estado text not null check (estado in ('sugerido','apartado','propuesto','liberado')),
  es_sugerido boolean not null default false,
  placas int check (placas > 0),
  revisado_por bigint references usuarios (id) on delete set null,
  revisado_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists idx_transferencia_lotes_linea on transferencia_lotes (linea_id);
create unique index if not exists idx_transferencia_lotes_vigente
  on transferencia_lotes (transferencia_id, lote_id) where estado <> 'liberado';

create table if not exists transferencia_cambios (
  id bigserial primary key,
  transferencia_id bigint not null references transferencias (id) on delete cascade,
  linea_id bigint not null references transferencia_lineas (id) on delete cascade,
  tipo text not null check (tipo in ('sustituir','agregar','quitar','ajustar')),
  original_id bigint references transferencia_lotes (id) on delete cascade,
  nuevo_lote_id text,
  nuevo_lote text,
  m2 numeric(14,5) check (m2 > 0),
  placas int check (placas > 0),
  motivo text not null,
  estado text not null default 'pendiente'
    check (estado in ('pendiente','aprobado','rechazado','cancelado')),
  propuesto_por bigint references usuarios (id) on delete set null,
  decidido_por bigint references usuarios (id) on delete set null,
  decidido_at timestamptz,
  comentario text,
  created_at timestamptz not null default now()
);

create index if not exists idx_transferencia_cambios_transferencia on transferencia_cambios (transferencia_id);
create unique index if not exists idx_transferencia_cambios_original
  on transferencia_cambios (original_id) where estado = 'pendiente';

create table if not exists transferencia_eventos (
  id bigserial primary key,
  transferencia_id bigint not null references transferencias (id) on delete cascade,
  evento text not null,
  actor_id bigint references usuarios (id) on delete set null,
  datos jsonb not null default '{}',
  created_at timestamptz not null default now()
);

create index if not exists idx_transferencia_eventos_transferencia
  on transferencia_eventos (transferencia_id, id);

-- ============================================================
-- Crear solicitud: cabecera, líneas, lotes sugeridos y evento
-- p_lineas: [{ articulo_id, sku, descripcion, m2_solicitados, variacion_pct,
--              lotes: [{ lote_id, lote, m2 }] }]
-- ============================================================
create or replace function public.transferencia_crear(p_datos jsonb, p_lineas jsonb, p_actor bigint)
returns public.transferencias
language plpgsql
set search_path = ''
as $$
declare
  v_prefijo text := 'TR-' || to_char(now(), 'YYYY') || '-';
  v_seq int;
  v_t public.transferencias;
  v_linea jsonb;
  v_linea_id bigint;
begin
  if coalesce(jsonb_array_length(p_lineas), 0) = 0 then
    raise exception 'La solicitud no tiene materiales' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(hashtext('transferencias_folio'));
  select coalesce(max((substring(folio from '[0-9]+$'))::int), 0) + 1 into v_seq
    from public.transferencias where folio like v_prefijo || '%';

  insert into public.transferencias (
    folio, origen_ns_id, origen_nombre, destino_ns_id, destino_nombre, solicitado_por, notas, creado_por
  ) values (
    v_prefijo || lpad(v_seq::text, greatest(4, length(v_seq::text)), '0'),
    p_datos->>'origen_ns_id', p_datos->>'origen_nombre',
    p_datos->>'destino_ns_id', p_datos->>'destino_nombre',
    p_datos->>'solicitado_por', p_datos->>'notas', p_actor
  ) returning * into v_t;

  for v_linea in select * from jsonb_array_elements(p_lineas) loop
    insert into public.transferencia_lineas (
      transferencia_id, articulo_id, sku, descripcion, m2_solicitados, variacion_pct
    ) values (
      v_t.id, v_linea->>'articulo_id', v_linea->>'sku', v_linea->>'descripcion',
      (v_linea->>'m2_solicitados')::numeric, (v_linea->>'variacion_pct')::numeric
    ) returning id into v_linea_id;

    insert into public.transferencia_lotes (transferencia_id, linea_id, lote_id, lote, m2, estado, es_sugerido)
    select v_t.id, v_linea_id, x->>'lote_id', x->>'lote', (x->>'m2')::numeric, 'sugerido', true
      from jsonb_array_elements(coalesce(v_linea->'lotes', '[]')) x;
  end loop;

  insert into public.transferencia_eventos (transferencia_id, evento, actor_id, datos)
  values (v_t.id, 'solicitud_creada', p_actor, jsonb_build_object('solicitud', p_datos, 'lineas', p_lineas));

  return v_t;
end;
$$;

-- ============================================================
-- Aplicar un cambio y su evento.
-- p_cabecera: columnas de transferencias que cambian.
-- p_lotes / p_cambios: filas parciales; con id actualizan, sin id insertan.
-- ============================================================
create or replace function public.transferencia_aplicar(
  p_id bigint,
  p_version int,
  p_evento text,
  p_actor bigint,
  p_cabecera jsonb default '{}',
  p_lotes jsonb default '[]',
  p_cambios jsonb default '[]',
  p_datos jsonb default '{}'
)
returns public.transferencias
language plpgsql
set search_path = ''
as $$
declare
  v_antes public.transferencias;
  v_t public.transferencias;
  v_fila jsonb;
  v_lote public.transferencia_lotes;
  v_cambio public.transferencia_cambios;
  v_previos jsonb;
begin
  select * into v_antes from public.transferencias where id = p_id for update;
  if not found then
    raise exception 'La transferencia % no existe', p_id using errcode = 'WM404';
  end if;
  if v_antes.version <> p_version then
    raise exception 'La transferencia cambió mientras se procesaba' using errcode = 'WM409';
  end if;

  -- Estado previo de los lotes que cambian, para la auditoría
  select coalesce(jsonb_agg(jsonb_build_object('id', l.id, 'lote', l.lote, 'm2', l.m2, 'estado', l.estado)), '[]')
    into v_previos
    from public.transferencia_lotes l
   where l.transferencia_id = p_id
     and l.id in (select (x->>'id')::bigint from jsonb_array_elements(p_lotes) x where x ? 'id');

  v_t := jsonb_populate_record(v_antes, p_cabecera);
  update public.transferencias set
    estado = v_t.estado,
    requiere_aprobacion = v_t.requiere_aprobacion,
    operacion = nullif(v_t.operacion, 'null'::jsonb),
    to_id = v_t.to_id,
    to_tranid = v_t.to_tranid,
    if_id = v_t.if_id,
    if_tranid = v_t.if_tranid,
    if_intento = v_t.if_intento,
    motivo_cancelacion = v_t.motivo_cancelacion,
    version = v_antes.version + 1,
    updated_at = now(),
    -- Un intento contra NetSuite no cuenta como avance para la alerta
    ultimo_avance_at = case when p_evento in ('operacion_iniciada', 'operacion_fallida')
                            then v_antes.ultimo_avance_at else now() end
  where id = p_id
  returning * into v_t;

  for v_fila in select * from jsonb_array_elements(p_lotes) loop
    if v_fila ? 'id' then
      select * into v_lote from public.transferencia_lotes
       where id = (v_fila->>'id')::bigint and transferencia_id = p_id;
      if not found then
        raise exception 'El lote % no es de la transferencia %', v_fila->>'id', p_id using errcode = '22023';
      end if;
      v_lote := jsonb_populate_record(v_lote, v_fila);
      update public.transferencia_lotes set
        m2 = v_lote.m2, estado = v_lote.estado, es_sugerido = v_lote.es_sugerido,
        placas = v_lote.placas, revisado_por = v_lote.revisado_por, revisado_at = v_lote.revisado_at
      where id = v_lote.id;
    else
      insert into public.transferencia_lotes (
        transferencia_id, linea_id, lote_id, lote, m2, estado, es_sugerido, placas, revisado_por, revisado_at
      )
      select p_id, li.id, v_fila->>'lote_id', v_fila->>'lote', (v_fila->>'m2')::numeric, v_fila->>'estado',
             coalesce((v_fila->>'es_sugerido')::boolean, false), (v_fila->>'placas')::int,
             (v_fila->>'revisado_por')::bigint, (v_fila->>'revisado_at')::timestamptz
        from public.transferencia_lineas li
       where li.id = (v_fila->>'linea_id')::bigint and li.transferencia_id = p_id;
      if not found then
        raise exception 'La línea % no es de la transferencia %', v_fila->>'linea_id', p_id using errcode = '22023';
      end if;
    end if;
  end loop;

  for v_fila in select * from jsonb_array_elements(p_cambios) loop
    if v_fila ? 'id' then
      select * into v_cambio from public.transferencia_cambios
       where id = (v_fila->>'id')::bigint and transferencia_id = p_id;
      if not found then
        raise exception 'El cambio % no es de la transferencia %', v_fila->>'id', p_id using errcode = '22023';
      end if;
      v_cambio := jsonb_populate_record(v_cambio, v_fila);
      update public.transferencia_cambios set
        estado = v_cambio.estado, comentario = v_cambio.comentario,
        decidido_por = p_actor, decidido_at = now()
      where id = v_cambio.id;
    else
      insert into public.transferencia_cambios (
        transferencia_id, linea_id, tipo, original_id, nuevo_lote_id, nuevo_lote, m2, placas, motivo, propuesto_por
      )
      select p_id, li.id, v_fila->>'tipo', (v_fila->>'original_id')::bigint, v_fila->>'nuevo_lote_id',
             v_fila->>'nuevo_lote', (v_fila->>'m2')::numeric, (v_fila->>'placas')::int, v_fila->>'motivo', p_actor
        from public.transferencia_lineas li
       where li.id = (v_fila->>'linea_id')::bigint and li.transferencia_id = p_id;
      if not found then
        raise exception 'La línea % no es de la transferencia %', v_fila->>'linea_id', p_id using errcode = '22023';
      end if;
    end if;
  end loop;

  insert into public.transferencia_eventos (transferencia_id, evento, actor_id, datos)
  values (p_id, p_evento, p_actor, p_datos || jsonb_strip_nulls(jsonb_build_object(
    'estado_antes', v_antes.estado,
    'estado_despues', v_t.estado,
    'lotes_antes', nullif(v_previos, '[]'),
    'lotes', nullif(p_lotes, '[]'),
    'cambios', nullif(p_cambios, '[]'))));

  return v_t;
end;
$$;

revoke all on function public.transferencia_crear(jsonb, jsonb, bigint) from public, anon, authenticated;
revoke all on function public.transferencia_aplicar(bigint, int, text, bigint, jsonb, jsonb, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.transferencia_crear(jsonb, jsonb, bigint) to service_role;
grant execute on function public.transferencia_aplicar(bigint, int, text, bigint, jsonb, jsonb, jsonb, jsonb) to service_role;

alter table transferencias         enable row level security;
alter table transferencia_lineas   enable row level security;
alter table transferencia_lotes    enable row level security;
alter table transferencia_cambios  enable row level security;
alter table transferencia_eventos  enable row level security;

revoke all on transferencias, transferencia_lineas, transferencia_lotes,
              transferencia_cambios, transferencia_eventos from anon, authenticated;

commit;
