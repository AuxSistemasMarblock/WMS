/**
 * Límites de inicio de sesión y captcha, sin servicios reales: se simulan
 * Supabase y siteverify de Cloudflare; rutas y middleware son los reales.
 *
 * Uso: node scripts/test-login-limites.js
 */
const assert = require('assert');
const express = require('express');
const bcrypt = require('bcryptjs');

Object.assign(process.env, { JWT_SECRET: 'solo-prueba', TURNSTILE_SECRET: 'solo-prueba' });

const hash = bcrypt.hashSync('buena', 4);
const bitacora = [];
const consulta = (tabla) => {
  let email = '';
  const q = {
    select: () => q,
    update: () => q,
    eq: (campo, v) => { if (campo === 'email') email = v; return q; },
    insert: async (fila) => { if (tabla === 'audit_logs') bitacora.push(fila); return { error: null }; },
    then: (ok) => ok({ data: null, error: null }),
    single: async () => (tabla === 'usuarios'
      ? { data: { id: 1, email, nombre_completo: 'Prueba', password_hash: hash, activo: true, ubicacion_id: 1, roles: { clave: 'aux_almacen' } } }
      : { data: { id: 1, nombre: 'GDL' } })
  };
  return q;
};
require.cache[require.resolve('../config/supabase')] = { exports: { from: consulta } };

// Cloudflare: cada token sirve una sola vez
const usados = new Set();
const fetchReal = global.fetch;
global.fetch = async (url, op) => {
  if (!String(url).includes('siteverify')) return fetchReal(url, op);
  const token = op.body.get('response');
  const repetido = usados.has(token);
  usados.add(token);
  return { ok: true, json: async () => (repetido ? { success: false, 'error-codes': ['timeout-or-duplicate'] } : { success: true }) };
};

const app = express();
app.set('trust proxy', true);
app.use(express.json());
app.use('/auth', require('../routes/auth'));

let n = 0;
const servidor = app.listen(0, '127.0.0.1', async () => {
  const post = async (ruta, ip, body) => (await fetchReal(`http://127.0.0.1:${servidor.address().port}/auth${ruta}`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip }, body: JSON.stringify(body)
  })).status;
  const entrar = (ip, email, password, turnstileToken = `t${++n}`) => post('/login', ip, { email, password, turnstileToken });
  const veces = async (k, f) => { const r = []; for (let i = 0; i < k; i++) r.push(await f(i)); return r; };
  const motivos = (m) => bitacora.filter(b => b.cambios?.motivo === m);
  try {
    assert((await veces(60, i => entrar('1.1.1.1', `u${i % 3}@x.mx`, 'buena'))).every(s => s === 200));
    console.log('✓ Los accesos correctos no consumen intentos (60 desde la misma red)');

    assert((await veces(10, () => entrar('2.2.2.2', 'ana@x.mx', 'mala'))).every(s => s === 401));
    assert.deepStrictEqual(await veces(3, () => entrar('2.2.2.2', ' ANA@x.mx', 'buena')), [429, 429, 429]);
    assert.strictEqual(await entrar('2.2.2.2', 'luis@x.mx', 'buena'), 200);
    assert.strictEqual(await entrar('3.3.3.3', 'ana@x.mx', 'buena'), 200);
    assert.deepStrictEqual(motivos('limite_de_intentos').map(b => [b.cambios.alcance, b.email_intento]), [['cuenta', 'ana@x.mx']]);
    console.log('✓ 10 fallos bloquean solo esa cuenta en esa red, y se registra una vez');

    assert((await veces(50, i => entrar('4.4.4.4', `z${i}@x.mx`, 'mala'))).every(s => s === 401));
    assert.strictEqual(await entrar('4.4.4.4', 'otro@x.mx', 'buena'), 429);
    console.log('✓ 50 fallos repartidos entre cuentas bloquean la red');

    await entrar('5.5.5.5', 'eva@x.mx', 'mala', 'repetido');
    assert((await veces(12, () => entrar('5.5.5.5', 'eva@x.mx', 'buena', 'repetido'))).every(s => s === 403));
    assert.strictEqual(await entrar('5.5.5.5', 'eva@x.mx', 'buena'), 200);
    assert.strictEqual(motivos('captcha_rechazado').length, 12);
    assert.deepStrictEqual(motivos('captcha_rechazado')[0].cambios.errores, ['timeout-or-duplicate']);
    console.log('✓ Un captcha rechazado queda en la bitácora y no bloquea la cuenta');

    assert.strictEqual((await veces(11, () => post('/login/2fa', '6.6.6.6', { tempToken: 'x', codigo: '000000' }))).at(-1), 429);
    assert.strictEqual(await entrar('6.6.6.6', 'ana@x.mx', 'buena'), 200);
    console.log('✓ Los códigos 2FA conservan 10 intentos por red');

    assert([400, 500].includes(await entrar('7.7.7.7', { raro: 1 }, 'x')));
    console.log('✓ Un email que no es texto no rompe el límite');
    console.log('\n✓ Límites de inicio de sesión correctos');
  } catch (e) {
    console.error(e);
    process.exitCode = 1;
  } finally {
    servidor.close();
  }
});
