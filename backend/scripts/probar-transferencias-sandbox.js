/**
 * Fase 0 de Transferencias: comprueba en SANDBOX que NetSuite permite el flujo
 * TO con lotes -> edición -> IF Picked -> Packed -> eliminar IF -> cancelar TO.
 *
 * Requiere wms_transferencias_restlet.js desplegado y, en backend/.env (o ENV_FILE):
 *   credenciales NetSuite de sandbox y NETSUITE_TRANSFER_RESTLET_SCRIPT_ID
 *   (opcional NETSUITE_TRANSFER_RESTLET_DEPLOY_ID, por defecto 1)
 *
 * Uso (todos son internalid):
 *   node scripts/probar-transferencias-sandbox.js \
 *     --origen 5 --destino 1 --articulo 1234 --cliente 567
 *
 * El artículo necesita 2 lotes con disponible en el origen. Crea registros de
 * prueba: la IF se elimina y la TO queda cerrada. Se niega a correr en producción.
 */

const EPS = 0.0001;
// Obligatorio en el formulario de SO: "Aplicación" = Piso
const CAMPOS_VENTA = { custbody28: '4' };

async function correr({ llamar, buscarEnEscaner, leerIF }, args, log = console.log) {
  const { origen, destino, articulo, cliente } = args;
  const corrida = `F0-${Date.now()}`;
  const resultados = [];
  let toId = null;
  let ifId = null;

  const anotar = (nombre, ok, detalle = '') => {
    resultados.push({ nombre, ok });
    log(`${ok === null ? '?' : ok ? '✓' : '✗'} ${nombre}${detalle ? ` · ${detalle}` : ''}`);
    return ok;
  };
  const disponibles = async (...lotes) => {
    const r = await llamar('consultarLotes', { ubicacionId: origen, loteIds: lotes.map(l => l.loteId) });
    // Un lote sin disponible puede no venir en la búsqueda: equivale a 0
    return lotes.map(l => r.lotes.find(x => x.loteId === l.loteId)?.disponible ?? 0);
  };
  const lineas = (...lotes) => [{
    articuloId: articulo, lotes: lotes.map(l => ({ loteId: l.loteId, cantidad: l.disponible }))
  }];
  const mismosLotes = (doc, ...lotes) => {
    const reales = doc.lineas.flatMap(l => l.lotes);
    return reales.length === lotes.length && lotes.every(l =>
      reales.some(r => r.loteId === l.loteId && Math.abs(r.cantidad - l.disponible) < EPS));
  };
  const vender = lote => llamar('probarVenta', {
    clienteId: cliente, ubicacionId: origen, articuloId: articulo, loteId: lote.loteId, cantidad: lote.disponible,
    campos: CAMPOS_VENTA
  });

  try {
    const { lotes } = await llamar('consultarLotes', { ubicacionId: origen, articuloId: articulo });
    const [a, b] = lotes.filter(l => l.disponible > EPS);
    if (!b) throw new Error('El artículo necesita al menos 2 lotes con disponible en el origen');
    log(`Lote A: ${a.lote} (${a.disponible} m²) · Lote B: ${b.lote} (${b.disponible} m²)\n`);

    // Sin este control, una SO rechazada por otro motivo parecería un apartado correcto
    const control = await vender(a);
    const controlOk = control.vendible && Math.abs((await disponibles(a))[0] - a.disponible) < EPS;
    anotar('Control: el lote A se puede vender antes de la TO', controlOk ? true : null, control.motivo);

    const datosTO = { wmsId: corrida, origenId: origen, destinoId: destino, lineas: lineas(a), memo: 'PRUEBA WMS TRANSFERENCIAS' };
    const creada = await llamar('crearTO', datosTO);
    toId = creada.to.id;
    anotar('Crear TO con lote', mismosLotes(creada.to, a), creada.to.tranid);

    let [dispA] = await disponibles(a);
    if (!anotar('La TO aparta el lote sin volver a guardarla', dispA < EPS, `disponible ${dispA}`)) {
      await llamar('actualizarTO', { toId, lineas: lineas(a) });
      [dispA] = await disponibles(a);
      anotar('El lote queda apartado al volver a guardar la TO', dispA < EPS, `disponible ${dispA}`);
    }
    const venta = await vender(a);
    anotar('Una SO no puede tomar el lote apartado', controlOk ? !venta.vendible : null, venta.motivo);

    const repetida = await llamar('crearTO', datosTO);
    anotar('Repetir la creación no duplica la TO', repetida.repetida && repetida.to.id === toId);

    let to = (await llamar('actualizarTO', { toId, lineas: lineas(a, b) })).to;
    let disp = await disponibles(a, b);
    anotar('Apartar ambos lotes durante un cambio', mismosLotes(to, a, b) && disp.every(d => d < EPS), `A ${disp[0]}, B ${disp[1]}`);

    to = (await llamar('actualizarTO', { toId, lineas: lineas(b) })).to;
    disp = await disponibles(a, b);
    anotar('Aprobar el cambio libera el lote original',
      mismosLotes(to, b) && Math.abs(disp[0] - a.disponible) < EPS && disp[1] < EPS, `A ${disp[0]}, B ${disp[1]}`);

    let creadaIF = (await llamar('crearIF', { wmsId: corrida, toId })).if;
    ifId = creadaIF.id;
    anotar('Crear IF en Picked con el lote de la TO', mismosLotes(creadaIF, b), creadaIF.tranid);
    anotar('Picked no aparece en el escáner', !(await buscarEnEscaner(creadaIF.tranid)));

    const bloqueo = await llamar('actualizarTO', { toId, lineas: lineas(a) }).then(() => null, e => e);
    anotar('La TO no se edita mientras tenga IF', bloqueo?.code === 'WMS_TO_CON_IF', bloqueo?.message);

    await llamar('empacarIF', { ifId, toId });
    anotar('Packed aparece en el escáner', await buscarEnEscaner(creadaIF.tranid));
    const leida = await leerIF(ifId, creadaIF.tranid);
    anotar('El WMS lee el lote de la IF para la confronta',
      leida.lineas.length === 1 && leida.lineas[0].lote === b.lote, `${leida.sourceDoc} · ${leida.lineas[0]?.lote}`);

    await llamar('eliminarIF', { ifId, toId });
    ifId = null;
    to = (await llamar('actualizarTO', { toId, lineas: lineas(a) })).to;
    anotar('Incidencia: eliminar la IF permite editar la TO', mismosLotes(to, a));

    creadaIF = (await llamar('crearIF', { wmsId: `${corrida}-2`, toId })).if;
    ifId = creadaIF.id;
    anotar('Rehacer la IF con el lote corregido', mismosLotes(creadaIF, a), creadaIF.tranid);
    await llamar('eliminarIF', { ifId, toId });
    ifId = null;

    await llamar('cancelarTO', { toId });
    toId = null;
    disp = await disponibles(a, b);
    anotar('Cancelar la TO libera el material',
      Math.abs(disp[0] - a.disponible) < EPS && Math.abs(disp[1] - b.disponible) < EPS, `A ${disp[0]}, B ${disp[1]}`);
  } catch (e) {
    anotar('Ejecución interrumpida', false, `${e.code ? `${e.code}: ` : ''}${e.message}`);
  } finally {
    // Si algo falló a la mitad, no dejar material de sandbox apartado
    for (const [accion, activo, datos] of [
      ['eliminarIF', ifId, { ifId, toId }],
      ['cancelarTO', toId, { toId }]
    ]) {
      if (!activo) continue;
      await llamar(accion, datos).catch(e =>
        log(`⚠ Limpieza manual pendiente: ${accion} ${JSON.stringify(datos)} · ${e.message}`));
    }
  }
  return resultados;
}

function leerArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) args[argv[i].replace(/^--/, '')] = argv[i + 1];
  const faltan = ['origen', 'destino', 'articulo', 'cliente'].filter(k => !/^\d+$/.test(args[k] || ''));
  if (faltan.length) throw new Error(`Faltan o no son internalid: ${faltan.map(f => `--${f}`).join(', ')}`);
  return args;
}

async function main() {
  const path = require('path');
  const args = leerArgs(process.argv.slice(2));
  require('dotenv').config({ path: process.env.ENV_FILE || path.join(__dirname, '../.env') });

  const cliente = require('../config/netsuiteRestlet');
  const { netsuite } = require('../config/environments');
  const fulfillment = require('../services/netsuiteFulfillmentService');

  const esSandbox = v => /[-_]sb\d+/i.test(String(v || ''));
  if (![netsuite.accountId, netsuite.realm, cliente.defaults.baseURL].every(esSandbox)) {
    throw new Error('Esta prueba solo corre en sandbox: revisa NETSUITE_ACCOUNT_ID, NETSUITE_REALM y NETSUITE_RESTLET_URL');
  }
  const scriptId = process.env.NETSUITE_TRANSFER_RESTLET_SCRIPT_ID;
  if (!scriptId) throw new Error('Falta NETSUITE_TRANSFER_RESTLET_SCRIPT_ID');
  const ruta = (s, d) => `/app/site/hosting/restlet.nl?script=${s}&deploy=${d}`;

  const api = {
    async llamar(action, datos) {
      const { data } = await cliente.post(
        ruta(scriptId, process.env.NETSUITE_TRANSFER_RESTLET_DEPLOY_ID || '1'), { action, ...datos });
      if (!data?.success) {
        throw Object.assign(new Error(data?.error || 'Respuesta inválida del RESTlet'), { code: data?.code });
      }
      return data;
    },
    async buscarEnEscaner(tranid) {
      const { scriptId: s, deployId: d, searchId } = netsuite.searchRestlet;
      const { data } = await cliente.post(ruta(s, d), { searchId, limit: 1000, start: 0 });
      if (!data?.success) throw new Error(data?.error || 'Falló la búsqueda de IFs del escáner');
      return (data.data || []).some(f => f.tranid === tranid);
    },
    leerIF: (id, tranid) => fulfillment.getIFEsperadaPorId(id, tranid)
  };

  const resultados = await correr(api, args);
  const cuenta = v => resultados.filter(r => r.ok === v).length;
  console.log(`\n${cuenta(true)} correctas, ${cuenta(false)} fallidas, ${cuenta(null)} sin conclusión`);
  process.exitCode = resultados.every(r => r.ok) ? 0 : 1;
}

if (require.main === module) {
  main().catch(e => { console.error('✗', e.message); process.exitCode = 1; });
}

module.exports = { correr };
