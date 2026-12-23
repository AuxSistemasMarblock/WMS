/**
 * Prueba local (sin NetSuite) de wms_transferencias_restlet.js y del guion de
 * la fase 0. Simula en memoria N/record, N/search y el apartado por lote.
 * NO demuestra cómo se comporta NetSuite: eso lo hace probar-transferencias-sandbox.js.
 *
 * Uso: node scripts/test-transferencias-restlet.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { correr } = require('./probar-transferencias-sandbox');

// fisico: m² por lote · articulos: artículo de cada lote (por defecto, el 7)
function simularNetSuite({ aparta = true, sandbox = true, fisico = { 10: 20.5, 11: 12.25 }, articulos = {} } = {}) {
  const docs = new Map();
  let siguiente = 100;

  const lista = () => {
    const filas = [];
    return {
      filas,
      getLineCount: () => filas.length,
      insertLine: ({ line }) => { filas.splice(line, 0, {}); },
      removeLine: ({ line }) => { filas.splice(line, 1); },
      getSublistValue: ({ fieldId, line }) => filas[line][fieldId],
      setSublistValue: ({ fieldId, line, value }) => { filas[line][fieldId] = value; }
    };
  };
  const comprometido = (loteId, excepto) => [...docs.values()]
    .filter(d => d.id !== excepto && ['transferorder', 'salesorder'].includes(d.tipo))
    .flatMap(d => d.lineas).filter(l => !l.isclosed).flatMap(l => l.lotes)
    .filter(x => String(x.issueinventorynumber) === String(loteId))
    .reduce((s, x) => s + x.quantity, 0);

  const abrir = (tipo, base = { campos: {}, lineas: [] }, id = null) => {
    const campos = { ...base.campos };
    const items = lista();
    base.lineas.forEach(({ lotes, ...l }) => {
      const det = lista();
      det.filas.push(...lotes.map(x => ({ ...x, previa: true })));
      items.filas.push({ ...l, det });
    });
    return {
      ...items,
      getValue: ({ fieldId }) => campos[fieldId],
      setValue: ({ fieldId, value }) => { campos[fieldId] = value; },
      hasSublistSubrecord: ({ line }) => Boolean(items.filas[line].det),
      getSublistSubrecord: ({ line }) => (items.filas[line].det ||= lista()),
      save() {
        const lineas = items.filas.map(({ det, ...l }) => ({ ...l, lotes: det ? det.filas.map(x => ({ ...x })) : [] }));
        for (const l of lineas) {
          const suma = l.lotes.reduce((s, x) => s + x.quantity, 0);
          if (Math.abs(suma - l.quantity) > 1e-4) throw new Error('Detalle de inventario no cuadra');
          if (tipo === 'itemfulfillment' || !aparta) continue;
          for (const x of l.lotes) {
            // Como NetSuite: volver a agregar un lote que la propia TO ya aparta se rechaza
            const excepto = x.previa ? id : undefined;
            if (x.quantity > fisico[x.issueinventorynumber] - comprometido(x.issueinventorynumber, excepto) + 1e-4) {
              throw new Error('Lote no disponible');
            }
          }
        }
        id ||= String(siguiente++);
        campos.tranid ||= `${tipo}-${id}`;
        docs.set(id, { id, tipo, campos, lineas });
        return id;
      }
    };
  };

  const modulos = {
    'N/record': {
      create: ({ type }) => abrir(type),
      load: ({ type, id }) => {
        const d = docs.get(String(id));
        if (!d || d.tipo !== type) {
          throw Object.assign(new Error('El registro no existe'), { name: 'RCRD_DSNT_EXIST' });
        }
        return abrir(type, d, d.id);
      },
      transform: ({ fromId, toType }) =>
        abrir(toType, { campos: { createdfrom: fromId }, lineas: docs.get(String(fromId)).lineas }),
      delete: ({ id }) => { docs.delete(String(id)); }
    },
    'N/search': {
      create: ({ type, filters }) => ({
        run: () => ({
          getRange: () => {
            const filtro = campo => filters.find(f => Array.isArray(f) && f[0] === campo)?.[2];
            if (type === 'inventorynumber') {
              const item = filtro('item') && [].concat(filtro('item')).map(String);
              const ids = (filtro('internalid') || Object.keys(fisico)).map(String)
                .filter(id => !item || item.includes(articulos[id] || '7'));
              return ids.map(id => {
                const v = {
                  inventorynumber: `L${id}`, item: articulos[id] || '7', location: '5', quantityonhand: fisico[id],
                  quantityavailable: aparta ? fisico[id] - comprometido(id) : fisico[id]
                };
                return { id, getValue: ({ name }) => v[name] };
              });
            }
            const campo = filtro('externalid') ? 'externalid' : 'createdfrom';
            return [...docs.values()].filter(d => d.tipo === type && String(d.campos[campo]) === String(filtro(campo)));
          }
        })
      })
    },
    'N/runtime': {
      isFeatureInEffect: () => false,
      EnvType: { SANDBOX: 'SANDBOX' },
      envType: sandbox ? 'SANDBOX' : 'PRODUCTION'
    },
    'N/error': { create: ({ name, message }) => Object.assign(new Error(message), { name }) }
  };

  let restlet;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../../wms_transferencias_restlet.js'), 'utf8'), {
    define: (deps, f) => { restlet = f(...deps.map(d => modulos[d])); },
    log: { error() {} }
  });

  const llamar = async (action, datos) => {
    const r = JSON.parse(JSON.stringify(restlet.post(JSON.stringify({ action, ...datos }))));
    if (!r.success) throw Object.assign(new Error(r.error), { code: r.code });
    return r;
  };
  return {
    docs,
    llamar,
    buscarEnEscaner: async t => [...docs.values()].some(d => d.campos.tranid === t && d.campos.shipstatus === 'B'),
    leerIF: async id => ({
      sourceDoc: 'TO', lineas: docs.get(id).lineas.flatMap(l => l.lotes).map(x => ({ lote: `L${x.issueinventorynumber}` }))
    })
  };
}

async function main() {
  const args = { origen: '5', destino: '1', articulo: '7', cliente: '9' };
  const callar = () => {};
  const rechaza = (p, code) => assert.rejects(p, e => e.code === code);
  const linea = (loteId, cantidad, articuloId = '7') => ({ articuloId, lotes: [{ loteId, cantidad }] });
  const nueva = { wmsId: 'x', origenId: '5', destinoId: '1', lineas: [linea('10', 20.5)] };

  // 1) El guion completo pasa cuando NetSuite aparta por lote y no deja apartados
  let ns = simularNetSuite();
  const bien = await correr(ns, args);
  assert.deepStrictEqual(bien.filter(r => r.ok !== true), []);
  assert.ok([...ns.docs.values()].every(d => d.tipo === 'transferorder' && d.lineas.every(l => l.isclosed)));

  // 2) Y lo detecta cuando no aparta
  ns = simularNetSuite({ aparta: false });
  const mal = await correr(ns, args, callar);
  for (const nombre of ['La TO aparta el lote sin volver a guardarla', 'Una SO no puede tomar el lote apartado']) {
    assert.strictEqual(mal.find(r => r.nombre === nombre).ok, false);
  }

  // 3) Protecciones del RESTlet
  ns = simularNetSuite();
  await rechaza(ns.llamar('borrarTodo', {}), 'WMS_ACCION_INVALIDA');
  await rechaza(ns.llamar('crearTO', { ...nueva, destinoId: '5' }), 'WMS_DATOS_INVALIDOS');
  await rechaza(ns.llamar('crearTO', { ...nueva, lineas: [linea('10', 0)] }), 'WMS_DATOS_INVALIDOS');
  await rechaza(ns.llamar('crearTO', { ...nueva, lineas: [linea('10', 1), linea('10', 1, '8')] }), 'WMS_DATOS_INVALIDOS');
  const { to } = await ns.llamar('crearTO', nueva);
  await assert.rejects(ns.llamar('crearTO', { ...nueva, wmsId: 'y' }), /no disponible/);
  const { if: fila } = await ns.llamar('crearIF', { wmsId: 'x', toId: to.id });
  await rechaza(ns.llamar('cancelarTO', { toId: to.id }), 'WMS_TO_CON_IF');
  await rechaza(ns.llamar('eliminarIF', { ifId: fila.id, toId: '999' }), 'WMS_IF_AJENA');
  await rechaza(ns.llamar('crearIF', { wmsId: 'x', toId: '999' }), 'WMS_IF_AJENA');
  ns.docs.get(fila.id).campos.shipstatus = 'C';
  await rechaza(ns.llamar('eliminarIF', { ifId: fila.id, toId: to.id }), 'WMS_IF_ENVIADA');
  await rechaza(ns.llamar('empacarIF', { ifId: fila.id, toId: to.id }), 'WMS_IF_ENVIADA');

  // 4) La venta de prueba nunca corre en producción
  await rechaza(simularNetSuite({ sandbox: false }).llamar('probarVenta', {}), 'WMS_SOLO_SANDBOX');

  console.log('\n✓ Pruebas locales de transferencias correctas');
}

if (require.main === module) {
  main().catch(e => { console.error('✗', e); process.exitCode = 1; });
}

module.exports = { simularNetSuite };
