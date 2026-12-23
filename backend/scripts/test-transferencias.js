/**
 * Prueba de punta a punta de /api/transferencias sin tocar servicios reales:
 * Postgres + PostgREST desechables en Docker (con la migración 0011), y el
 * RESTlet real ejecutado contra el simulador de test-transferencias-restlet.js.
 *
 * Uso: node scripts/test-transferencias.js   (requiere Docker)
 */
const assert = require('assert');
const { execFileSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const path = require('path');
const jwt = require('jsonwebtoken');
const express = require('express');
const { simularNetSuite } = require('./test-transferencias-restlet');

const SECRETO = 'secreto-solo-para-esta-prueba-1234567890';
const NOMBRE = `wms-test-tr-${process.pid}`;
const docker = (args, input) => execFileSync('docker', args, { input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
const sql = texto => docker(['exec', '-i', `${NOMBRE}-db`, 'psql', '-U', 'postgres', '-qAt', '-v', 'ON_ERROR_STOP=1'], texto);
const esperar = ms => new Promise(r => setTimeout(r, ms));
async function hasta(f, que) {
  for (let i = 0; i < 80; i++) {
    try { if (await f()) return; } catch { /* todavía no responde */ }
    await esperar(250);
  }
  throw new Error(`No arrancó: ${que}`);
}

async function levantarBase() {
  docker(['network', 'create', NOMBRE]);
  docker(['run', '-d', '--rm', '--name', `${NOMBRE}-db`, '--network', NOMBRE, '-e', 'POSTGRES_PASSWORD=x', 'postgres:16-alpine']);
  // El primer arranque de la imagen reinicia el servidor: solo el definitivo escucha por TCP
  await hasta(() => { docker(['exec', `${NOMBRE}-db`, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres']); return true; }, 'Postgres');
  // Lo mínimo del esquema existente y los roles y permisos por defecto de Supabase
  sql(`
    create role anon; create role authenticated; create role service_role bypassrls;
    grant usage on schema public to anon, authenticated, service_role;
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
    alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
    alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
    create table roles (id bigserial primary key, clave text unique, nombre text, descripcion text);
    create table ubicaciones (id bigserial primary key, nombre text);
    create table usuarios (id bigserial primary key, nombre_completo text, ubicacion_id bigint references ubicaciones);
    insert into ubicaciones (nombre) values ('GDL'), ('MEX');
    insert into usuarios (nombre_completo, ubicacion_id) values ('Supply', 1), ('Jefe', 1), ('Aux', 1), ('Jefe MEX', 2), ('Admin', 1);`);
  const migracion = fs.readFileSync(path.join(__dirname, '../../supabase/migrations/0011_transferencias.sql'), 'utf8');
  sql(migracion);
  sql(migracion); // idempotente
  docker(['run', '-d', '--rm', '--name', `${NOMBRE}-api`, '--network', NOMBRE, '-p', '127.0.0.1::3000',
    '-e', `PGRST_DB_URI=postgres://postgres:x@${NOMBRE}-db:5432/postgres`, '-e', 'PGRST_DB_SCHEMAS=public',
    '-e', 'PGRST_DB_ANON_ROLE=anon', '-e', `PGRST_JWT_SECRET=${SECRETO}`, 'postgrest/postgrest:v12.2.3']);
  const puerto = docker(['port', `${NOMBRE}-api`, '3000']).split(':').pop();
  // PostgREST puede arrancar antes de cargar el esquema
  const clave = jwt.sign({ role: 'service_role' }, SECRETO);
  await hasta(async () => (await fetch(`http://127.0.0.1:${puerto}/transferencias`, { headers: { authorization: `Bearer ${clave}` } })).ok, 'PostgREST');
  return { puerto, clave };
}

function limpiar() {
  for (const args of [['rm', '-f', `${NOMBRE}-api`, `${NOMBRE}-db`], ['network', 'rm', NOMBRE]]) {
    try { docker(args); } catch { /* no llegó a crearse */ }
  }
}

const servidores = [];
const escuchar = manejador => new Promise(r => {
  const s = http.createServer(manejador).listen(0, '127.0.0.1', () => r(s.address().port));
  servidores.push(s);
});

async function main() {
  const { puerto, clave } = await levantarBase();
  // supabase-js llama a /rest/v1/...; PostgREST atiende en la raíz
  const puertoSupabase = await escuchar((req, res) => {
    req.pipe(http.request({
      host: '127.0.0.1', port: puerto, method: req.method, headers: req.headers, path: req.url.replace(/^\/rest\/v1/, '')
    }, r => { res.writeHead(r.statusCode, r.headers); r.pipe(res); }));
  });

  Object.assign(process.env, {
    SUPABASE_URL: `http://127.0.0.1:${puertoSupabase}`, SUPABASE_SERVICE_ROLE_KEY: clave, JWT_SECRET: SECRETO,
    NETSUITE_TRANSFER_RESTLET_SCRIPT_ID: '9999', TRANSFERENCIAS_ACTIVAS: 'true',
    TRANSFERENCIAS_VARIACION_PCT: '5', TRANSFERENCIAS_ALERTA_HORAS: '48',
    NETSUITE_FOLDER_AUXALMACEN: '1', NETSUITE_FOLDER_JEFE: '2'
  });

  const config = require('../config/environments');

  // Artículo 7 (SKU-A): lotes 10 a 13 · artículo 8 (SKU-B): lote 20
  const fisico = { 10: 10, 11: 10, 12: 10, 13: 4, 20: 5 };
  const articulos = { 20: '8' };
  const ns = simularNetSuite({ fisico, articulos });
  let falla = null; // { action, cuando: 'antes'|'despues'|'rechazo' }
  const fila = (id, location) => ({
    id, upccode: articulos[id] ? 'SKU-B' : 'SKU-A', displayname: 'Placa', inventorynumber: `L${id}`,
    location, quantityonhand: String(fisico[id]), quantityavailable: String(fisico[id])
  });
  // RESTlet de firmas (wms_restlet.js) y búsqueda de IFs del escáner
  const firmas = [];
  const enviarIF = ({ internalId }) => {
    ns.docs.get(internalId).campos.shipstatus = 'C';
    return { success: true };
  };
  const ifsEmpacadas = () => [...ns.docs.values()]
    .filter(d => d.tipo === 'itemfulfillment' && d.campos.shipstatus === 'B')
    .map(d => ({ id: d.id, tranid: d.campos.tranid, formulatext: 'TO1', location: 'GDL' }));
  const cliente = {
    async post(url, cuerpo) {
      if (cuerpo.filename) {
        if (falla?.action === 'firma') { falla = null; throw new Error('timeout'); }
        firmas.push(cuerpo.filename);
        return { data: { success: true, fileId: 1 } };
      }
      if (cuerpo.searchId === config.netsuite.searchRestlet.searchId) {
        return { data: { success: true, data: [...ifsEmpacadas(), { id: '900', tranid: 'IF900', formulatext: 'SO1', location: 'GDL' }] } };
      }
      if (!url.includes('script=9999') && cuerpo.action !== 'updateIFStatus') {
        return { data: { success: true, data: [
          ...Object.keys(fisico).map(id => fila(id, { value: '1', text: 'GDL' })),
          fila('10', { value: '3', text: 'MEX' })
        ] } };
      }
      const f = falla?.action === cuerpo.action ? falla : null;
      if (f) falla = null;
      if (f?.cuando === 'antes') throw new Error('socket hang up');
      if (f?.cuando === 'rechazo') return { data: { success: false, code: 'X', error: 'periodo cerrado' } };
      let data;
      try {
        data = cuerpo.action === 'updateIFStatus' ? enviarIF(cuerpo)
          : await ns.llamar(cuerpo.action, (({ action, ...d }) => d)(cuerpo));
      } catch (e) {
        data = { success: false, code: e.code, error: e.message };
      }
      if (f?.cuando === 'despues') throw new Error('timeout of 90000ms exceeded');
      return { data };
    }
  };
  require.cache[require.resolve('../config/netsuiteRestlet')] = { loaded: true, exports: cliente };

  const app = express();
  app.use(express.json());
  app.use('/api/transferencias', require('../routes/transferencias'));
  app.use('/netsuite', require('../routes/netsuite'));
  const puertoApi = await escuchar(app);

  const usuario = (id, rol, ubicacion_id = 1) => jwt.sign({ id, rol, ubicacion_id }, SECRETO);
  const SC = usuario(1, 'supply_chain');
  const JEFE = usuario(2, 'jefe_almacen');
  const AUX = usuario(3, 'aux_almacen');
  const JEFE_MEX = usuario(4, 'jefe_almacen', 2);
  const pedir = async (token, metodo, ruta, cuerpo) => {
    const base = ruta.startsWith('/netsuite') ? '' : '/api/transferencias';
    const r = await fetch(`http://127.0.0.1:${puertoApi}${base}${ruta}`, {
      method: metodo, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: cuerpo && JSON.stringify(cuerpo)
    });
    return { ...(await r.json()), status: r.status };
  };
  const ok = async (...args) => {
    const r = await pedir(...args);
    assert.strictEqual(r.status, 200, `${args[1]} ${args[2]}: ${r.error}`);
    return r;
  };
  const error = async (status, ...args) => {
    const r = await pedir(...args);
    assert.strictEqual(r.status, status, `${args[1]} ${args[2]} -> ${r.status} ${r.error || ''}`);
    return r;
  };
  const libre = async id => (await ns.llamar('consultarLotes', { ubicacionId: '1', loteIds: [id] })).lotes[0].disponible;
  const lote = (t, id, estado = 'apartado') => t.lineas.flatMap(l => l.lotes).find(x => x.lote_id === id && x.estado === estado);
  const solicitud = (m2, lotes, extra = {}) => ({
    origen_id: '1', destino_id: '3', solicitado_por: 'Gerencia', lineas: [{ sku: 'SKU-A', m2, variacion_pct: 5, lotes }], ...extra
  });
  const revisar = (t, id, placas = 2) =>
    ok(AUX, 'POST', `/${t.id}/lotes/${lote(t, id).id}/revisar`, { lote_escaneado: `L${id}`, placas });
  const cancelar = t => ok(SC, 'POST', `/${t.id}/cancelar`, { motivo: 'prueba' });
  const pasa = nombre => console.log(`✓ ${nombre}`);

  // --- Permisos y validaciones ---
  const cat = await ok(SC, 'GET', '/catalogos');
  assert.deepStrictEqual(cat.ubicaciones, [{ id: '1', nombre: 'GDL' }, { id: '3', nombre: 'MEX' }]);
  assert.strictEqual((await ok(SC, 'GET', '/existencias?origenId=1')).lotes.length, 5);
  await error(403, JEFE, 'POST', '/', solicitud(20));
  await error(403, usuario(9, 'gerente'), 'GET', '/');
  await error(400, SC, 'POST', '/', solicitud(20, [], { destino_id: '1' }));
  await error(400, SC, 'POST', '/', solicitud(0));
  await error(400, SC, 'POST', '/', solicitud(20, [], { lineas: [{ sku: 'SKU-A', m2: 20 }] })); // sin porcentaje
  await error(409, SC, 'POST', '/', solicitud(35)); // hay 34 m² disponibles
  await error(400, SC, 'POST', '/', solicitud(20, [{ loteId: '20', m2: 1 }])); // lote de otro material
  await error(409, SC, 'POST', '/', solicitud(20, [{ loteId: '10', m2: 11 }])); // más de lo disponible
  process.env.TRANSFERENCIAS_ACTIVAS = 'false';
  await error(503, SC, 'POST', '/', solicitud(20));
  process.env.TRANSFERENCIAS_ACTIVAS = 'true';
  pasa('Permisos, validaciones e interruptor');

  // --- Flujo sin cambios ---
  let t = await ok(SC, 'POST', '/', solicitud(20));
  assert.match(t.folio, /^TR-\d{4}-0001$/);
  assert.deepStrictEqual(t.pendiente_de, ['jefe_almacen']);
  await error(404, JEFE_MEX, 'GET', `/${t.id}`);
  assert.strictEqual((await ok(JEFE_MEX, 'GET', '/')).transferencias.length, 0);
  assert.strictEqual((await ok(JEFE, 'GET', '/')).pendientes, 1);
  await error(409, JEFE, 'POST', `/${t.id}/confirmar`, { lotes: [{ loteId: '10', m2: 99 }] });
  await error(409, JEFE, 'POST', `/${t.id}/confirmar`, { lotes: [{ loteId: '20', m2: 5 }] }); // otro material
  t = await ok(JEFE, 'POST', `/${t.id}/confirmar`, { lotes: [{ loteId: '10', m2: 10 }, { loteId: '11', m2: 10 }] });
  assert.strictEqual(t.estado, 'en_revision');
  assert.ok(t.to_tranid);
  assert.strictEqual(await libre('10'), 0);
  await error(409, AUX, 'POST', `/${t.id}/lotes/${lote(t, '10').id}/revisar`, { lote_escaneado: 'L11', placas: 2 });
  await error(409, AUX, 'POST', `/${t.id}/cerrar-revision`);
  await revisar(t, '10');
  await revisar(t, '11');
  t = await ok(AUX, 'POST', `/${t.id}/cerrar-revision`);
  assert.deepStrictEqual([t.estado, t.if_id, t.pendiente_de], ['por_aprobar', null, ['jefe_almacen']]); // el Auxiliar no crea la IF
  await error(403, AUX, 'POST', `/${t.id}/crear-if`);
  await error(403, SC, 'POST', `/${t.id}/crear-if`);
  await error(403, AUX, 'POST', `/${t.id}/devolver-revision`, { comentario: 'x' });
  await error(400, JEFE, 'POST', `/${t.id}/devolver-revision`);
  t = await ok(JEFE, 'POST', `/${t.id}/devolver-revision`, { comentario: 'cuenta otra vez' });
  assert.strictEqual(t.estado, 'en_revision');
  await ok(AUX, 'POST', `/${t.id}/cerrar-revision`);
  t = await ok(JEFE, 'POST', `/${t.id}/crear-if`);
  assert.strictEqual(t.estado, 'preparada');
  assert.strictEqual(ns.docs.get(t.if_id).campos.shipstatus, 'A');
  t = await ok(AUX, 'POST', `/${t.id}/en-riel`);
  assert.strictEqual(ns.docs.get(t.if_id).campos.shipstatus, 'B');
  pasa('Flujo sin cambios: apartar, revisar, IF en Picked y en riel');

  // --- Incidencia ---
  const ifAnterior = t.if_id;
  await error(400, AUX, 'POST', `/${t.id}/incidencia`, { motivo: 'rota', lotes: [] });
  await error(403, AUX, 'POST', `/${t.id}/incidencia/resolver`, { confirmar: true });
  await error(409, JEFE, 'POST', `/${t.id}/incidencia/resolver`, { confirmar: true }); // nada reportado
  const reportar = () => ok(AUX, 'POST', `/${t.id}/incidencia`, { motivo: 'placa rota', lotes: [lote(t, '10').id] });
  t = await reportar();
  assert.ok(t.estado === 'en_riel' && t.if_id === ifAnterior && ns.docs.has(ifAnterior)); // el Auxiliar no elimina la IF
  assert.deepStrictEqual(t.pendiente_de, ['jefe_almacen']);
  const salidaReportada = { ifTranid: t.if_tranid, ifInternalId: t.if_id, ubicacion_id: 1, items: [{ sku: 'SKU-A', lote: 'L10' }], signatures: {} };
  await error(409, AUX, 'POST', '/netsuite/confronta-validar', salidaReportada);
  assert.strictEqual((await error(409, AUX, 'POST', '/netsuite/submit', salidaReportada)).code, 'PROBLEMA');
  await error(409, AUX, 'POST', `/${t.id}/incidencia`, { motivo: 'otra vez', lotes: [lote(t, '10').id] });
  await error(400, JEFE, 'POST', `/${t.id}/incidencia/resolver`, { confirmar: false });
  t = await ok(JEFE, 'POST', `/${t.id}/incidencia/resolver`, { confirmar: false, comentario: 'está bien' });
  assert.deepStrictEqual([t.estado, t.pendiente_de], ['en_riel', ['aux_almacen', 'jefe_almacen']]);
  await reportar();
  t = await ok(JEFE, 'POST', `/${t.id}/incidencia/resolver`, { confirmar: true });
  assert.ok(t.estado === 'en_revision' && !t.if_id && !ns.docs.has(ifAnterior));
  assert.ok(!lote(t, '10').revisado_at && lote(t, '11').revisado_at);

  // Placas: solo cuando las medidas y los m² cuadran
  const { medirPlacas } = require('../services/loteParser');
  assert.deepStrictEqual(medirPlacas(12.88, 'NA058-3.22X2.00'), { area: 6.44, total: 2 });
  assert.deepStrictEqual(medirPlacas('3.1296', 'NA081-3.26X1.92'), { area: 6.2592, total: 0.5 });
  for (const [m2, nombre] of [[100, 'MRL001'], [5.37, 'BG067-3.00X179'], [22.68, 'MX059 60X60'], [10.24, 'CA097-3.20X1.80'], [0, 'A-1X1']]) {
    assert.strictEqual(medirPlacas(m2, nombre), null, nombre);
  }
  assert.ok('medida' in lote(t, '10') && 'medida' in (await ok(JEFE, 'GET', `/${t.id}/disponibles`)).lotes[0]);

  // Con otro lote sin revisar, el almacén conserva la transferencia entre sus pendientes
  const { pendienteDe } = require('../services/transferenciasReglas');
  const conFaltante = { ...t, cambios: [{ estado: 'pendiente', tipo: 'quitar', original_id: lote(t, '10').id, linea_id: t.lineas[0].id }],
    lineas: t.lineas.map(l => ({ ...l, lotes: l.lotes.map(x => ({ ...x, revisado_at: null })) })) };
  assert.ok(pendienteDe(conFaltante).includes('aux_almacen') && pendienteDe(conFaltante).includes('supply_chain'));

  // --- Cambio dentro de la variación: decide el Jefe, con ambos lotes apartados ---
  t = await ok(AUX, 'POST', `/${t.id}/cambios`, {
    tipo: 'sustituir', original_id: lote(t, '10').id, lote_escaneado: 'l12', m2: 10, placas: 2, motivo: 'rota'
  });
  assert.strictEqual(t.cambios[0].decide, 'jefe_almacen');
  assert.deepStrictEqual([await libre('10'), await libre('12')], [0, 0]);
  await error(409, AUX, 'POST', `/${t.id}/cerrar-revision`);
  await error(403, AUX, 'POST', `/${t.id}/cambios/${t.cambios[0].id}/decidir`, { aprobar: true });
  t = await ok(JEFE, 'POST', `/${t.id}/cambios/${t.cambios[0].id}/decidir`, { aprobar: true });
  assert.deepStrictEqual([await libre('10'), await libre('12')], [10, 0]);
  t = await ok(JEFE, 'POST', `/${t.id}/cerrar-revision`); // si termina el Jefe, crea la IF en el mismo paso
  assert.ok(t.estado === 'preparada' && t.if_id && t.if_id !== ifAnterior);
  t = await cancelar(t);
  assert.deepStrictEqual([t.estado, await libre('11'), await libre('12')], ['cancelada', 10, 10]);
  pasa('Incidencia, cambio con ambos lotes apartados, IF creada por el Jefe y cancelación con IF');

  // --- Lote sugerido y faltante: pasan por Supply Chain ---
  t = await ok(SC, 'POST', '/', solicitud(20, [{ loteId: '10', m2: 10 }]));
  t = await ok(JEFE, 'POST', `/${t.id}/confirmar`, { lotes: [{ loteId: '11', m2: 10 }] });
  assert.deepStrictEqual(t.motivos_autorizacion.map(m => m.tipo).sort(), ['cantidad', 'lote_sugerido']);
  assert.strictEqual(await libre('11'), 0); // lo que hay ya quedó apartado
  await error(400, SC, 'POST', `/${t.id}/autorizar`, { aprobar: false });
  t = await ok(SC, 'POST', `/${t.id}/autorizar`, { aprobar: false, comentario: 'usa el sugerido' });
  assert.strictEqual(t.estado, 'solicitada');
  t = await ok(JEFE, 'POST', `/${t.id}/confirmar`, { lotes: [{ loteId: '10', m2: 10 }] });
  assert.deepStrictEqual([await libre('10'), await libre('11')], [0, 10]);
  t = await ok(SC, 'POST', `/${t.id}/autorizar`, { aprobar: true });
  t = await ok(AUX, 'POST', `/${t.id}/cambios`, {
    tipo: 'sustituir', original_id: lote(t, '10').id, lote_escaneado: 'L12', m2: 10, placas: 2, motivo: 'tapado'
  });
  assert.strictEqual(t.cambios[0].decide, 'supply_chain');
  assert.deepStrictEqual(t.pendiente_de, ['supply_chain']); // no queda otro lote por revisar
  await error(403, JEFE, 'POST', `/${t.id}/cambios/${t.cambios[0].id}/decidir`, { aprobar: true });
  t = await ok(SC, 'POST', `/${t.id}/cambios/${t.cambios[0].id}/decidir`, { aprobar: false, comentario: 'no' });
  assert.deepStrictEqual([await libre('10'), await libre('12')], [0, 10]);
  assert.strictEqual(lote(t, '10').estado, 'apartado');
  // Proponer otra vez el lote rechazado, reducir y agregar
  t = await ok(AUX, 'POST', `/${t.id}/cambios`, { tipo: 'ajustar', original_id: lote(t, '10').id, m2: 8, placas: 1, motivo: 'despostillada' });
  t = await ok(AUX, 'POST', `/${t.id}/cambios`, { tipo: 'agregar', linea_id: t.lineas[0].id, lote_escaneado: 'L12', m2: 10, placas: 2, motivo: 'completar' });
  const pendientes = t.cambios.filter(c => c.estado === 'pendiente');
  assert.strictEqual(pendientes.length, 2);
  for (const c of pendientes) t = await ok(SC, 'POST', `/${t.id}/cambios/${c.id}/decidir`, { aprobar: true });
  assert.deepStrictEqual([await libre('10'), await libre('12'), t.lineas[0].m2_apartados], [2, 0, 18]);
  assert.ok(lote(t, '10').revisado_at);
  // No se puede quedar sin material
  t = await ok(AUX, 'POST', `/${t.id}/cambios`, { tipo: 'quitar', original_id: lote(t, '10').id, motivo: 'rota' });
  t = await ok(SC, 'POST', `/${t.id}/cambios/${t.cambios.at(-1).id}/decidir`, { aprobar: true });
  t = await ok(AUX, 'POST', `/${t.id}/cambios`, { tipo: 'quitar', original_id: lote(t, '12').id, motivo: 'rota' });
  await error(409, SC, 'POST', `/${t.id}/cambios/${t.cambios.at(-1).id}/decidir`, { aprobar: true });
  t = await cancelar(t); // con un cambio pendiente
  assert.strictEqual(t.cambios.at(-1).estado, 'cancelado');
  assert.deepStrictEqual([await libre('10'), await libre('12')], [10, 10]);
  pasa('Lote sugerido, faltante y los cuatro tipos de cambio');

  // --- Salida en el contenedor ---
  const enRiel = async (id = '10') => {
    let s = await ok(SC, 'POST', '/', solicitud(10));
    s = await ok(JEFE, 'POST', `/${s.id}/confirmar`, { lotes: [{ loteId: id, m2: 10 }] });
    await revisar(s, id);
    await ok(JEFE, 'POST', `/${s.id}/cerrar-revision`);
    return s;
  };
  const png = 'data:image/png;base64,iVBORw0KGgo=';
  const DOS = { auxAlmacen: png, jefeAlmacen: png };
  const placas = (...ids) => ids.map(id => ({ sku: 'SKU-A', lote: `L${id}` }));
  const salida = (s, items, signatures) => ({
    ifTranid: s.if_tranid, ifInternalId: s.if_id, ubicacion_id: 1, items, signatures
  });
  const shipstatus = s => ns.docs.get(s.if_id).campos.shipstatus;

  t = await enRiel();
  t = await ok(AUX, 'GET', `/${t.id}`);
  await error(409, AUX, 'POST', '/netsuite/submit', salida(t, placas(10, 10), DOS)); // todavía no está en riel
  t = await ok(AUX, 'POST', `/${t.id}/en-riel`);
  const { ifs } = await ok(AUX, 'GET', '/netsuite/ifs');
  assert.deepStrictEqual(ifs.map(i => [i.internalId, i.esTransferencia]), [[t.if_id, true], ['900', false]]);
  const revisarSalida = async items => (await ok(AUX, 'POST', '/netsuite/confronta-validar', salida(t, items))).discrepancias.map(d => d.tipo);
  assert.deepStrictEqual(await revisarSalida(placas(10)), ['cantidad_faltante']);
  assert.deepStrictEqual(await revisarSalida(placas(10, 10, 10)), ['cantidad_sobrante']);
  assert.deepStrictEqual(await revisarSalida(placas(11)), ['linea_faltante', 'sku_lote_no_esperado']);
  assert.deepStrictEqual(await revisarSalida([null, ...placas(10, 10)]), []); // null = fila borrada en la tabla
  await error(409, AUX, 'POST', '/netsuite/submit', salida(t, placas(10), DOS));
  await error(400, AUX, 'POST', '/netsuite/submit', salida(t, placas(10, 10), { auxAlmacen: png, cliente: png }));
  await error(403, SC, 'POST', '/netsuite/submit', salida(t, placas(10, 10), DOS));
  await error(404, JEFE_MEX, 'POST', '/netsuite/submit', salida(t, placas(10, 10), DOS));
  falla = { action: 'firma' };
  await error(502, AUX, 'POST', '/netsuite/submit', salida(t, placas(10, 10), DOS));
  falla = { action: 'updateIFStatus', cuando: 'rechazo' };
  await error(409, AUX, 'POST', '/netsuite/submit', salida(t, placas(10, 10), DOS));
  assert.deepStrictEqual([shipstatus(t), (await ok(AUX, 'GET', `/${t.id}`)).estado], ['B', 'en_riel']);
  firmas.length = 0;
  await ok(AUX, 'POST', '/netsuite/submit', salida(t, placas(10, 10), { ...DOS, cliente: png }));
  assert.deepStrictEqual(firmas.sort(), [`${t.if_tranid}_auxAlmacen.png`, `${t.if_tranid}_jefeAlmacen.png`]);
  t = await ok(AUX, 'GET', `/${t.id}`);
  assert.deepStrictEqual([shipstatus(t), t.estado, t.eventos.at(-1).datos.placas], ['C', 'enviada', 2]);
  await ok(AUX, 'POST', '/netsuite/submit', salida(t, placas(10, 10), DOS)); // repetir no falla ni vuelve a firmar
  assert.strictEqual(firmas.length, 2);
  await error(409, SC, 'POST', `/${t.id}/cancelar`, { motivo: 'x' });

  // Se corta después de enviar: volver a firmar en el escáner la termina
  t = await enRiel('11');
  t = await ok(AUX, 'POST', `/${t.id}/en-riel`);
  falla = { action: 'updateIFStatus', cuando: 'despues' };
  assert.strictEqual((await error(502, AUX, 'POST', '/netsuite/submit', salida(t, placas(11, 11), DOS))).code, 'OPERACION_PENDIENTE');
  await ok(AUX, 'POST', '/netsuite/submit', salida(t, placas(11, 11), DOS));
  assert.strictEqual((await ok(AUX, 'GET', `/${t.id}`)).estado, 'enviada');
  // El simulador no descuenta existencias al enviar: se cierran las TO para liberar los lotes
  ns.docs.forEach(d => { if (d.tipo === 'transferorder') d.lineas.forEach(l => { l.isclosed = true; }); });
  pasa('Salida: placas completas, dos firmas, IF en Shipped y reintentos');

  // --- Dos Jefes con el mismo lote, y dos acciones a la vez ---
  const [x, y] = [await ok(SC, 'POST', '/', solicitud(10)), await ok(SC, 'POST', '/', solicitud(10))];
  const carrera = await Promise.all([x, y].map(s => pedir(JEFE, 'POST', `/${s.id}/confirmar`, { lotes: [{ loteId: '10', m2: 10 }] })));
  assert.deepStrictEqual(carrera.map(r => r.status).sort(), [200, 409]);
  assert.strictEqual(await libre('10'), 0);
  const [gana, pierde] = carrera[0].status === 200 ? [x, y] : [y, x];
  assert.strictEqual((await ok(JEFE, 'GET', `/${pierde.id}`)).estado, 'solicitada');
  const doble = await Promise.all([1, 2].map(() => pedir(SC, 'POST', `/${gana.id}/cancelar`, { motivo: 'doble clic' })));
  assert.deepStrictEqual(doble.map(r => r.status).sort(), [200, 409]);
  await error(409, JEFE, 'POST', `/${pierde.id}/confirmar`, { version: 1, lotes: [{ loteId: '99', m2: 1 }] });
  await cancelar(pierde);
  pasa('Dos Jefes con el mismo lote y doble clic');

  // --- NetSuite falla a la mitad ---
  t = await ok(SC, 'POST', '/', solicitud(10));
  falla = { action: 'crearTO', cuando: 'rechazo' };
  await error(409, JEFE, 'POST', `/${t.id}/confirmar`, { lotes: [{ loteId: '10', m2: 10 }] });
  assert.strictEqual((await ok(JEFE, 'GET', `/${t.id}`)).operacion, null); // rechazo claro: se puede corregir
  falla = { action: 'crearTO', cuando: 'despues' };
  const cortada = await error(502, JEFE, 'POST', `/${t.id}/confirmar`, { lotes: [{ loteId: '10', m2: 10 }] });
  assert.strictEqual(cortada.code, 'OPERACION_PENDIENTE');
  await error(409, SC, 'POST', `/${t.id}/cancelar`, { motivo: 'x' }); // bloqueada hasta terminar
  const antes = ns.docs.size;
  t = await ok(JEFE, 'POST', `/${t.id}/reintentar`);
  assert.ok(t.estado === 'en_revision' && t.to_id && ns.docs.size === antes); // no duplicó la TO
  await revisar(t, '10');
  falla = { action: 'crearIF', cuando: 'antes' };
  await error(502, JEFE, 'POST', `/${t.id}/cerrar-revision`);
  await error(403, AUX, 'POST', `/${t.id}/reintentar`); // reintentar crearía la IF
  t = await ok(JEFE, 'POST', `/${t.id}/reintentar`);
  assert.strictEqual(t.estado, 'preparada');
  falla = { action: 'eliminarIF', cuando: 'despues' };
  await error(502, JEFE, 'POST', `/${t.id}/incidencia`, { motivo: 'rota', lotes: [lote(t, '10').id] });
  t = await ok(JEFE, 'POST', `/${t.id}/reintentar`); // la IF ya no existe
  assert.strictEqual(t.estado, 'en_revision');
  await error(409, AUX, 'POST', `/${t.id}/reintentar`);
  pasa('NetSuite rechaza, se corta antes o después: se retoma sin duplicar');

  // --- El proceso muere a media operación ---
  sql(`update transferencias set operacion = '{"evento":"cancelada","actor":1,"iniciada_at":"${new Date().toISOString()}","pasos":[],"resultado":{"cabecera":{"estado":"cancelada"}}}' where id = ${t.id};`);
  await error(409, SC, 'POST', `/${t.id}/reintentar`); // reciente: puede seguir viva
  sql(`update transferencias set operacion = jsonb_set(operacion, '{iniciada_at}', '"2020-01-01T00:00:00Z"') where id = ${t.id};`);
  assert.strictEqual((await ok(SC, 'POST', `/${t.id}/reintentar`)).estado, 'cancelada');
  pasa('Una operación abandonada se puede retomar');

  // --- Alerta y auditoría ---
  t = await ok(SC, 'POST', '/', solicitud(10));
  sql(`update transferencias set ultimo_avance_at = now() - interval '49 hours' where id = ${t.id};`);
  assert.strictEqual((await ok(SC, 'GET', '/')).sin_avance, 1);
  const eventos = (await ok(SC, 'GET', `/${x.id}`)).eventos;
  assert.strictEqual(eventos[0].evento, 'solicitud_creada');
  assert.strictEqual(eventos[0].actor.nombre_completo, 'Supply');
  assert.ok(eventos.every(e => e.evento === 'solicitud_creada' || e.datos.estado_antes));
  assert.strictEqual((await ok(SC, 'GET', '/?estado=cancelada')).transferencias.length, 5);
  pasa('Alerta sin avance y auditoría');

  // --- Solo el backend accede a las tablas ---
  const anon = jwt.sign({ role: 'anon' }, SECRETO);
  const intento = await fetch(`http://127.0.0.1:${puerto}/transferencias`, { headers: { authorization: `Bearer ${anon}` } });
  assert.ok(!intento.ok);
  const rpc = await fetch(`http://127.0.0.1:${puerto}/rpc/transferencia_crear`, {
    method: 'POST', headers: { authorization: `Bearer ${anon}`, 'content-type': 'application/json' },
    body: JSON.stringify({ p_datos: {}, p_lineas: [], p_actor: 1 })
  });
  assert.ok(!rpc.ok);
  pasa('Las tablas y funciones no son accesibles con la clave pública');
}

main()
  .then(() => console.log('\n✓ Transferencias correctas'))
  .catch(e => { console.error('✗', e.stderr || e); process.exitCode = 1; })
  .finally(() => { limpiar(); servidores.forEach(s => { s.closeAllConnections(); s.close(); }); });
