const express = require('express');
const router = express.Router();
const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
const authController = require('../controllers/authController');
const { verifyToken, requireAdmin, devOnly } = require('../middleware/auth');
const { requireTurnstile } = require('../middleware/turnstile');
const auditService = require('../services/auditService');

// WMS 2.0 · S1: rate limiting en login. Solo cuentan los intentos fallidos.
// Un almacén completo sale a internet con la misma IP: por eso el límite
// estricto es por cuenta (dentro de cada IP) y el de la red es más amplio.
const limitarFallos = (alcance, limit, opciones = {}) => rateLimit({
  windowMs: 15 * 60 * 1000,
  limit,
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) => {
    // Un solo registro por bloqueo, para que insistir no llene la bitácora
    if (req.rateLimit.used === req.rateLimit.limit + 1) {
      auditService.registrarDesdeReq(req, {
        emailIntento: auditService.emailDe(req),
        tipoEvento: auditService.TIPOS.LOGIN_FALLIDO,
        accion: 'login',
        detalle: { motivo: 'limite_de_intentos', alcance }
      });
    }
    res.status(429).json({ error: 'Demasiados intentos de inicio de sesión. Intenta de nuevo en 15 minutos.' });
  },
  ...opciones
});

const limitePorRed = limitarFallos('red', 50);
const limitePorCuenta = limitarFallos('cuenta', 10, {
  keyGenerator: (req) => `${ipKeyGenerator(req.ip)}|${auditService.emailDe(req)}`
});
// Los códigos 2FA son cortos: conservan el límite estricto por IP
const limite2FA = limitarFallos('2fa', 10);

/**
 * POST /auth/login
 * Autentica usuario con email y contraseña.
 * WMS 2.0 · S1: pasa por rate limit y verificación de Turnstile (captcha).
 * El límite por cuenta va después del captcha: un captcha rechazado no prueba
 * ninguna contraseña y no debe bloquear la cuenta.
 * WMS 2.0 · S2: para admin responde con tempToken y exige 2FA (o su
 * enrolamiento forzado) antes de emitir la sesión.
 */
router.post('/login', limitePorRed, requireTurnstile, limitePorCuenta, authController.login);

/**
 * POST /auth/login/2fa — segundo paso del login de admin (código TOTP o
 * código de respaldo). Rate limited para impedir fuerza bruta de códigos.
 */
router.post('/login/2fa', limite2FA, authController.login2FA);

/**
 * POST /auth/2fa/setup — inicia el enrolamiento forzado del admin (QR + códigos
 * de respaldo). Requiere tempToken de paso '2fa_enrolamiento'.
 */
router.post('/2fa/setup', limite2FA, authController.setup2FA);

/**
 * POST /auth/2fa/verify-setup — confirma el primer código y activa el 2FA.
 */
router.post('/2fa/verify-setup', limite2FA, authController.verifySetup2FA);

/**
 * POST /auth/register
 * Crea nuevo usuario (genera hash bcrypt automáticamente).
 * Requiere sesión de administrador.
 */
router.post('/register', verifyToken, requireAdmin, authController.register);

/**
 * GET /auth/user
 * Obtiene datos del usuario autenticado (requiere JWT)
 */
router.get('/user', verifyToken, authController.getUser);

/**
 * POST /auth/set-pin
 * Configura o actualiza PIN de autorización para jefes/admins
 */
router.post('/set-pin', verifyToken, authController.setPin);

/**
 * POST /auth/logout
 * Cierra sesión (stateless, se maneja en frontend)
 */
router.post('/logout', authController.logout);

/**
 * POST /auth/generate-hash
 * Genera hash bcrypt para una contraseña (SOLO PARA DESARROLLO)
 */
router.post('/generate-hash', devOnly, authController.generateHash);

module.exports = router;
