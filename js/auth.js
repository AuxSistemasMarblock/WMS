/**
 * Sistema de Autenticación
 * Maneja login, logout y gestión de sesión con JWT
 */

/**
 * Resuelve la URL del backend:
 * usa la config si es una URL remota válida; si no, deriva del host de la página.
 */
function resolveBackendURL() {
  const cfg = window.APP_CONFIG?.BACKEND_URL;
  if (cfg) return cfg;
  return `http://${window.location.hostname}:3005`;
}

const BACKEND_URL = resolveBackendURL();
if (!BACKEND_URL) {
  console.error('APP_CONFIG.BACKEND_URL no definido. Verifica js/config.js.');
}
let currentUser = null;
let authToken = null;

/**
 * Realizar login
 */
async function handleLogin(event) {
  event?.preventDefault();

  const email = document.getElementById('loginEmail').value.trim();
  const password = document.getElementById('loginPassword').value.trim();

  if (!email || !password) {
    showToast('Email y contraseña son requeridos', 'error');
    return;
  }

  try {
    showToast('Autenticando...', 'info');

    // WMS 2.0 · S1: token de Cloudflare Turnstile (si hay sitekey configurado)
    const sitekey = window.APP_CONFIG?.TURNSTILE_SITEKEY;
    const turnstileToken = document.querySelector('#turnstileContainer [name="cf-turnstile-response"]')?.value || '';
    if (sitekey && !turnstileToken) {
      showToast('Completa la verificación de seguridad e intenta de nuevo', 'error');
      return;
    }

    const response = await fetch(`${BACKEND_URL}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, turnstileToken })
    }).finally(renovarTurnstile);

    if (!response.ok) {
      const error = await response.json();
      throw new Error(error.error || 'Login failed');
    }

    const data = await response.json();

    // WMS 2.0 · S2: el admin pasa por 2FA (o enrolamiento forzado) antes de
    // recibir la sesión definitiva.
    if (data.requiere2FA) {
      mostrarModal2FA(data.tempToken);
      return;
    }
    if (data.requiereEnrolamiento2FA) {
      mostrarModalEnrolamiento(data.tempToken);
      return;
    }

    await completarLogin(data);

  } catch (error) {
    console.error('Login error:', error);
    showToast(error.message || 'Error en login', 'error');
  }
}

/**
 * Completa el login con la sesión emitida por el backend (login directo,
 * 2FA verificado o enrolamiento confirmado — WMS 2.0 · S2).
 */
async function completarLogin(data) {
  authToken = data.token;
  currentUser = data.user;

  sessionStorage.setItem('authToken', authToken);
  sessionStorage.setItem('currentUser', JSON.stringify(currentUser));

  // Re-renderizar nav de módulos según rol
  if (typeof window.renderAppNav === 'function') window.renderAppNav();

  showToast(`¡Bienvenido ${currentUser.nombre}!`, 'success');
  // Redirigir por rol (clave exacta — WMS 2.0 · R1/R3)
  const rol = (currentUser.rol || '').toLowerCase().trim();
  if (rol === 'admin' || rol === 'gerente') {
    window.location.href = 'dashboard.html';
    return;
  }
  if (rol === 'lider' || rol === 'jefe_almacen') {
    window.location.href = 'casos.html';
    return;
  }
  if (rol === 'supply_chain') {
    window.location.href = 'transferencias.html';
    return;
  }

  showMainView();
  await loadIFs();
}

/**
 * Realizar logout
 */
function handleLogout() {
  authToken = null;
  currentUser = null;
  sessionStorage.removeItem('authToken');
  sessionStorage.removeItem('currentUser');

  // Limpiar UI
  records = [];

  // Resetear el preview "Última placa leída" del card del escáner
  if (typeof updateLastScanPreview === 'function') {
    updateLastScanPreview({});
  }

  document.getElementById('tableBody').innerHTML = '<tr id="emptyRow"><td colspan="6"><div class="empty-state"><svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="12" y1="18" x2="12" y2="12"/><line x1="9" y1="15" x2="15" y2="15"/></svg>Sin registros. Escanea un QR de placa para comenzar.</div></td></tr>';

  const btnPin = document.getElementById('btnConfigurarPin');
  if (btnPin) btnPin.style.display = 'none';

  showToast('Sesión cerrada', 'info');
  showLoginView();
}

/**
 * Restaurar sesión si existe token
 */
function restoreSession() {
  const token = sessionStorage.getItem('authToken');
  const userStr = sessionStorage.getItem('currentUser');

  if (token && userStr) {
    try {
      authToken = token;
      currentUser = JSON.parse(userStr);

      const rawRol = (currentUser.rol || '').toLowerCase().trim();
      // WMS 2.0 · R1: sin acceso al escáner — gerente va a Confronta y
      // lider a Casos.
      if (rawRol === 'gerente' || rawRol === 'lider') {
        window.location.href = rawRol === 'gerente' ? 'dashboard.html' : 'casos.html';
        return;
      }
      if (rawRol === 'supply_chain') {
        window.location.href = 'transferencias.html';
        return;
      }

      if (typeof window.renderAppNav === 'function') window.renderAppNav();
      showMainView();
      loadIFs(); // Cargar IFs al restaurar sesión
    } catch (error) {
      console.error('Error restoring session:', error);
      handleLogout();
    }
  }
}

/**
 * Mostrar vista de login
 */
function showLoginView() {
  document.getElementById('loginContainer').style.display = 'flex';
  document.getElementById('mainApp').style.display = 'none';
}

/**
 * Mostrar vista principal
 */
function showMainView() {
  const rawRol = (currentUser?.rol || '').toLowerCase().trim();
  // Roles sin acceso al escáner (WMS 2.0 · R1): gerente solo ve Confronta y
  // el lider aterriza en Casos.
  if (rawRol === 'gerente') {
    window.location.href = 'dashboard.html';
    return;
  }
  if (rawRol === 'lider') {
    window.location.href = 'casos.html';
    return;
  }

  document.getElementById('loginContainer').style.display = 'none';
  document.getElementById('mainApp').style.display = 'flex';
  document.getElementById('currentUserName').textContent = currentUser.nombre;
  document.getElementById('currentUserLocation').textContent = currentUser.ubicacion.nombre;
  document.getElementById('currentUserRole').textContent = getRoleLabel(currentUser.rol);

  // El PIN de autorización lo configuran jefe y admin desde el escáner
  // (el lider lo hace desde Dashboard/Casos — módulo js/pin.js).
  const esJefeOAdmin = rawRol === 'jefe_almacen' || rawRol === 'admin';
  const btnPin = document.getElementById('btnConfigurarPin');
  if (btnPin) {
    btnPin.style.display = esJefeOAdmin ? 'inline-flex' : 'none';
  }

  // WMS 2.0 · R3: selector de ubicación del escáner (solo admin/lider)
  if (typeof initUbicacionEscaneo === 'function') initUbicacionEscaneo();

  // La pistola se auto-arranca desde scanner.js (DOMContentLoaded)
}

/**
 * Traducir cargo/rol a etiqueta
 */
function getRoleLabel(cargo) {
  const roles = {
    'aux_almacen': 'Aux. Almacén',
    'jefe_almacen': 'Jefe de Almacén',
    'lider': 'Líder de Almacén',
    'gerente': 'Gerente',
    'supply_chain': 'Supply Chain',
    'cliente': 'Cliente',
    'admin': 'Administrador'
  };
  return roles[cargo] || cargo;
}

/**
 * Hacer request con autenticación
 */
async function authenticatedFetch(endpoint, options = {}) {
  if (!authToken) {
    throw new Error('Not authenticated');
  }

  const headers = {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${authToken}`,
    ...options.headers
  };

  const response = await fetch(`${BACKEND_URL}${endpoint}`, {
    ...options,
    headers
  });

  if (response.status === 401 && !options.skipAutoLogout) {
    // Token expirado
    handleLogout();
    throw new Error('Sesión expirada. Por favor inicia sesión nuevamente.');
  }

  return response;
}

// Inicializar sesión al cargar página
/**
 * WMS 2.0 · S1: renderiza el widget de Cloudflare Turnstile en el login si hay
 * sitekey configurado (js/config.js generado en build). El widget auto-render
 * de la API de Cloudflare llena el campo oculto cf-turnstile-response.
 */
function initTurnstile() {
  const sitekey = window.APP_CONFIG?.TURNSTILE_SITEKEY;
  const cont = document.getElementById('turnstileContainer');
  if (!sitekey || !cont) return;

  cont.classList.add('cf-turnstile');
  cont.dataset.sitekey = sitekey;
  cont.dataset.size = 'flexible';
  cont.style.display = 'block';

  const script = document.createElement('script');
  script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js';
  script.async = true;
  document.head.appendChild(script);
}

/**
 * El token de Turnstile sirve una sola vez. Sin renovarlo, tras un intento
 * fallido los siguientes se rechazan aunque la contraseña sea correcta.
 */
function renovarTurnstile() {
  try {
    window.turnstile?.reset();
  } catch (e) {
    console.warn('No se pudo renovar Turnstile:', e.message);
  }
}

document.addEventListener('DOMContentLoaded', restoreSession);
document.addEventListener('DOMContentLoaded', initTurnstile);
