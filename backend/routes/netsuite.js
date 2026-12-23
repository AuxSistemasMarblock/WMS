const express = require('express');
const router = express.Router();
const netsuiteController = require('../controllers/netsuiteController');
const { verifyToken, devOnly } = require('../middleware/auth');

// Diagnóstico de conexión (solo dev)
router.get('/diagnostic', devOnly, netsuiteController.diagnosticTest);

// Obtener IFs disponibles (protegido)
router.get('/ifs', verifyToken, netsuiteController.getIFs);

// WMS 2.0 · U3: líneas esperadas de un grupo de IFs (matching Multi-IF)
router.post('/ifs/lineas', verifyToken, netsuiteController.getIFsLineas);

// Nombre completo de cada SKU, para mostrarlo en el escáner (protegido)
router.get('/articulos', verifyToken, netsuiteController.getArticulos);

// Enviar datos y firmas (protegido)
router.post('/submit', verifyToken, netsuiteController.submitData);

// Validar confronta antes de firmas (protegido)
router.post('/confronta-validar', verifyToken, netsuiteController.validarConfronta);

// Autorizar discrepancias con PIN del jefe (protegido)
router.post('/confronta-autorizar-pin', verifyToken, netsuiteController.autorizarConfrontaPin);

module.exports = router;
