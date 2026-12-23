/**
 * Transferencias entre almacenes (TOs).
 *
 * Cada acción valida el estado, calcula las filas que cambian y las guarda con
 * su evento en una sola transacción (RPC transferencia_aplicar, migración 0011).
 *
 * Si la acción toca NetSuite, primero se guarda en `operacion` lo que se va a
 * hacer y lo que se aplicará al terminar. Mientras exista, la transferencia no
 * admite otra acción; si la llamada se corta, reintentar() la repite tal cual.
 * Todos los pasos se pueden repetir sin duplicar registros.
 */

const supabase = require('../config/supabase');
const netsuite = require('./netsuiteTransferService');
const reglas = require('./transferenciasReglas');
const { medirPlacas } = require('./loteParser');
const { getExistencias } = require('./existenciasService');
const { obtenerNombreUbicacion } = require('./casosService');
const { esVisibleParaUbicacion } = require('./locationScope');

const { EPS, redondear, lotesEn, todosLosLotes, cambiosPendientes, normalizarLote } = reglas;

const numeroEnv = (nombre, defecto) => {
  const n = Number(process.env[nombre]);
  return process.env[nombre] && Number.isFinite(n) ? n : defecto;
};
const VARIACION_PCT = numeroEnv('TRANSFERENCIAS_VARIACION_PCT', 5);
const ALERTA_HORAS = numeroEnv('TRANSFERENCIAS_ALERTA_HORAS', 48);
// Pasado este tiempo sin terminar, el proceso que la ejecutaba ya no existe
const OPERACION_VENCIDA_MS = 6 * 60 * 1000;
const ROLES_GLOBALES = ['supply_chain', 'admin', 'lider'];
// Quienes operan el escáner de salidas
const ROLES_SALIDA = ['aux_almacen', 'jefe_almacen', 'lider', 'admin'];
// Crean o eliminan documentos en NetSuite: el Auxiliar tampoco las reintenta
const SOLO_JEFE = ['material_apartado', 'if_creada', 'incidencia', 'cancelada'];
const FIRMAS_SALIDA = ['auxAlmacen', 'jefeAlmacen'];

const activa = () => process.env.TRANSFERENCIAS_ACTIVAS === 'true';

function fallar(status, message, code) {
  throw Object.assign(new Error(message), { status, code });
}

const texto = v => String(v ?? '').trim();
const textoRequerido = (v, campo) => texto(v) || fallar(400, `${campo} es obligatorio`);
const positivo = (v, campo) => {
  const n = redondear(v);
  return n > 0 ? n : fallar(400, `${campo} debe ser mayor que 0`);
};
const enteroPositivo = (v, campo) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : fallar(400, `${campo} debe ser un entero mayor que 0`);
};

// ============================================================
// Base de datos
// ============================================================

const SELECT = '*, lineas:transferencia_lineas(*, lotes:transferencia_lotes(*)), cambios:transferencia_cambios(*)';

function revisarError(error) {
  if (!error) return;
  if (error.code === 'WM409') fallar(409, 'La transferencia cambió mientras la editabas. Recarga e inténtalo de nuevo.', 'VERSION');
  if (error.code === 'WM404') fallar(404, 'Transferencia no encontrada');
  throw new Error(`Base de datos: ${error.message}`);
}

const porId = (a, b) => a.id - b.id;
function ordenar(t) {
  t.lineas.sort(porId).forEach(l => l.lotes.sort(porId));
  t.cambios.sort(porId);
  return t;
}

async function leer(id) {
  const { data, error } = await supabase.from('transferencias').select(SELECT).eq('id', id).maybeSingle();
  revisarError(error);
  return data ? ordenar(data) : fallar(404, 'Transferencia no encontrada');
}

async function aplicar(id, version, evento, actor, { cabecera = {}, lotes = [], cambios = [], datos = {} } = {}) {
  const { data, error } = await supabase.rpc('transferencia_aplicar', {
    p_id: id, p_version: version, p_evento: evento, p_actor: actor,
    p_cabecera: cabecera, p_lotes: lotes, p_cambios: cambios, p_datos: datos
  });
  revisarError(error);
  return data;
}

// ============================================================
// Acceso
// ============================================================

async function filtroVisible(usuario) {
  if (ROLES_GLOBALES.includes(usuario.rol)) return () => true;
  const ubicacion = await obtenerNombreUbicacion(usuario.ubicacion_id);
  if (!ubicacion) fallar(403, 'Ubicación no encontrada para el usuario');
  return t => esVisibleParaUbicacion(t.origen_nombre, ubicacion);
}

async function leerVisible(id, usuario) {
  const [t, visible] = await Promise.all([leer(id), filtroVisible(usuario)]);
  return visible(t) ? t : fallar(404, 'Transferencia no encontrada');
}

/** Carga la transferencia y comprueba que admite una acción en este momento. */
async function abrir(id, usuario, estados, version) {
  const t = await leerVisible(id, usuario);
  if (version !== undefined && Number(version) !== t.version) {
    fallar(409, 'La transferencia cambió desde que la abriste. Recarga e inténtalo de nuevo.', 'VERSION');
  }
  if (t.operacion) fallar(409, 'Hay una operación de NetSuite sin terminar en esta transferencia', 'OPERACION_EN_CURSO');
  if (!estados.includes(t.estado)) fallar(409, `Acción no disponible en estado "${t.estado}"`, 'ESTADO');
  return t;
}

const operacionRetomable = op => Boolean(op) &&
  (Boolean(op.error) || Date.now() - Date.parse(op.iniciada_at) > OPERACION_VENCIDA_MS);

/** Datos derivados que necesita la pantalla. */
function vista(t) {
  const { operacion, ...resto } = t;
  return {
    ...resto,
    lineas: t.lineas.map(l => ({
      ...l, m2_apartados: reglas.m2Apartados(l), fuera_de_variacion: reglas.fueraDeVariacion(l),
      lotes: l.lotes.map(x => ({ ...x, medida: medirPlacas(x.m2, x.lote) }))
    })),
    cambios: t.cambios.map(c => (c.estado === 'pendiente' ? { ...c, decide: reglas.quienDecide(t, c) } : c)),
    motivos_autorizacion: t.estado === 'por_autorizar' ? reglas.motivosAutorizacion(t) : [],
    pendiente_de: reglas.pendienteDe(t),
    sin_avance: reglas.ABIERTOS.includes(t.estado) &&
      Date.now() - Date.parse(t.ultimo_avance_at) > ALERTA_HORAS * 3600 * 1000,
    operacion: operacion && {
      evento: operacion.evento,
      iniciada_at: operacion.iniciada_at,
      error: operacion.error || null,
      retomable: operacionRetomable(operacion)
    }
  };
}

// ============================================================
// Operaciones de NetSuite
// ============================================================

/** Ejecuta un paso; `avance` acumula los ids obtenidos aunque un paso posterior falle. */
async function ejecutarPaso({ action, datos }, avance) {
  if (action === 'eliminarIF') {
    try {
      await netsuite.llamar(action, datos);
    } catch (e) {
      // Un intento anterior ya la eliminó
      if (e.code !== 'RCRD_DSNT_EXIST') throw e;
    }
    return;
  }

  if (action === 'enviarIF') {
    await netsuite.enviarIF(datos.ifId);
    return;
  }

  let r = await netsuite.llamar(action, datos);
  if (action === 'crearTO') {
    Object.assign(avance, { to_id: r.to.id, to_tranid: r.to.tranid });
    // La TO viene de un intento anterior con otro carrito
    if (r.repetida && !reglas.mismosLotes(r.to.lineas, datos.lineas)) {
      r = await netsuite.llamar('actualizarTO', { toId: r.to.id, lineas: datos.lineas });
    }
  }
  if (action === 'crearIF') Object.assign(avance, { if_id: r.if.id, if_tranid: r.if.tranid });

  const doc = r.to || r.if;
  const esperadas = datos.lineas || datos.esperadas;
  if (doc && !reglas.mismosLotes(doc.lineas, esperadas)) {
    throw Object.assign(new Error('Los lotes guardados en NetSuite no coinciden con la transferencia'), { incierto: true });
  }
}

async function procesar(id, version, operacion) {
  const { evento, actor, pasos, resultado } = operacion;
  const avance = {};
  let hechos = 0;
  try {
    for (const paso of pasos) {
      await ejecutarPaso(paso, avance);
      hechos++;
    }
  } catch (e) {
    console.error(`[transferencias] ${id} ${evento}:`, e.message);
    // Con un paso ya hecho no se puede dar por no ejecutada: queda para reintentar
    const incierto = e.incierto !== false || hechos > 0;
    await aplicar(id, version, 'operacion_fallida', actor, {
      cabecera: { ...avance, operacion: incierto ? { ...operacion, error: e.message } : null },
      datos: { accion: evento, error: e.message, incierto }
    });
    if (incierto) {
      fallar(502, `${e.message}. La operación quedó pendiente: reintenta para terminarla.`, 'OPERACION_PENDIENTE');
    }
    fallar(409, `NetSuite rechazó la operación: ${e.message}`, 'NETSUITE');
  }

  await aplicar(id, version, evento, actor, {
    ...resultado, cabecera: { ...avance, ...resultado.cabecera, operacion: null }
  });
}

/** Guarda la acción; si lleva pasos de NetSuite, los ejecuta antes de aplicarla. */
async function guardar(t, usuario, evento, resultado, pasos = []) {
  if (!pasos.length) {
    await aplicar(t.id, t.version, evento, usuario.id, resultado);
  } else {
    const operacion = { evento, actor: usuario.id, pasos, resultado, iniciada_at: new Date().toISOString() };
    const { version } = await aplicar(t.id, t.version, 'operacion_iniciada', usuario.id, {
      cabecera: { operacion }, datos: { accion: evento }
    });
    await procesar(t.id, version, operacion);
  }
  return vista(await leer(t.id));
}

async function reintentar(id, usuario) {
  const t = await leerVisible(id, usuario);
  if (!t.operacion) fallar(409, 'No hay ninguna operación pendiente', 'ESTADO');
  if (!operacionRetomable(t.operacion)) fallar(409, 'La operación sigue en proceso', 'OPERACION_EN_CURSO');
  if (usuario.rol === 'aux_almacen' && SOLO_JEFE.includes(t.operacion.evento)) {
    fallar(403, 'Esta operación la reintenta el Jefe de Almacén');
  }
  const { error, ...anterior } = t.operacion;
  const operacion = { ...anterior, iniciada_at: new Date().toISOString() };
  const { version } = await aplicar(id, t.version, 'operacion_iniciada', usuario.id, {
    cabecera: { operacion }, datos: { accion: operacion.evento, reintento: true }
  });
  await procesar(id, version, operacion);
  return vista(await leer(id));
}

const pasoLotes = t => ({ action: 'actualizarTO', datos: { toId: t.to_id, lineas: reglas.lineasNetSuite(t) } });

const pasoIF = t => ({
  action: 'crearIF',
  datos: { wmsId: `${t.clave}-${t.if_intento}`, toId: t.to_id, esperadas: reglas.lineasNetSuite(t) }
});

/** Lotes del origen, directo de NetSuite. Suma lo que esta misma TO ya aparta. */
async function lotesDisponibles(t, articulos = t.lineas.map(l => l.articulo_id)) {
  const { lotes } = await netsuite.llamar('consultarLotes', { ubicacionId: t.origen_ns_id, articuloId: articulos });
  // Solo cuenta lo que ya está en la TO; antes de crearla no hay nada apartado
  const propios = new Map((t.to_id ? lotesEn(t, 'apartado', 'propuesto') : []).map(x => [x.lote_id, Number(x.m2)]));
  return lotes
    .map(x => ({ ...x, disponible: redondear(x.disponible + (propios.get(x.loteId) || 0)) }))
    .filter(x => x.disponible > EPS)
    .map(x => ({ ...x, medida: medirPlacas(x.disponible, x.lote) }));
}

// ============================================================
// Consultas
// ============================================================

async function catalogos() {
  const filas = await getExistencias();
  const ubicaciones = [...new Map(filas.filter(f => f.ubicacionId).map(f => [f.ubicacionId, f.ubicacion]))]
    .map(([id, nombre]) => ({ id, nombre }))
    .sort((a, b) => a.nombre.localeCompare(b.nombre));
  return { activa: activa(), variacion_pct: VARIACION_PCT, alerta_horas: ALERTA_HORAS, ubicaciones };
}

/** Existencias de un origen para capturar la solicitud (con caché de 60 s). */
async function existencias(origenId) {
  const origen = textoRequerido(origenId, 'origenId');
  return (await getExistencias())
    .filter(f => f.ubicacionId === origen && f.disponible > EPS)
    .map(f => ({ loteId: String(f.internalid), sku: f.sku, descripcion: f.descripcion, lote: f.lote, disponible: f.disponible }));
}

async function listar(usuario, { estado } = {}) {
  let consulta = supabase.from('transferencias').select(SELECT).order('updated_at', { ascending: false }).limit(300);
  consulta = estado ? consulta.eq('estado', estado) : consulta.in('estado', reglas.ABIERTOS);
  const [{ data, error }, visible] = await Promise.all([consulta, filtroVisible(usuario)]);
  revisarError(error);
  const transferencias = data.filter(visible).map(t => vista(ordenar(t)));
  return {
    activa: activa(),
    transferencias,
    pendientes: transferencias.filter(t => t.pendiente_de.includes(usuario.rol)).length,
    sin_avance: transferencias.filter(t => t.sin_avance).length
  };
}

async function detalle(id, usuario) {
  const t = await leerVisible(id, usuario);
  const { data, error } = await supabase.from('transferencia_eventos')
    .select('id, evento, datos, created_at, actor:usuarios(nombre_completo)')
    .eq('transferencia_id', id).order('id');
  revisarError(error);
  return { ...vista(t), eventos: data };
}

async function disponibles(id, usuario) {
  return { lotes: await lotesDisponibles(await leerVisible(id, usuario)) };
}

// ============================================================
// Acciones
// ============================================================

async function crear(usuario, d) {
  if (!activa()) fallar(503, 'El módulo de transferencias está desactivado', 'INACTIVO');
  const solicitadoPor = textoRequerido(d.solicitado_por, 'solicitado_por');
  const origenId = textoRequerido(d.origen_id, 'origen_id');
  const destinoId = textoRequerido(d.destino_id, 'destino_id');
  if (origenId === destinoId) fallar(400, 'El origen y el destino deben ser distintos');
  if (!Array.isArray(d.lineas) || !d.lineas.length) fallar(400, 'Agrega al menos un material');

  const filas = await getExistencias();
  const nombre = id => filas.find(f => f.ubicacionId === id)?.ubicacion || fallar(400, `Ubicación desconocida: ${id}`);
  const origen = nombre(origenId);
  const destino = nombre(destinoId);

  const pedidas = d.lineas.map(l => {
    const sku = textoRequerido(l.sku, 'sku');
    const conDisponible = filas.filter(f => f.ubicacionId === origenId && f.sku === sku && f.disponible > EPS);
    const [fila] = conDisponible;
    if (!fila) fallar(400, `${sku} no tiene m² disponibles en ${origen}`);
    const m2 = positivo(l.m2, `La meta de ${sku}`);
    const disponible = redondear(conDisponible.reduce((s, f) => s + f.disponible, 0));
    if (m2 > disponible + EPS) fallar(409, `${sku} solo tiene ${disponible} m² disponibles en ${origen}`, 'SIN_DISPONIBLE');
    const variacion = Number(textoRequerido(l.variacion_pct, `El porcentaje de ${sku}`));
    if (!(variacion >= 0 && variacion <= 100)) fallar(400, `Variación inválida en ${sku}`);
    const sugeridos = (Array.isArray(l.lotes) ? l.lotes : [])
      .map(x => ({ loteId: textoRequerido(x.loteId, 'loteId'), m2: positivo(x.m2, 'm2 del lote') }));
    return { sku, fila, variacion, sugeridos, m2 };
  });

  // La lista de existencias no trae el artículo: se obtiene de uno de sus lotes
  const ids = pedidas.flatMap(p => [String(p.fila.internalid), ...p.sugeridos.map(x => x.loteId)]);
  const { lotes } = await netsuite.llamar('consultarLotes', { ubicacionId: origenId, loteIds: [...new Set(ids)] });
  const porLote = new Map(lotes.map(x => [x.loteId, x]));

  const vistos = new Set();
  const unico = (clave, mensaje) => (vistos.has(clave) ? fallar(400, mensaje) : vistos.add(clave));
  const lineas = pedidas.map(p => {
    const articuloId = porLote.get(String(p.fila.internalid))?.articuloId
      || fallar(409, `NetSuite no devolvió ${p.sku} en ${origen}`);
    unico(`a${articuloId}`, `${p.sku} está repetido`);
    return {
      articulo_id: articuloId, sku: p.sku, descripcion: p.fila.descripcion,
      m2_solicitados: p.m2, variacion_pct: p.variacion,
      lotes: p.sugeridos.map(x => {
        const real = porLote.get(x.loteId);
        if (!real || real.articuloId !== articuloId) fallar(400, `Un lote sugerido no es de ${p.sku} en ${origen}`);
        unico(`l${x.loteId}`, `El lote ${real.lote} está repetido`);
        if (x.m2 > real.disponible + EPS) fallar(409, `El lote ${real.lote} tiene ${real.disponible} m² disponibles`);
        return { lote_id: x.loteId, lote: real.lote, m2: x.m2 };
      })
    };
  });

  const { data, error } = await supabase.rpc('transferencia_crear', {
    p_datos: {
      origen_ns_id: origenId, origen_nombre: origen, destino_ns_id: destinoId, destino_nombre: destino,
      solicitado_por: solicitadoPor, notas: texto(d.notas) || null
    },
    p_lineas: lineas,
    p_actor: usuario.id
  });
  revisarError(error);
  return vista(await leer(data.id));
}

/** El Jefe confirma el carrito: se crea (o ajusta) la TO y el material queda apartado. */
async function confirmar(id, usuario, d) {
  const t = await abrir(id, usuario, ['solicitada'], d.version);
  const carrito = new Map();
  (Array.isArray(d.lotes) ? d.lotes : []).forEach(x => {
    const loteId = textoRequerido(x.loteId, 'loteId');
    if (carrito.has(loteId)) fallar(400, 'Hay un lote repetido en el carrito');
    carrito.set(loteId, positivo(x.m2, 'm2 del lote'));
  });
  if (!carrito.size) fallar(400, 'El carrito está vacío');

  const libres = new Map((await lotesDisponibles(t)).map(x => [x.loteId, x]));
  const vigentes = new Map(lotesEn(t, 'sugerido', 'apartado').map(x => [x.lote_id, x]));

  const lotes = [...carrito].map(([loteId, m2]) => {
    const real = libres.get(loteId);
    const previo = vigentes.get(loteId);
    if (!real) fallar(409, `El lote ${previo?.lote || loteId} ya no está disponible`, 'SIN_DISPONIBLE');
    if (m2 > real.disponible + EPS) {
      fallar(409, `El lote ${real.lote} tiene ${real.disponible} m² disponibles`, 'SIN_DISPONIBLE');
    }
    if (previo) return { id: previo.id, m2, estado: 'apartado' };
    const linea = t.lineas.find(l => l.articulo_id === real.articuloId);
    return { linea_id: linea.id, lote_id: loteId, lote: real.lote, m2, estado: 'apartado' };
  });
  // Los que salen del carrito: los sugeridos se conservan para explicar el desvío
  vigentes.forEach(x => {
    if (!carrito.has(x.lote_id)) lotes.push({ id: x.id, estado: x.es_sugerido ? 'sugerido' : 'liberado' });
  });

  const nueva = reglas.conLotes(t, lotes);
  const motivos = reglas.motivosAutorizacion(nueva);
  const paso = t.to_id ? pasoLotes(nueva) : {
    action: 'crearTO',
    datos: {
      wmsId: t.clave, origenId: t.origen_ns_id, destinoId: t.destino_ns_id,
      memo: `WMS ${t.folio}`, lineas: reglas.lineasNetSuite(nueva)
    }
  };
  return guardar(t, usuario, 'material_apartado', {
    cabecera: { estado: motivos.length ? 'por_autorizar' : 'en_revision' }, lotes, datos: { motivos }
  }, [paso]);
}

/** Supply Chain acepta un carrito incompleto o distinto a lo sugerido, o lo regresa al Jefe. */
async function autorizar(id, usuario, d) {
  const t = await abrir(id, usuario, ['por_autorizar'], d.version);
  const comentario = texto(d.comentario);
  if (d.aprobar === true) {
    return guardar(t, usuario, 'carrito_autorizado', {
      cabecera: { estado: 'en_revision' },
      lotes: lotesEn(t, 'sugerido').map(x => ({ id: x.id, estado: 'liberado' })),
      datos: { comentario }
    });
  }
  return guardar(t, usuario, 'carrito_devuelto', {
    cabecera: { estado: 'solicitada' }, datos: { comentario: textoRequerido(comentario, 'comentario') }
  });
}

/** Revisión física: una placa escaneada por lote y cuántas hay. */
async function revisarLote(id, loteFilaId, usuario, d) {
  const t = await abrir(id, usuario, ['en_revision'], d.version);
  const fila = lotesEn(t, 'apartado').find(x => x.id === loteFilaId) || fallar(404, 'El lote no está en la transferencia');
  const escaneado = textoRequerido(d.lote_escaneado, 'lote_escaneado');
  if (normalizarLote(escaneado) !== normalizarLote(fila.lote)) {
    fallar(409, `Escaneaste ${escaneado}, pero se esperaba ${fila.lote}`, 'LOTE_DISTINTO');
  }
  return guardar(t, usuario, 'lote_revisado', {
    lotes: [{
      id: fila.id, placas: enteroPositivo(d.placas, 'placas'),
      revisado_por: usuario.id, revisado_at: new Date().toISOString()
    }]
  });
}

/** Propone sustituir, agregar, quitar o reducir un lote. Lo nuevo queda apartado mientras se decide. */
async function proponerCambio(id, usuario, d) {
  const t = await abrir(id, usuario, ['en_revision'], d.version);
  const tipo = texto(d.tipo);
  if (!['sustituir', 'agregar', 'quitar', 'ajustar'].includes(tipo)) fallar(400, 'tipo de cambio inválido');
  const cambio = { tipo, motivo: textoRequerido(d.motivo, 'motivo') };

  let original = null;
  if (tipo === 'agregar') {
    cambio.linea_id = t.lineas.find(l => l.id === Number(d.linea_id))?.id || fallar(400, 'linea_id inválido');
  } else {
    original = lotesEn(t, 'apartado').find(x => x.id === Number(d.original_id)) || fallar(400, 'original_id inválido');
    if (cambiosPendientes(t).some(c => c.original_id === original.id)) {
      fallar(409, `El lote ${original.lote} ya tiene un cambio por decidir`);
    }
    Object.assign(cambio, { linea_id: original.linea_id, original_id: original.id });
  }

  if (tipo === 'quitar') return guardar(t, usuario, 'cambio_propuesto', { cambios: [cambio] });

  cambio.m2 = positivo(d.m2, 'm2');
  cambio.placas = enteroPositivo(d.placas, 'placas');
  if (tipo === 'ajustar') {
    if (cambio.m2 >= Number(original.m2)) fallar(400, 'Un ajuste solo reduce los m². Para sumar material, agrega un lote.');
    return guardar(t, usuario, 'cambio_propuesto', { cambios: [cambio] });
  }

  const escaneado = textoRequerido(d.lote_escaneado, 'lote_escaneado');
  const linea = t.lineas.find(l => l.id === cambio.linea_id);
  const real = (await lotesDisponibles(t, [linea.articulo_id]))
    .find(x => normalizarLote(x.lote) === normalizarLote(escaneado))
    || fallar(409, `El lote ${escaneado} no está disponible para ${linea.sku} en ${t.origen_nombre}`, 'SIN_DISPONIBLE');
  if (lotesEn(t, 'apartado', 'propuesto').some(x => x.lote_id === real.loteId)) {
    fallar(409, `El lote ${real.lote} ya está en la transferencia`);
  }
  if (cambio.m2 > real.disponible + EPS) {
    fallar(409, `El lote ${real.lote} tiene ${real.disponible} m² disponibles`, 'SIN_DISPONIBLE');
  }
  Object.assign(cambio, { nuevo_lote_id: real.loteId, nuevo_lote: real.lote });

  const lotes = [{
    linea_id: linea.id, lote_id: real.loteId, lote: real.lote, m2: cambio.m2, estado: 'propuesto',
    placas: cambio.placas, revisado_por: usuario.id, revisado_at: new Date().toISOString()
  }];
  return guardar(t, usuario, 'cambio_propuesto', { lotes, cambios: [cambio] }, [pasoLotes(reglas.conLotes(t, lotes))]);
}

async function decidirCambio(id, cambioId, usuario, d) {
  const t = await abrir(id, usuario, ['en_revision'], d.version);
  const cambio = cambiosPendientes(t).find(c => c.id === cambioId) || fallar(404, 'El cambio no está pendiente');
  if (usuario.rol === 'jefe_almacen' && reglas.quienDecide(t, cambio) !== 'jefe_almacen') {
    fallar(403, 'Este cambio lo decide Supply Chain');
  }
  const comentario = texto(d.comentario) || null;

  if (d.aprobar !== true) {
    textoRequerido(comentario, 'comentario');
    const lotes = lotesEn(t, 'propuesto').filter(x => x.lote_id === cambio.nuevo_lote_id)
      .map(x => ({ id: x.id, estado: 'liberado' }));
    return guardar(t, usuario, 'cambio_rechazado', {
      lotes, cambios: [{ id: cambio.id, estado: 'rechazado', comentario }]
    }, lotes.length ? [pasoLotes(reglas.conLotes(t, lotes))] : []);
  }

  const lotes = reglas.parcheAlAprobar(t, cambio);
  const nueva = reglas.conLotes(t, lotes);
  if (!lotesEn(nueva, 'apartado').length) {
    fallar(409, 'La transferencia se quedaría sin material. Agrega otro lote o cancélala.');
  }
  return guardar(t, usuario, 'cambio_aprobado', {
    lotes,
    cambios: [{ id: cambio.id, estado: 'aprobado', comentario }]
    // Al agregar, el lote ya está en la TO: no hay nada que cambiar en NetSuite
  }, cambio.tipo === 'agregar' ? [] : [pasoLotes(nueva)]);
}

/** El Jefe crea la IF al terminar; si termina el Auxiliar, queda pendiente de que el Jefe la cree. */
async function cerrarRevision(id, usuario, d) {
  const t = await abrir(id, usuario, ['en_revision'], d.version);
  if (cambiosPendientes(t).length) fallar(409, 'Hay cambios por decidir');
  const faltan = lotesEn(t, 'apartado').filter(x => !x.revisado_at);
  if (faltan.length) fallar(409, `Falta revisar: ${faltan.map(x => x.lote).join(', ')}`);
  if (usuario.rol === 'aux_almacen') {
    return guardar(t, usuario, 'revision_cerrada', { cabecera: { estado: 'por_aprobar' } });
  }
  return guardarIF(t, usuario);
}

const guardarIF = (t, usuario) => guardar(t, usuario, 'if_creada',
  { cabecera: { estado: 'preparada', requiere_aprobacion: false } }, [pasoIF(t)]);

async function crearIF(id, usuario, d) {
  return guardarIF(await abrir(id, usuario, ['por_aprobar'], d.version), usuario);
}

async function devolverRevision(id, usuario, d) {
  const t = await abrir(id, usuario, ['por_aprobar'], d.version);
  return guardar(t, usuario, 'revision_devuelta', {
    cabecera: { estado: 'en_revision' }, datos: { comentario: textoRequerido(d.comentario, 'comentario') }
  });
}

/** Con un problema reportado, la IF no avanza hasta que el Jefe decida. */
function sinProblema(t) {
  if (reglas.conProblema(t)) fallar(409, 'Hay un problema reportado. El Jefe de Almacén debe resolverlo en Transferencias.', 'PROBLEMA');
  return t;
}

async function enRiel(id, usuario, d) {
  const t = sinProblema(await abrir(id, usuario, ['preparada'], d.version));
  return guardar(t, usuario, 'en_riel', { cabecera: { estado: 'en_riel' } },
    [{ action: 'empacarIF', datos: { ifId: t.if_id, toId: t.to_id } }]);
}

/** Se elimina la IF y los lotes afectados se revisan otra vez. */
const eliminarIF = (t, usuario, motivo, afectados) => guardar(t, usuario, 'incidencia', {
  cabecera: { estado: 'en_revision', requiere_aprobacion: false, if_id: null, if_tranid: null, if_intento: t.if_intento + 1 },
  lotes: afectados.map(x => ({ id: x.id, placas: null, revisado_por: null, revisado_at: null })),
  datos: { motivo, if_tranid: t.if_tranid }
}, [{ action: 'eliminarIF', datos: { ifId: t.if_id, toId: t.to_id } }]);

/** Problema antes de enviar. El Jefe elimina la IF; los demás lo reportan para que él decida. */
async function incidencia(id, usuario, d) {
  const t = sinProblema(await abrir(id, usuario, ['preparada', 'en_riel'], d.version));
  const motivo = textoRequerido(d.motivo, 'motivo');
  const ids = (Array.isArray(d.lotes) ? d.lotes : []).map(Number);
  const afectados = lotesEn(t, 'apartado').filter(x => ids.includes(x.id));
  if (!afectados.length || afectados.length !== new Set(ids).size) fallar(400, 'Indica los lotes con problema');
  if (['jefe_almacen', 'admin'].includes(usuario.rol)) return eliminarIF(t, usuario, motivo, afectados);
  return guardar(t, usuario, 'incidencia_reportada', {
    cabecera: { requiere_aprobacion: true },
    datos: { motivo, afectados: afectados.map(x => ({ id: x.id, lote: x.lote })) }
  });
}

async function resolverIncidencia(id, usuario, d) {
  const t = await abrir(id, usuario, ['preparada', 'en_riel'], d.version);
  if (!reglas.conProblema(t)) fallar(409, 'No hay ningún problema reportado', 'ESTADO');
  if (d.confirmar !== true) {
    return guardar(t, usuario, 'incidencia_descartada', {
      cabecera: { requiere_aprobacion: false }, datos: { comentario: textoRequerido(d.comentario, 'comentario') }
    });
  }
  const { data, error } = await supabase.from('transferencia_eventos').select('datos')
    .eq('transferencia_id', id).eq('evento', 'incidencia_reportada').order('id', { ascending: false }).limit(1).single();
  revisarError(error);
  const ids = data.datos.afectados.map(x => x.id);
  return eliminarIF(t, usuario, data.datos.motivo, lotesEn(t, 'apartado').filter(x => ids.includes(x.id)));
}

// ============================================================
// Salida en el contenedor (escáner de salidas)
// ============================================================

/** Transferencia dueña de una IF, o null si la IF es de una venta o de una TO ajena al WMS. */
async function buscarPorIF(ifId) {
  if (!ifId) return null;
  const { data, error } = await supabase.from('transferencias').select(SELECT).eq('if_id', String(ifId)).maybeSingle();
  revisarError(error);
  return data ? ordenar(data) : null;
}

/** Ids de las IF que el escáner debe tratar como transferencia. */
async function ifsPorEnviar() {
  const { data, error } = await supabase.from('transferencias').select('if_id')
    .in('estado', ['preparada', 'en_riel']).not('if_id', 'is', null);
  revisarError(error);
  return new Set(data.map(t => String(t.if_id)));
}

/** Firmas completas y material correcto: la IF pasa a Shipped. Repetirla no la envía dos veces. */
async function enviar(id, usuario, { items, firmas }, subirFirmas) {
  if (!ROLES_SALIDA.includes(usuario.rol)) fallar(403, 'Tu rol no puede registrar la salida');
  let t = await leerVisible(id, usuario);
  if (t.estado === 'enviada') return vista(t);
  // Ya se firmó y solo falta saber si NetSuite la envió
  if (t.operacion?.evento === 'enviada') return reintentar(id, usuario);

  t = sinProblema(await abrir(id, usuario, ['en_riel']));
  if (FIRMAS_SALIDA.some(f => !/^data:image\/png;base64,\S+/.test(firmas?.[f] || ''))) {
    fallar(400, 'La salida necesita las firmas del Auxiliar y del Jefe de Almacén', 'FIRMAS');
  }
  if (reglas.compararSalida(t, items).length) {
    fallar(409, 'Las placas escaneadas no coinciden con la transferencia', 'CONFRONTA');
  }
  await subirFirmas(FIRMAS_SALIDA);
  return guardar(t, usuario, 'enviada', {
    cabecera: { estado: 'enviada' }, datos: { placas: items.length, if_tranid: t.if_tranid }
  }, [{ action: 'enviarIF', datos: { ifId: t.if_id } }]);
}

async function cancelar(id, usuario, d) {
  const t = await abrir(id, usuario, reglas.ABIERTOS, d.version);
  const motivo = textoRequerido(d.motivo, 'motivo');
  const pasos = [];
  if (t.if_id) pasos.push({ action: 'eliminarIF', datos: { ifId: t.if_id, toId: t.to_id } });
  if (t.to_id) pasos.push({ action: 'cancelarTO', datos: { toId: t.to_id } });
  return guardar(t, usuario, 'cancelada', {
    cabecera: { estado: 'cancelada', requiere_aprobacion: false, motivo_cancelacion: motivo, if_id: null, if_tranid: null },
    lotes: todosLosLotes(t).filter(x => x.estado !== 'liberado').map(x => ({ id: x.id, estado: 'liberado' })),
    cambios: cambiosPendientes(t).map(c => ({ id: c.id, estado: 'cancelado' })),
    datos: { motivo, if_tranid: t.if_tranid }
  }, pasos);
}

module.exports = {
  catalogos, existencias, listar, detalle, disponibles,
  crear, confirmar, autorizar, revisarLote, proponerCambio, decidirCambio,
  cerrarRevision, crearIF, devolverRevision, enRiel, incidencia, resolverIncidencia, cancelar, reintentar,
  buscarPorIF, ifsPorEnviar, sinProblema, enviar
};
