/**
 * Controller de Transferencias (TOs). Capa HTTP delgada: valida ids y delega en
 * transferenciasService, que concentra permisos por ubicación y transiciones.
 */

const servicio = require('../services/transferenciasService');

const usuarioDe = req => ({ ...req.user, rol: String(req.user.rol).toLowerCase().trim() });

/** Envuelve una acción; los errores del service traen `status` y `code`. */
const responder = accion => async (req, res) => {
  try {
    const ids = {};
    for (const [nombre, valor] of Object.entries(req.params)) {
      ids[nombre] = Number(valor);
      if (!Number.isInteger(ids[nombre]) || ids[nombre] <= 0) return res.status(400).json({ error: 'Id inválido' });
    }
    res.json(await accion({ ids, usuario: usuarioDe(req), datos: req.body || {}, query: req.query }));
  } catch (e) {
    if (!e.status) console.error(`[transferencias] ${req.method} ${req.originalUrl}:`, e);
    res.status(e.status || 500).json({
      error: e.status ? e.message : 'No se pudo completar la acción', code: e.code
    });
  }
};

module.exports = {
  getCatalogos: responder(() => servicio.catalogos()),
  getExistencias: responder(async ({ query }) => ({ lotes: await servicio.existencias(query.origenId) })),
  getLista: responder(({ usuario, query }) => servicio.listar(usuario, query)),
  getDetalle: responder(({ ids, usuario }) => servicio.detalle(ids.id, usuario)),
  getDisponibles: responder(({ ids, usuario }) => servicio.disponibles(ids.id, usuario)),
  postCrear: responder(({ usuario, datos }) => servicio.crear(usuario, datos)),
  postConfirmar: responder(({ ids, usuario, datos }) => servicio.confirmar(ids.id, usuario, datos)),
  postAutorizar: responder(({ ids, usuario, datos }) => servicio.autorizar(ids.id, usuario, datos)),
  postRevisarLote: responder(({ ids, usuario, datos }) => servicio.revisarLote(ids.id, ids.loteId, usuario, datos)),
  postCambio: responder(({ ids, usuario, datos }) => servicio.proponerCambio(ids.id, usuario, datos)),
  postDecidirCambio: responder(({ ids, usuario, datos }) => servicio.decidirCambio(ids.id, ids.cambioId, usuario, datos)),
  postCerrarRevision: responder(({ ids, usuario, datos }) => servicio.cerrarRevision(ids.id, usuario, datos)),
  postCrearIF: responder(({ ids, usuario, datos }) => servicio.crearIF(ids.id, usuario, datos)),
  postDevolverRevision: responder(({ ids, usuario, datos }) => servicio.devolverRevision(ids.id, usuario, datos)),
  postEnRiel: responder(({ ids, usuario, datos }) => servicio.enRiel(ids.id, usuario, datos)),
  postIncidencia: responder(({ ids, usuario, datos }) => servicio.incidencia(ids.id, usuario, datos)),
  postResolverIncidencia: responder(({ ids, usuario, datos }) => servicio.resolverIncidencia(ids.id, usuario, datos)),
  postCancelar: responder(({ ids, usuario, datos }) => servicio.cancelar(ids.id, usuario, datos)),
  postReintentar: responder(({ ids, usuario }) => servicio.reintentar(ids.id, usuario))
};
