/**
 * Reglas de Transferencias (TOs), sin acceso a base ni a NetSuite.
 *
 * Una transferencia `t` trae `lineas` (cada una con `lotes`) y `cambios`, tal
 * como los devuelve transferenciasService.obtener().
 */

const EPS = 1e-5;
const redondear = n => Math.round(Number(n) * 1e5) / 1e5;

const ABIERTOS = ['solicitada', 'por_autorizar', 'en_revision', 'por_aprobar', 'preparada', 'en_riel'];

const todosLosLotes = t => t.lineas.flatMap(l => l.lotes);
const lotesEn = (t, ...estados) => todosLosLotes(t).filter(x => estados.includes(x.estado));
const cambiosPendientes = t => t.cambios.filter(c => c.estado === 'pendiente');

const m2Apartados = linea => redondear(
  linea.lotes.filter(x => x.estado === 'apartado').reduce((s, x) => s + Number(x.m2), 0));

function fueraDeVariacion(linea) {
  const pedido = Number(linea.m2_solicitados);
  return Math.abs(m2Apartados(linea) - pedido) > pedido * Number(linea.variacion_pct) / 100 + EPS;
}

/** Copia de `t` con las filas de lotes de un parche ya aplicadas. */
function conLotes(t, parche) {
  return {
    ...t,
    lineas: t.lineas.map(l => ({
      ...l,
      lotes: [
        ...l.lotes.map(x => ({ ...x, ...parche.find(p => p.id === x.id) })),
        ...parche.filter(p => !p.id && p.linea_id === l.id)
      ]
    }))
  };
}

/** Líneas para el RESTlet: todo lo que debe quedar apartado en la TO. */
const lineasNetSuite = t => t.lineas.map(l => ({
  articuloId: l.articulo_id,
  lotes: l.lotes.filter(x => ['apartado', 'propuesto'].includes(x.estado))
    .map(x => ({ loteId: x.lote_id, cantidad: Number(x.m2) }))
})).filter(l => l.lotes.length);

/** Verdadero si el documento de NetSuite tiene exactamente esos lotes y m². */
function mismosLotes(lineasA, lineasB) {
  const plano = ls => new Map(ls.flatMap(l => l.lotes.map(x => [String(x.loteId), Number(x.cantidad)])));
  const a = plano(lineasA);
  const b = plano(lineasB);
  return a.size === b.size && [...a].every(([id, m2]) => b.has(id) && Math.abs(b.get(id) - m2) < EPS);
}

const normalizarLote = v => String(v ?? '').trim().replace(/\s+/g, ' ').toUpperCase();

/**
 * Compara las placas escaneadas en el contenedor con las contadas en la revisión.
 * Devuelve discrepancias con la forma de la confronta ([] = salida completa).
 */
function compararSalida(t, items) {
  const porLote = new Map();
  const fila = (lote, sku) => {
    const clave = normalizarLote(lote);
    if (!porLote.has(clave)) porLote.set(clave, { sku, lote, esperadas: 0, escaneadas: 0 });
    return porLote.get(clave);
  };
  t.lineas.forEach(l => l.lotes.filter(x => x.estado === 'apartado')
    .forEach(x => { fila(x.lote, l.sku).esperadas += Number(x.placas) || 0; }));
  items.forEach(i => { fila(i.lote, i.sku).escaneadas += 1; });

  return [...porLote.values()].filter(f => f.esperadas !== f.escaneadas).map(f => ({
    tipo: !f.esperadas ? 'sku_lote_no_esperado'
      : !f.escaneadas ? 'linea_faltante'
        : f.escaneadas > f.esperadas ? 'cantidad_sobrante' : 'cantidad_faltante',
    sku: f.sku,
    lote: f.lote,
    placas_esperadas: f.esperadas,
    placas_escaneadas: f.escaneadas,
    diferencia: Math.abs(f.escaneadas - f.esperadas)
  }));
}

/** Por qué el carrito del Jefe necesita a Supply Chain ([] = no la necesita). */
function motivosAutorizacion(t) {
  return t.lineas.flatMap(l => {
    const motivos = [];
    if (fueraDeVariacion(l)) {
      motivos.push({ tipo: 'cantidad', sku: l.sku, solicitado: Number(l.m2_solicitados), apartado: m2Apartados(l) });
    }
    const omitidos = l.lotes.filter(x => x.estado === 'sugerido');
    if (omitidos.length) motivos.push({ tipo: 'lote_sugerido', sku: l.sku, lotes: omitidos.map(x => x.lote) });
    return motivos;
  });
}

/** Filas de lotes que resultan de aprobar un cambio pendiente. */
function parcheAlAprobar(t, cambio) {
  const original = todosLosLotes(t).find(x => x.id === cambio.original_id);
  const nuevo = lotesEn(t, 'propuesto').find(x => x.lote_id === cambio.nuevo_lote_id);
  switch (cambio.tipo) {
    case 'sustituir':
      // El reemplazo hereda la marca: cambiarlo después también pasa por Supply Chain
      return [
        { id: original.id, estado: 'liberado' },
        { id: nuevo.id, estado: 'apartado', es_sugerido: original.es_sugerido }
      ];
    case 'agregar':
      return [{ id: nuevo.id, estado: 'apartado' }];
    case 'quitar':
      return [{ id: original.id, estado: 'liberado' }];
    case 'ajustar':
      return [{
        id: original.id, m2: Number(cambio.m2), placas: cambio.placas,
        revisado_por: cambio.propuesto_por, revisado_at: cambio.created_at
      }];
    default:
      throw new Error(`Tipo de cambio desconocido: ${cambio.tipo}`);
  }
}

/** Supply Chain decide si el lote era suyo o si el material queda fuera de la variación. */
function quienDecide(t, cambio) {
  const original = todosLosLotes(t).find(x => x.id === cambio.original_id);
  if (original?.es_sugerido) return 'supply_chain';
  const linea = conLotes(t, parcheAlAprobar(t, cambio)).lineas.find(l => l.id === cambio.linea_id);
  return fueraDeVariacion(linea) ? 'supply_chain' : 'jefe_almacen';
}

/**
 * Alguien reportó un problema con la IF ya creada y el Jefe no ha decidido.
 * La columna se llama `requiere_aprobacion` (migración 0011).
 */
const conProblema = t => ['preparada', 'en_riel'].includes(t.estado) && t.requiere_aprobacion;

/** Roles que tienen el siguiente paso, para la bandeja. */
function pendienteDe(t) {
  if (conProblema(t)) return ['jefe_almacen'];
  switch (t.estado) {
    case 'solicitada':
    case 'por_aprobar': return ['jefe_almacen']; // el Jefe crea la IF
    case 'por_autorizar': return ['supply_chain'];
    case 'en_revision': {
      const cambios = cambiosPendientes(t);
      // El almacén sigue revisando los demás lotes mientras se decide un cambio
      const falta = lotesEn(t, 'apartado').some(x => !x.revisado_at && !cambios.some(c => c.original_id === x.id));
      const almacen = falta || !cambios.length ? ['aux_almacen', 'jefe_almacen'] : [];
      return [...new Set([...cambios.map(c => quienDecide(t, c)), ...almacen])];
    }
    case 'preparada':
    case 'en_riel': return ['aux_almacen', 'jefe_almacen'];
    default: return [];
  }
}

module.exports = {
  EPS, ABIERTOS, redondear, todosLosLotes, lotesEn, cambiosPendientes, m2Apartados, fueraDeVariacion,
  conLotes, lineasNetSuite, mismosLotes, normalizarLote, compararSalida, motivosAutorizacion, parcheAlAprobar, quienDecide, conProblema, pendienteDe
};
