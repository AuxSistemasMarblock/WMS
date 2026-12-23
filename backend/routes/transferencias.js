/**
 * Rutas de Transferencias (TOs). Montadas en /api/transferencias en server.js.
 * El rol se valida aquí; la ubicación y el estado, en transferenciasService.
 */

const express = require('express');
const router = express.Router();
const c = require('../controllers/transferenciasController');
const { verifyToken, requireRole } = require('../middleware/auth');

const SUPPLY = requireRole('supply_chain', 'admin');
const JEFE = requireRole('jefe_almacen', 'admin');
const ALMACEN = requireRole('aux_almacen', 'jefe_almacen', 'admin');
const DECIDE = requireRole('jefe_almacen', 'supply_chain', 'admin');
const TODOS = requireRole('aux_almacen', 'jefe_almacen', 'supply_chain', 'admin');

router.use(verifyToken);

// Literales antes que ':id'
router.get('/catalogos', TODOS, c.getCatalogos);
router.get('/existencias', SUPPLY, c.getExistencias);

router.get('/', TODOS, c.getLista);
router.post('/', SUPPLY, c.postCrear);
router.get('/:id', TODOS, c.getDetalle);
router.get('/:id/disponibles', TODOS, c.getDisponibles);

router.post('/:id/confirmar', JEFE, c.postConfirmar);
router.post('/:id/autorizar', SUPPLY, c.postAutorizar);
router.post('/:id/lotes/:loteId/revisar', ALMACEN, c.postRevisarLote);
router.post('/:id/cambios', ALMACEN, c.postCambio);
router.post('/:id/cambios/:cambioId/decidir', DECIDE, c.postDecidirCambio);
router.post('/:id/cerrar-revision', ALMACEN, c.postCerrarRevision);
router.post('/:id/crear-if', JEFE, c.postCrearIF);
router.post('/:id/devolver-revision', JEFE, c.postDevolverRevision);
router.post('/:id/en-riel', ALMACEN, c.postEnRiel);
router.post('/:id/incidencia', TODOS, c.postIncidencia);
router.post('/:id/incidencia/resolver', JEFE, c.postResolverIncidencia);
router.post('/:id/cancelar', SUPPLY, c.postCancelar);
router.post('/:id/reintentar', TODOS, c.postReintentar);

module.exports = router;
