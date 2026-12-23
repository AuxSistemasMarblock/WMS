/**
 * WMS · Transferencias entre almacenes (vanilla JS)
 *
 * Una sola página para los tres roles: lista (#), solicitud nueva (#nueva) y
 * detalle (#<id>), que muestra solo lo que el rol puede hacer en ese estado.
 * El servidor valida todo de nuevo (backend/services/transferenciasService.js).
 *
 * La revisión física usa js/scanner.js, que entrega cada QR a addRecord().
 */

// =================== BASE ===================
function resolveBackendURL() {
  const cfg = window.APP_CONFIG?.BACKEND_URL;
  if (cfg && !cfg.includes('localhost')) return cfg;
  return `http://${window.location.hostname}:3001`;
}
const BACKEND_URL = resolveBackendURL();

const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// Hasta 5 decimales, la precisión de NetSuite: los m² se muestran completos, sin redondear
const m2 = n => `${Number(n).toLocaleString('es-MX', { maximumFractionDigits: 5 })} m²`;
const redondear = n => Math.round(Number(n) * 1e5) / 1e5;
const suma = ns => redondear(ns.reduce((s, n) => s + (Number(n) || 0), 0));
const fecha = v => new Date(v).toLocaleString('es-MX', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
const normalizarLote = v => String(v ?? '').trim().replace(/\s+/g, ' ').toUpperCase();

function showToast(msg, type = 'info') {
  const t = $('toast');
  t.textContent = msg;
  t.className = `toast ${type}`;
  t.style.display = 'block';
  requestAnimationFrame(() => t.classList.add('show'));
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => { t.classList.remove('show'); t.style.display = 'none'; }, 5000);
}

function handleLogout() {
  sessionStorage.removeItem('authToken');
  sessionStorage.removeItem('currentUser');
  window.location.href = 'index.html';
}

async function api(ruta, cuerpo) {
  const res = await fetch(`${BACKEND_URL}/api/transferencias${ruta}`, {
    method: cuerpo === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${sessionStorage.getItem('authToken')}`, 'Content-Type': 'application/json' },
    body: cuerpo === undefined ? undefined : JSON.stringify(cuerpo)
  }).catch(() => { throw new Error('Sin conexión con el servidor'); });
  if (res.status === 401) { handleLogout(); throw new Error('Sesión expirada'); }
  const datos = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(datos.error || `Error ${res.status}`), { code: datos.code });
  return datos;
}

// =================== TEXTOS ===================
const ROLES = {
  aux_almacen: 'Aux. Almacén', jefe_almacen: 'Jefe de Almacén', supply_chain: 'Supply Chain', admin: 'Administrador'
};
const ESTADOS = {
  solicitada: ['Por apartar', 'pendiente'],
  por_autorizar: ['Carrito por autorizar', 'pendiente'],
  en_revision: ['En revisión física', 'curso'],
  por_aprobar: ['Por crear IF', 'pendiente'],
  preparada: ['Lista para riel', 'curso'],
  en_riel: ['En riel', 'curso'],
  enviada: ['Enviada', 'aprobado'],
  cancelada: ['Cancelada', 'neutro']
};
const PASOS = [
  ['Solicitud', ['solicitada']],
  ['Autorización', ['por_autorizar']],
  ['Revisión', ['en_revision', 'por_aprobar']],
  ['IF lista', ['preparada']],
  ['En riel', ['en_riel']],
  ['Enviada', ['enviada']]
];
const EVENTOS = {
  solicitud_creada: 'Solicitud creada', material_apartado: 'Material apartado',
  carrito_autorizado: 'Carrito autorizado', carrito_devuelto: 'Carrito devuelto al Jefe',
  lote_revisado: 'Lote revisado', cambio_propuesto: 'Cambio propuesto',
  cambio_aprobado: 'Cambio aprobado', cambio_rechazado: 'Cambio rechazado',
  if_creada: 'IF creada', en_riel: 'Material en riel', enviada: 'Transferencia enviada', incidencia: 'Problema confirmado, IF eliminada',
  revision_cerrada: 'Revisión terminada', revision_devuelta: 'Devuelta a revisión',
  incidencia_reportada: 'Problema reportado', incidencia_descartada: 'Problema descartado',
  cancelada: 'Transferencia cancelada', operacion_fallida: 'Falló la operación en NetSuite'
};
// Crean o eliminan documentos en NetSuite: el Auxiliar no las reintenta
const SOLO_JEFE = ['material_apartado', 'if_creada', 'incidencia', 'cancelada'];
const PENDIENTE = {
  solicitada: 'Apartar lotes', por_autorizar: 'Autorizar carrito', en_revision: 'Revisar placas',
  por_aprobar: 'Crear IF', preparada: 'Llevar al riel', en_riel: 'Escanear la salida'
};
const CAMBIOS = { sustituir: 'Cambiar lote', agregar: 'Agregar lote', quitar: 'Quitar lote', ajustar: 'Reducir m²' };

/** "SKU · NOMBRE COMPLETO". Algunos nombres de NetSuite ya empiezan con el SKU: no se repite. */
const articulo = ({ sku, descripcion }) => {
  const nombre = String(descripcion || '').trim();
  const limpio = nombre.toUpperCase().startsWith(`${sku.toUpperCase()} `) ? nombre.slice(sku.length).trim() : nombre;
  return limpio ? `${sku} · ${limpio}` : sku;
};

/** Nombre completo arriba y SKU abajo, como en las demás tablas. */
const articuloHTML = l => `<div class="tr-nombre">${esc(nombreDe(l))}</div>${nombreDe(l) === l.sku ? '' : `<div class="tr-clave">${esc(l.sku)}</div>`}`;

const LUPA = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>';

function hace(v) {
  const min = Math.floor((Date.now() - new Date(v)) / 60000);
  if (min < 1) return 'hace un momento';
  if (min < 60) return `hace ${min} min`;
  return min < 48 * 60 ? `hace ${Math.floor(min / 60)} h` : `hace ${Math.floor(min / 1440)} días`;
}

const badge = estado => {
  const [texto, clase] = ESTADOS[estado] || [estado, 'neutro'];
  return `<span class="caso-badge ${clase}">${esc(texto)}</span>`;
};

// =================== ESTADO ===================
const state = {
  rol: '',
  catalogos: null,
  tab: 'pendientes',
  t: null,            // transferencia abierta
  disponibles: null,  // lotes para armar el carrito
  carrito: new Map(), // loteId -> m² (texto del campo)
  filtro: { texto: '', linea: '' }, // búsqueda de lotes del Jefe
  nueva: null,
  lista: { filas: [], texto: '', elegida: null },
  rev: null           // paso abierto de la revisión física (ver REVISIÓN FÍSICA)
};
const es = (...roles) => roles.includes(state.rol) || state.rol === 'admin';
const esSupply = () => es('supply_chain');
const esJefe = () => es('jefe_almacen');
/** Problema reportado con la IF ya creada: lo decide el Jefe. */
const conProblema = t => ['preparada', 'en_riel'].includes(t.estado) && t.requiere_aprobacion;
const esAlmacen = () => es('aux_almacen', 'jefe_almacen');

// Cada navegación invalida las respuestas de la anterior
let turno = 0;

const lotesDe = (t, ...estados) => t.lineas.flatMap(l => l.lotes.map(x => ({ ...x, linea: l })))
  .filter(x => estados.includes(x.estado));
const pendientesDe = t => t.cambios.filter(c => c.estado === 'pendiente');

// =================== DIÁLOGO ===================
let resolverDialogo = null;
let camposDialogo = [];
let focoPrevio = null;

/** Pide datos y devuelve { nombre: valor }, o null si se cierra. */
function pedir({ titulo, texto = '', campos = [], boton, peligro = false }) {
  camposDialogo = campos;
  focoPrevio = document.activeElement;
  $('dialogoTitulo').textContent = titulo;
  $('dialogoCuerpo').innerHTML = (texto ? `<p class="confirm-text">${esc(texto)}</p>` : '') + campos.map(campoHTML).join('');
  $('dialogoError').textContent = '';
  $('dialogoAceptar').textContent = boton;
  $('dialogoAceptar').className = `btn ${peligro ? 'btn-danger' : 'btn-primary'}`;
  $('dialogo').classList.add('active');
  ($('dialogoCuerpo').querySelector('input, select, textarea') || $('dialogoAceptar')).focus();
  return new Promise(r => { resolverDialogo = r; });
}

function campoHTML(c) {
  const id = `d_${c.nombre}`;
  const req = c.opcional ? '' : ' <span class="req">*</span>';
  const ayuda = c.ayuda ? `<div class="form-hint">${esc(c.ayuda)}</div>` : '';
  if (c.tipo === 'casillas') {
    return `<fieldset class="form-field" style="border:0"><legend class="form-hint">${esc(c.etiqueta)}${req}</legend>
      <ul class="tr-lotes">${c.opciones.map(o => `<li class="tr-lote"><label><input type="checkbox" name="${id}" value="${esc(o.valor)}" /> ${esc(o.texto)}</label></li>`).join('')}</ul></fieldset>`;
  }
  let control;
  if (c.tipo === 'opciones') {
    control = `<select id="${id}">${c.opciones.map(o => `<option value="${esc(o.valor)}">${esc(o.texto)}</option>`).join('')}</select>`;
  } else if (c.tipo === 'texto') {
    control = `<textarea id="${id}" rows="3"></textarea>`;
  } else {
    control = `<input id="${id}" type="number" inputmode="${c.tipo === 'entero' ? 'numeric' : 'decimal'}" min="0" step="${c.tipo === 'entero' ? 1 : 'any'}" value="${esc(c.valor ?? '')}" />`;
  }
  return `<div class="form-field"><label for="${id}">${esc(c.etiqueta)}${req}</label>${control}${ayuda}</div>`;
}

function cerrarDialogo(valor = null) {
  if (!resolverDialogo) return;
  const r = resolverDialogo;
  resolverDialogo = null;
  $('dialogo').classList.remove('active');
  focoPrevio?.focus?.();
  r(valor);
}

function enviarDialogo(e) {
  e.preventDefault();
  const valores = {};
  for (const c of camposDialogo) {
    const id = `d_${c.nombre}`;
    let v;
    if (c.tipo === 'casillas') {
      v = [...document.querySelectorAll(`input[name="${id}"]:checked`)].map(x => x.value);
      if (!v.length) return errorDialogo(`Elige al menos una opción en "${c.etiqueta}"`);
    } else {
      v = $(id).value.trim();
      if (!v && !c.opcional) return errorDialogo(`Falta: ${c.etiqueta}`, id);
      if (['numero', 'entero'].includes(c.tipo)) {
        v = Number(v);
        if (!(v > 0) || (c.tipo === 'entero' && !Number.isInteger(v))) return errorDialogo(`${c.etiqueta}: escribe un número válido`, id);
      }
    }
    valores[c.nombre] = v;
  }
  cerrarDialogo(valores);
}
function errorDialogo(msg, id) {
  $('dialogoError').textContent = msg;
  if (id) $(id).focus();
}

const MOTIVO = { nombre: 'motivo', etiqueta: 'Motivo', tipo: 'texto' };
const comentario = (opcional = false) => ({ nombre: 'comentario', etiqueta: 'Comentario', tipo: 'texto', opcional });

// =================== LLAMADAS QUE ESCRIBEN ===================
/** Bloquea la pantalla mientras corre; `netsuite` avisa que puede tardar. */
async function ocupado(texto, f, netsuite = false) {
  $('ocupadoTexto').textContent = texto;
  $('ocupadoNota').textContent = netsuite ? 'NetSuite puede tardar hasta un minuto. No cierres esta pantalla.' : '';
  $('ocupado').classList.add('active');
  try { return await f(); } finally { $('ocupado').classList.remove('active'); }
}

/** Ejecuta una acción sobre la transferencia abierta y la recarga siempre. */
async function actuar(ruta, cuerpo, { texto = 'Guardando…', netsuite = false, exito } = {}) {
  const { id, version } = state.t;
  let bien = false;
  await ocupado(texto, async () => {
    try {
      await api(`/${id}${ruta}`, { version, ...cuerpo });
      bien = true;
      window.renderAppNav?.(); // contador de pendientes
      if (exito) showToast(exito, 'success');
    } catch (e) {
      showToast(e.message, 'error');
    }
    // Desde el panel de la lista se sigue en la lista
    await (location.hash.slice(1) ? abrirDetalle(id, { conservarCarrito: !bien }) : abrirLista({ silencioso: true }));
  }, netsuite);
  return bien;
}

// =================== LISTA ===================
const TABS = [['pendientes', 'Te toca'], ['abiertas', 'Abiertas'], ['enviada', 'Enviadas'], ['cancelada', 'Canceladas']];

async function abrirLista({ silencioso = false } = {}) {
  const mio = ++turno;
  if (!silencioso) $('vista').innerHTML = '<div class="loading-inline">Cargando transferencias…</div>';
  const cerradas = ['enviada', 'cancelada'].includes(state.tab);
  try {
    const [abiertas, otras] = await Promise.all([api('/'), cerradas ? api(`/?estado=${state.tab}`) : null]);
    if (mio !== turno) return;
    window.pintarPendientes?.(abiertas.pendientes);
    pintarLista(abiertas, otras);
  } catch (e) {
    if (mio !== turno || silencioso) return;
    $('vista').innerHTML = errorCarga(e.message);
  }
}

const errorCarga = msg => `<div class="tr-aviso error" role="alert">${esc(msg)}<br>
  <button class="btn btn-ghost" data-accion="recargar">Volver a intentar</button></div>`;

function pintarLista(abiertas, otras) {
  const { transferencias, pendientes, activa } = abiertas;
  const { lista } = state;
  const tabs = TABS.filter(([id]) => id !== 'pendientes' || state.rol !== 'admin');
  const cuenta = { pendientes, abiertas: transferencias.length };
  // Lo detenido va primero
  lista.filas = (otras ? otras.transferencias
    : state.tab === 'pendientes' ? transferencias.filter(t => t.pendiente_de.includes(state.rol)) : transferencias)
    .sort((a, b) => b.sin_avance - a.sin_avance);
  const escribiendo = document.activeElement?.id === 'buscarTransferencia';

  vistaAncha('lista');
  $('vista').innerHTML = `
    <section class="search-bar">
      <div class="mode-switch" role="group" aria-label="Transferencias">${tabs.map(([id, nombre]) => `
        <button class="switch-btn${id === state.tab ? ' active' : ''}" aria-pressed="${id === state.tab}" data-accion="tab" data-id="${id}">${nombre}${cuenta[id] !== undefined ? ` <span class="count-badge">${cuenta[id]}</span>` : ''}</button>`).join('')}
      </div>
      <div class="search-input-wrap">${LUPA}<input id="buscarTransferencia" type="text" autocomplete="off" aria-label="Buscar transferencias" placeholder="Buscar por folio, artículo o almacén" value="${esc(lista.texto)}" /></div>
      ${esSupply() && activa ? '<a class="btn btn-primary" href="#nueva">+ Nueva solicitud</a>' : ''}
    </section>
    ${activa ? '' : '<div class="tr-aviso alerta">El módulo está desactivado: no se pueden crear transferencias, pero sí terminar o cancelar las abiertas.</div>'}
    <div class="etiquetas-layout">
      <section class="results-card">
        <div class="card-head"><div class="card-title">${{ pendientes: 'Esperan tu respuesta', abiertas: 'Transferencias abiertas', enviada: 'Enviadas', cancelada: 'Canceladas' }[state.tab]} <span class="count-badge" id="cuentaLista"></span></div></div>
        <div class="table-wrap"><table class="tr-tabla">
          <thead><tr><th>Folio</th><th>Ruta</th><th>Artículo</th><th>${otras ? 'Estado' : 'Qué falta'}</th></tr></thead>
          <tbody id="filasLista"></tbody>
        </table></div>
      </section>
      <aside class="cart-card" id="panelLista" aria-label="Resumen de la transferencia"></aside>
    </div>`;
  if (escribiendo) {
    const b = $('buscarTransferencia');
    b.focus();
    b.setSelectionRange(b.value.length, b.value.length);
  }
  pintarFilas();
}

/** Qué sigue en esa transferencia, dicho como acción. */
function queFalta(t) {
  if (t.operacion) return 'Terminar en NetSuite';
  if (conProblema(t)) return 'Decidir: problema reportado';
  const cambios = pendientesDe(t);
  // A quien le quedan lotes por revisar se le pide eso; la decisión es de otro
  const revisa = t.pendiente_de.includes(state.rol) && !cambios.some(c => puedeDecidir(t, c));
  const cambio = revisa ? null : cambios.find(c => puedeDecidir(t, c)) || cambios[0];
  return cambio ? `Decidir: ${CAMBIOS[cambio.tipo].toLowerCase()}` : PENDIENTE[t.estado];
}

function pintarFilas() {
  const { lista } = state;
  const palabras = sinAcentos(lista.texto).split(/\s+/).filter(Boolean);
  const filas = lista.filas.filter(t => {
    const v = sinAcentos([t.folio, t.to_tranid, t.if_tranid, t.origen_nombre, t.destino_nombre, t.solicitado_por, ...t.lineas.map(articulo)].join(' '));
    return palabras.every(p => v.includes(p));
  });
  state.t = filas.find(t => t.id === lista.elegida) || filas[0] || null;
  $('cuentaLista').textContent = filas.length;
  $('filasLista').innerHTML = filas.length ? filas.map(t => {
    const mio = t.pendiente_de.includes(state.rol);
    const espera = t.pendiente_de.map(r => ROLES[r]).join(' o ');
    const falta = queFalta(t);
    return `<tr class="${t === state.t ? 'elegida' : ''}" data-accion="elegir" data-id="${t.id}">
      <td><button class="tr-folio" data-accion="elegir" data-id="${t.id}" aria-current="${t === state.t}">${esc(t.folio)}</button></td>
      <td class="tr-ruta">${esc(t.origen_nombre)} → ${esc(t.destino_nombre)}</td>
      <td>${articuloHTML(t.lineas[0])}${t.lineas.length > 1 ? `<div class="tr-sub">y ${t.lineas.length - 1} más</div>` : ''}</td>
      <td>${falta ? `<span class="caso-badge ${t.operacion ? 'rechazado' : mio ? 'pendiente' : 'curso'}">${esc(falta)}</span>` : badge(t.estado)}
        ${t.sin_avance ? '<span class="caso-badge rechazado">Sin avance</span>' : ''}
        <div class="tr-sub">${!mio && espera ? `${esc(espera)} · ` : ''}<span title="${fecha(t.ultimo_avance_at)}">${hace(t.ultimo_avance_at)}</span></div></td></tr>`;
  }).join('') : `<tr><td colspan="4"><div class="empty-state">${palabras.length ? 'Sin resultados. Ajusta la búsqueda.'
    : state.tab === 'pendientes' ? 'No tienes transferencias por atender.' : 'No hay transferencias aquí.'}</div></td></tr>`;
  pintarPanel();
}

/** Resumen de la transferencia elegida, con la decisión que le toca a este rol. */
function pintarPanel() {
  const { t } = state;
  if (!t) { $('panelLista').innerHTML = '<div class="cart-empty">Elige una transferencia para ver su resumen.</div>'; return; }
  const decide = !t.operacion && esSupply() ? {
    por_autorizar: ['autorizar', 'Autorizar carrito', 'devolver-carrito', 'Devolver al Jefe']
  }[t.estado] : null;
  const decidible = pendientesDe(t).some(c => puedeDecidir(t, c));
  const sigue = t.pendiente_de.includes(state.rol) && !decide && !decidible && !t.operacion;
  $('panelLista').innerHTML = `
    <div class="card-head"><div class="card-title">${esc(t.folio)}</div>${badge(t.estado)}</div>
    <div class="cart-list tr-panel">
      <div><div class="tr-ruta grande">${esc(t.origen_nombre)} → ${esc(t.destino_nombre)}</div>
        <div class="tr-sub">Pidió: ${esc(t.solicitado_por)}${[t.to_tranid, t.if_tranid].filter(Boolean).map(x => ` · ${esc(x)}`).join('')}</div>
        ${t.notas ? `<div class="tr-sub">Notas: ${esc(t.notas)}</div>` : ''}
        ${t.motivo_cancelacion ? `<div class="tr-sub">Motivo de cancelación: ${esc(t.motivo_cancelacion)}</div>` : ''}</div>
      ${avisosHTML(t)}
      ${pendientesDe(t).map(c => cambioHTML(t, c)).join('')}
      ${pendientesDe(t).length ? '' : t.lineas.map(l => `<div>${articuloHTML(l)}
        <div class="tr-dato"><span class="tr-sub">${l.m2_apartados ? 'Apartado' : 'Meta'}</span><span class="tr-m2">${l.m2_apartados ? `${m2(l.m2_apartados)} de ` : ''}${m2(l.m2_solicitados)}</span></div>
        ${l.m2_apartados ? avanceHTML(l, l.m2_apartados) : `<div class="tr-sub">Variación ${variacionTexto(l)}</div>`}</div>`).join('')}
    </div>
    <div class="cart-footer tr-pie">
      ${decide ? `<button class="btn btn-primary btn-wide" data-accion="${decide[0]}">${decide[1]}</button>
        <button class="btn btn-ghost" data-accion="${decide[2]}">${decide[3]}</button>` : ''}
      <a class="btn ${sigue ? 'btn-primary btn-wide' : 'btn-secondary'}" href="#${t.id}">${sigue ? (conProblema(t) ? 'Ver problema' : PENDIENTE[t.estado]) : 'Ver todo'}</a>
    </div>`;
}

function elegir(id) {
  // En pantallas angostas no hay panel: se abre completa
  if (!$('panelLista').offsetParent) { location.hash = `#${id}`; return; }
  state.lista.elegida = Number(id);
  conFoco(pintarFilas);
}

/** Redibuja sin perder el botón que tenía el foco. */
function conFoco(f) {
  const { accion, id } = document.activeElement?.dataset || {};
  f();
  if (accion) [...document.querySelectorAll(`button[data-accion="${accion}"]`)].find(b => b.dataset.id === id)?.focus({ preventScroll: true });
}

/** Las vistas con tabla y panel usan todo el ancho; css/transferencias.css ajusta cada una. */
function vistaAncha(nombre = '') {
  const main = document.querySelector('.tr-main');
  main.dataset.vista = nombre;
  main.classList.toggle('tr-ancho', ['lista', 'nueva', 'armar'].includes(nombre));
}

// =================== SOLICITUD NUEVA ===================
async function abrirNueva() {
  const mio = ++turno;
  if (!esSupply()) { location.hash = ''; return; }
  $('vista').innerHTML = '<div class="loading-inline">Cargando almacenes…</div>';
  try {
    state.catalogos ||= await api('/catalogos');
  } catch (e) {
    if (mio === turno) $('vista').innerHTML = errorCarga(e.message);
    return;
  }
  if (mio !== turno) return;
  state.nueva = { solicitado_por: '', origen_id: '', destino_id: '', notas: '', lineas: [], existencias: [], activa: 0, texto: '', soloSugeridos: false };
  pintarNueva();
}

/** Artículo por artículo a la izquierda; a la derecha, una tarjeta por artículo y nunca lote por lote. */
function pintarNueva() {
  const n = state.nueva;
  const opciones = sel => `<option value="">Elige…</option>${state.catalogos.ubicaciones
    .map(u => `<option value="${esc(u.id)}"${u.id === sel ? ' selected' : ''}>${esc(u.nombre)}</option>`).join('')}`;
  vistaAncha('nueva');
  $('vista').innerHTML = `
    <div class="tr-barra"><a class="tr-volver" href="#">← Transferencias</a></div>
    <section class="search-bar tr-datos-nueva">
      <label>Sale de <select id="nOrigen" class="filter-select">${opciones(n.origen_id)}</select></label>
      <span aria-hidden="true">→</span>
      <label>Llega a <select id="nDestino" class="filter-select" data-nueva="destino_id">${opciones(n.destino_id)}</select></label>
      <label class="crece">La pidió <input type="text" data-nueva="solicitado_por" value="${esc(n.solicitado_por)}" /></label>
      <label class="crece">Notas <input type="text" data-nueva="notas" placeholder="Opcional" value="${esc(n.notas)}" /></label>
    </section>
    <div class="etiquetas-layout">
      <div class="tr-columna">
        <div class="search-bar tr-buscador">
          <div class="search-input-wrap">${LUPA}<input id="nMaterial" type="text" role="combobox" autocomplete="off" aria-label="Agregar artículo" aria-expanded="false" aria-controls="nArticulos" aria-autocomplete="list"
            ${n.existencias.length ? 'placeholder="Agregar artículo: escribe el SKU o el nombre"' : `disabled placeholder="${n.origen_id ? 'No hay material disponible en ese almacén' : 'Primero elige de dónde sale'}"`} /></div>
          <ul id="nArticulos" class="tr-articulos" role="listbox" aria-label="Artículos disponibles" hidden></ul>
        </div>
        <section class="results-card" id="articuloAbierto"></section>
      </div>
      <aside class="cart-card" aria-label="Tu solicitud">
        <div class="card-head"><div class="card-title">Tu solicitud <span class="count-badge">${n.lineas.length}</span></div></div>
        <div class="cart-list" id="tarjetas"></div>
        <div class="cart-footer">
          <div class="cart-total"><span class="cart-total-label">Meta total</span><span class="cart-total-value" id="metaTotal"></span><span class="cart-total-unit">m²</span></div>
          <div class="tr-dato"><span class="tr-sub">Sugerido</span><span class="tr-sub" id="sugeridoTotal"></span></div>
          <button class="btn btn-primary btn-wide" data-accion="crear" ${n.lineas.length ? '' : 'disabled'}>Crear solicitud</button>
        </div>
      </aside>
    </div>`;
  pintarArticulo();
}

const articuloNuevo = sku => articulo(state.nueva.existencias.find(x => x.sku === sku));
const lotesNueva = sku => state.nueva.existencias.filter(x => x.sku === sku);
const disponibleNueva = sku => suma(lotesNueva(sku).map(x => x.disponible));

/** El artículo abierto: meta, porcentaje, cuánto llevan los sugeridos y sus lotes. */
function pintarArticulo() {
  const n = state.nueva;
  const l = n.lineas[n.activa];
  if (!l) {
    $('articuloAbierto').innerHTML = `<div class="cart-empty">${n.existencias.length ? 'Escribe arriba el SKU o el nombre del artículo que vas a enviar.'
      : n.origen_id ? 'Ese almacén no tiene material disponible.' : 'Elige de dónde sale el material para ver lo disponible.'}</div>`;
    return refrescarNueva();
  }
  $('articuloAbierto').innerHTML = `
    <div class="tr-abierto">
      <div class="tr-linea-head"><div class="tr-titulo">${articuloHTML(lotesNueva(l.sku)[0])}</div>
        <button class="btn btn-ghost" data-accion="quitar-material" data-id="${n.activa}">Quitar artículo</button></div>
      <div class="tr-meta">
        <label>Meta, m² <input id="nMeta" type="number" min="0" step="any" inputmode="decimal" data-campo="m2" value="${esc(l.m2)}" /></label>
        <label>Variación, ± % <input type="number" min="0" max="100" step="any" inputmode="decimal" data-campo="variacion_pct" value="${esc(l.variacion_pct)}" /></label>
        <div class="tr-medidor">
          <div class="tr-dato"><span id="mSugerido"></span><span class="tr-sub">${m2(disponibleNueva(l.sku))} disponibles</span></div>
          <div class="tr-avance" id="mBarra"><i></i></div>
          <div id="mAviso" aria-live="polite"></div>
        </div>
      </div>
    </div>
    <div class="tr-filtro">
      <div class="mode-switch" role="group" aria-label="Lotes">
        <button class="switch-btn" data-accion="ver-lotes" data-id="todos">Todos los lotes (${lotesNueva(l.sku).length})</button>
        <button class="switch-btn" data-accion="ver-lotes" data-id="sugeridos"><span>Sugeridos (<span id="cuentaSugeridos"></span>)</span></button>
      </div>
      <div class="search-input-wrap">${LUPA}<input id="buscarLoteNueva" type="text" autocomplete="off" aria-label="Buscar lote" placeholder="Buscar lote" value="${esc(n.texto)}" /></div>
    </div>
    <div class="table-wrap"><table class="tr-tabla">
      <thead><tr><th>Lote</th><th class="num">Disponible</th><th class="num">Sugerir, m²</th><th class="num"><span class="sr-only">Acción</span></th></tr></thead>
      <tbody id="lotesNueva"></tbody></table></div>`;
  pintarLotesNueva();
}

function pintarLotesNueva() {
  const n = state.nueva;
  const l = n.lineas[n.activa];
  const texto = sinAcentos(n.texto).trim();
  const filas = lotesNueva(l.sku).filter(x => (!n.soloSugeridos || l.lotes.has(x.loteId)) && sinAcentos(x.lote).includes(texto))
    .sort((a, b) => a.lote.localeCompare(b.lote, 'es', { numeric: true }));
  document.querySelectorAll('[data-accion="ver-lotes"]').forEach(b => {
    const si = (b.dataset.id === 'sugeridos') === n.soloSugeridos;
    b.classList.toggle('active', si);
    b.setAttribute('aria-pressed', si);
  });
  $('lotesNueva').innerHTML = filas.length ? filas.map(x => {
    const puesto = l.lotes.has(x.loteId);
    return `<tr><td class="lote-cell">${esc(x.lote)}</td><td class="num">${m2(x.disponible)}</td>
      <td class="num">${puesto ? `<input class="tr-num" type="number" min="0" max="${x.disponible}" step="any" inputmode="decimal" aria-label="m² sugeridos de ${esc(x.lote)}" data-lote-m2="${esc(x.loteId)}" value="${esc(l.lotes.get(x.loteId))}" />` : '<span class="tr-sub" aria-hidden="true">–</span>'}</td>
      <td class="num"><button class="btn-agregar${puesto ? ' agregado' : ''}" data-accion="sugerir" data-id="${esc(x.loteId)}" aria-label="${puesto ? 'Quitar' : 'Sugerir'} ${esc(x.lote)}">${puesto ? 'Quitar' : '+ Sugerir'}</button></td></tr>`;
  }).join('') : `<tr><td colspan="4"><div class="empty-state">${texto ? 'Ningún lote coincide.' : 'Sugerir es opcional: si no eliges lotes, el Jefe decide.'}</div></td></tr>`;
  refrescarNueva();
}

/** Cuánto llevan los sugeridos de un artículo y qué decir al respecto. */
function resumenNueva(l) {
  const total = suma([...l.lotes.values()]);
  const meta = Number(l.m2) || 0;
  const margen = meta * (Number(l.variacion_pct) || 0) / 100;
  const [min, max] = [redondear(meta - margen), redondear(meta + margen)];
  const excedido = lotesNueva(l.sku).find(x => Number(l.lotes.get(x.loteId)) > x.disponible + 1e-5);
  const mal = meta > disponibleNueva(l.sku) + 1e-5 || Boolean(excedido) || (meta > 0 && total > max + 1e-5);
  const ok = !mal && meta > 0 && total >= min - 1e-5;
  const aviso = !meta ? 'Escribe la meta en m².'
    : meta > disponibleNueva(l.sku) + 1e-5 ? 'La meta es mayor que lo disponible.'
      : excedido ? `${excedido.lote} solo tiene ${m2(excedido.disponible)}.`
        : !l.lotes.size ? `Sugerir es opcional. El Jefe apartará de ${m2(min)} a ${m2(max)}.`
          : mal ? `Te pasas ${m2(total - max)} del máximo, ${m2(max)}.`
            : ok ? `Meta cubierta. Se acepta de ${m2(min)} a ${m2(max)}.`
              : `Faltan ${m2(meta - total)}. Los completa el Jefe si no sugieres más.`;
  return { total, meta, aviso, clase: mal ? ' mal' : ok ? ' ok' : '', ancho: meta ? Math.min(100, total / meta * 100) : 0 };
}

/** Actualiza el medidor y las tarjetas sin tocar los campos, para no perder el foco. */
function refrescarNueva() {
  const n = state.nueva;
  const todos = n.lineas.map(resumenNueva);
  const r = todos[n.activa];
  if (r) {
    $('mSugerido').innerHTML = `<b>${m2(r.total).replace(' m²', '')}</b> de ${m2(r.meta)} sugeridos`;
    $('mBarra').className = `tr-avance${r.clase}`;
    $('mBarra').firstElementChild.style.width = `${r.ancho}%`;
    $('mAviso').textContent = r.aviso;
    $('mAviso').className = r.clase === ' mal' ? 'tr-mal' : '';
    $('cuentaSugeridos').textContent = n.lineas[n.activa].lotes.size;
  }
  $('tarjetas').innerHTML = n.lineas.map((l, i) => `<button class="tr-tarjeta" data-accion="abrir-material" data-id="${i}" aria-pressed="${i === n.activa}">
      <span>${articuloHTML(lotesNueva(l.sku)[0]).replaceAll('div', 'span')}</span>
      <span class="tr-dato"><b>${todos[i].meta ? m2(todos[i].meta) : 'Sin meta'}</b><span class="tr-sub">± ${esc(l.variacion_pct || 0)} %</span></span>
      <span class="tr-avance${todos[i].clase}"><i style="width:${todos[i].ancho}%"></i></span>
      <span class="tr-sub">${l.lotes.size ? `${l.lotes.size} ${l.lotes.size === 1 ? 'lote sugerido' : 'lotes sugeridos'}, ${m2(todos[i].total)}` : 'Sin sugerencias: elige el Jefe'}</span></button>`).join('')
    || '<div class="cart-empty">Aquí verás un resumen de cada artículo.</div>';
  const lotes = n.lineas.reduce((c, l) => c + l.lotes.size, 0);
  $('metaTotal').textContent = m2(suma(todos.map(x => x.meta))).replace(' m²', '');
  $('sugeridoTotal').textContent = `${m2(suma(todos.map(x => x.total)))} en ${lotes} ${lotes === 1 ? 'lote' : 'lotes'}`;
}

function abrirMaterial(i) {
  Object.assign(state.nueva, { activa: i, texto: '', soloSugeridos: false });
  conFoco(pintarArticulo);
}

function sugerir(id) {
  const n = state.nueva;
  const { lotes, sku } = n.lineas[n.activa];
  if (!lotes.delete(id)) lotes.set(id, lotesNueva(sku).find(x => x.loteId === id).disponible);
  conFoco(pintarLotesNueva);
}

async function cambiarOrigen(id) {
  const n = state.nueva;
  Object.assign(n, { origen_id: id, lineas: [], existencias: [], activa: 0 });
  if (id) {
    await ocupado('Consultando existencias…', async () => {
      try { n.existencias = (await api(`/existencias?origenId=${encodeURIComponent(id)}`)).lotes; } catch (e) { showToast(e.message, 'error'); }
    });
  }
  if (state.nueva === n && location.hash === '#nueva') pintarNueva();
}

// --- Buscador de artículos ---
const sinAcentos = v => String(v ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

/** Artículos con disponible que aún no están en la solicitud y contienen todas las palabras. */
function buscarArticulos(texto) {
  const { existencias, lineas } = state.nueva;
  const porSku = new Map();
  existencias.forEach(x => {
    const a = porSku.get(x.sku) || { sku: x.sku, descripcion: x.descripcion, m2: 0, lotes: 0 };
    porSku.set(x.sku, { ...a, m2: a.m2 + x.disponible, lotes: a.lotes + 1 });
  });
  const palabras = sinAcentos(texto).split(/\s+/).filter(Boolean);
  return [...porSku.values()]
    .filter(a => !lineas.some(l => l.sku === a.sku))
    .filter(a => { const t = sinAcentos(`${a.sku} ${a.descripcion}`); return palabras.every(p => t.includes(p)); })
    .sort((a, b) => String(a.descripcion).localeCompare(String(b.descripcion), 'es'));
}

function mostrarArticulos() {
  const lista = buscarArticulos($('nMaterial').value);
  $('nArticulos').innerHTML = lista.length ? lista.map((a, i) => `<li id="articulo_${i}" role="option" aria-selected="false" data-articulo="${esc(a.sku)}">
      <span class="sku">${esc(a.sku)}</span><span class="nombre-articulo">${esc(articulo(a).replace(`${a.sku} · `, ''))}</span>
      <span class="tr-sub">${m2(a.m2)} · ${a.lotes} ${a.lotes === 1 ? 'lote' : 'lotes'}</span></li>`).join('')
    : '<li class="tr-sub" role="presentation">Ningún artículo disponible coincide.</li>';
  $('nArticulos').hidden = false;
  $('nArticulos').scrollTop = 0;
  $('nMaterial').setAttribute('aria-expanded', 'true');
  $('nMaterial').removeAttribute('aria-activedescendant');
}

function ocultarArticulos() {
  if (!$('nArticulos')) return;
  $('nArticulos').hidden = true;
  $('nMaterial').setAttribute('aria-expanded', 'false');
  $('nMaterial').removeAttribute('aria-activedescendant');
}

function teclaArticulos(e) {
  const abierta = !$('nArticulos').hidden;
  if (e.key === 'Escape' && abierta) return ocultarArticulos();
  if (!['ArrowDown', 'ArrowUp', 'Enter'].includes(e.key)) return;
  e.preventDefault();
  if (!abierta) return mostrarArticulos();
  const opciones = [...$('nArticulos').querySelectorAll('[data-articulo]')];
  const actual = opciones.findIndex(o => o.getAttribute('aria-selected') === 'true');
  if (e.key === 'Enter') {
    // Sin marcar ninguno, Enter solo elige si el resultado es único
    const elegido = opciones[actual] || (opciones.length === 1 ? opciones[0] : null);
    if (elegido) agregarMaterial(elegido.dataset.articulo);
    return;
  }
  if (!opciones.length) return;
  const siguiente = e.key === 'ArrowDown' ? (actual + 1) % opciones.length : (actual <= 0 ? opciones.length : actual) - 1;
  opciones[actual]?.setAttribute('aria-selected', 'false');
  opciones[siguiente].setAttribute('aria-selected', 'true');
  opciones[siguiente].scrollIntoView({ block: 'nearest' });
  $('nMaterial').setAttribute('aria-activedescendant', opciones[siguiente].id);
}

function agregarMaterial(sku) {
  const n = state.nueva;
  n.lineas.push({ sku, m2: '', variacion_pct: state.catalogos.variacion_pct, lotes: new Map() });
  Object.assign(n, { activa: n.lineas.length - 1, texto: '', soloSugeridos: false });
  pintarNueva();
  $('nMeta').focus();
}

async function crear() {
  const n = state.nueva;
  if (!n.origen_id || !n.destino_id || !n.solicitado_por.trim()) return showToast('Completa origen, destino y quién la pidió', 'error');
  if (n.origen_id === n.destino_id) return showToast('El origen y el destino deben ser distintos', 'error');
  // El error abre el artículo que hay que corregir
  const falta = (l, msg) => { abrirMaterial(n.lineas.indexOf(l)); showToast(msg, 'error'); };
  const sinM2 = n.lineas.find(l => !(Number(l.m2) > 0));
  if (sinM2) return falta(sinM2, `Escribe la meta en m² de ${articuloNuevo(sinM2.sku)}`);
  const sinPct = n.lineas.find(l => l.variacion_pct === '' || !(l.variacion_pct >= 0 && l.variacion_pct <= 100));
  if (sinPct) return falta(sinPct, `Escribe el porcentaje de ${articuloNuevo(sinPct.sku)}, de 0 a 100`);
  const demas = n.lineas.find(l => Number(l.m2) > disponibleNueva(l.sku) + 1e-5);
  if (demas) return falta(demas, `${articuloNuevo(demas.sku)} solo tiene ${m2(disponibleNueva(demas.sku))} disponibles`);
  for (const l of n.lineas) {
    const x = lotesNueva(l.sku).find(y => l.lotes.has(y.loteId) && !(Number(l.lotes.get(y.loteId)) > 0 && Number(l.lotes.get(y.loteId)) <= y.disponible + 1e-5));
    if (x) return falta(l, `Revisa los m² sugeridos de ${x.lote}: tiene ${m2(x.disponible)} disponibles`);
  }
  await ocupado('Creando solicitud…', async () => {
    try {
      const t = await api('/', {
        origen_id: n.origen_id, destino_id: n.destino_id, solicitado_por: n.solicitado_por, notas: n.notas,
        lineas: n.lineas.map(l => ({
          sku: l.sku, m2: Number(l.m2),
          variacion_pct: Number(l.variacion_pct),
          lotes: [...l.lotes].map(([loteId, v]) => ({ loteId, m2: Number(v) }))
        }))
      });
      showToast(`Solicitud ${t.folio} creada`, 'success');
      location.hash = `#${t.id}`;
    } catch (e) { showToast(e.message, 'error'); }
  });
}

// =================== DETALLE ===================
async function abrirDetalle(id, { conservarCarrito = false } = {}) {
  const mio = ++turno;
  // La lista guarda la transferencia sin su historial
  if (state.t?.id !== id || !state.t.eventos) { $('vista').innerHTML = '<div class="loading-inline">Cargando transferencia…</div>'; $('vistaExtra').innerHTML = ''; }
  try {
    const t = await api(`/${id}`);
    if (mio !== turno) return;
    state.t = t;
    if (!conservarCarrito) { state.carrito = new Map(); state.disponibles = null; state.filtro = { texto: '', linea: '' }; state.rev = null; }
    pintarDetalle();
    if (t.estado === 'solicitada' && esJefe() && !t.operacion && !state.disponibles) await cargarDisponibles(mio);
  } catch (e) {
    if (mio !== turno) return;
    state.t = null;
    mostrarLector(false);
    $('vistaExtra').innerHTML = '';
    $('vista').innerHTML = `<div class="tr-barra"><a class="tr-volver" href="#">← Transferencias</a></div>${errorCarga(e.message)}`;
  }
}

async function cargarDisponibles(mio = turno) {
  const { t } = state;
  try {
    const { lotes } = await api(`/${t.id}/disponibles`);
    if (mio !== turno) return;
    state.disponibles = lotes;
    // El Jefe añade cada lote; solo un carrito que le devolvieron conserva lo que ya apartaba
    lotesDe(t, 'apartado').forEach(x => {
      const real = lotes.find(l => l.loteId === x.lote_id);
      if (real) state.carrito.set(x.lote_id, Math.min(x.m2, real.disponible));
    });
  } catch (e) {
    if (mio !== turno) return;
    state.disponibles = { error: e.message };
  }
  pintarDetalle();
}

function pintarDetalle() {
  const { t } = state;
  const libre = !t.operacion;
  const armando = libre && t.estado === 'solicitada' && esJefe();
  const revisando = libre && t.estado === 'en_revision' && esAlmacen();
  vistaAncha(armando ? 'armar' : '');
  if (revisando) return pintarRevision();
  $('vista').innerHTML = `
    <div class="tr-barra"><a class="tr-volver" href="#">← Transferencias</a></div>
    ${encabezadoHTML(t)}${avisosHTML(t)}
    ${libre ? accionesHTML(t) : ''}`;
  $('vistaExtra').innerHTML = `
    ${pendientesDe(t).map(c => cambioHTML(t, c)).join('')}
    ${armando ? armarHTML(t) : t.lineas.map(l => lineaHTML(t, l)).join('')}
    ${historialHTML(t)}`;
  if (armando) { pintarLotes(); pintarCarrito(); }
  mostrarLector(false);
}

function encabezadoHTML(t) {
  const actual = PASOS.findIndex(([, estados]) => estados.includes(t.estado));
  return `<div class="tr-card tr-encabezado">
    <div class="tr-datos"><div class="tr-linea-head"><span class="tr-folio">${esc(t.folio)}</span>${badge(t.estado)}</div>
    <div class="tr-ruta" style="margin-top:4px">${esc(t.origen_nombre)} → ${esc(t.destino_nombre)}</div>
    <div class="tr-sub">Pidió: ${esc(t.solicitado_por)}${t.to_tranid ? ` · ${esc(t.to_tranid)}` : ''}${t.if_tranid ? ` · ${esc(t.if_tranid)}` : ''}</div>
    ${t.notas ? `<div class="tr-sub">Notas: ${esc(t.notas)}</div>` : ''}
    ${t.motivo_cancelacion ? `<div class="tr-sub">Motivo de cancelación: ${esc(t.motivo_cancelacion)}</div>` : ''}
    <div class="tr-metas">${t.lineas.map(l => `<div class="tr-articulo">${esc(articulo(l))} <span class="tr-sub">${m2(l.m2_solicitados)} ${variacionTexto(l)}</span></div>`).join('')}</div></div>
    ${actual < 0 ? '' : `<ol class="tr-pasos">${PASOS.map(([n], i) =>
      `<li class="${i < actual ? 'hecho' : i === actual ? 'actual' : ''}"${i === actual ? ' aria-current="step"' : ''}>${n}</li>`).join('')}</ol>`}
  </div>`;
}

function avisosHTML(t) {
  let html = '';
  if (t.operacion) {
    const que = esc(EVENTOS[t.operacion.evento] || t.operacion.evento);
    html += t.operacion.retomable
      ? `<div class="tr-aviso error" role="alert"><b>Quedó una operación sin terminar en NetSuite</b> (${que}).${t.operacion.error ? ` ${esc(t.operacion.error)}.` : ''}
          ${state.rol === 'aux_almacen' && SOLO_JEFE.includes(t.operacion.evento) ? 'La reintenta el Jefe de Almacén.' : 'Reintentar no duplica la TO ni la IF.<br><button class="btn btn-primary" data-accion="reintentar">Reintentar</button>'}</div>`
      : `<div class="tr-aviso alerta">NetSuite está procesando un cambio (${que}). <button class="btn btn-ghost chico" data-accion="recargar">Actualizar</button></div>`;
  }
  if (t.sin_avance) html += '<div class="tr-aviso error">Esta transferencia no ha avanzado y mantiene material comprometido.</div>';
  if (t.estado === 'por_autorizar') {
    const cual = sku => articulo(t.lineas.find(l => l.sku === sku));
    html += `<div class="tr-aviso alerta"><b>Supply Chain debe autorizar el carrito.</b> El material ya está apartado.<ul>${t.motivos_autorizacion.map(m => `<li>${esc(
      m.tipo === 'cantidad' ? `${cual(m.sku)}: se apartaron ${m2(m.apartado)} de ${m2(m.solicitado)}` : `${cual(m.sku)}: no se usó el lote sugerido ${m.lotes.join(', ')}`)}</li>`).join('')}</ul></div>`;
  }
  if (t.estado === 'por_aprobar') {
    const cambios = t.cambios.filter(c => c.estado === 'aprobado').map(c => {
      const original = t.lineas.flatMap(l => l.lotes).find(x => x.id === c.original_id)?.lote;
      return `<li>${CAMBIOS[c.tipo]}: ${esc([original, c.nuevo_lote].filter(Boolean).join(' → '))}</li>`;
    }).join('');
    html += `<div class="tr-aviso alerta"><b>${esJefe() ? 'Revisión terminada: falta crear la IF.' : 'El Jefe de Almacén debe crear la IF.'}</b>${cambios ? ` Cambios aprobados en la revisión:<ul>${cambios}</ul>` : ' No hubo cambios de lote.'}</div>`;
  }
  if (conProblema(t)) {
    const d = (t.eventos || []).filter(e => e.evento === 'incidencia_reportada').at(-1)?.datos;
    html += `<div class="tr-aviso error"><b>${esJefe() ? 'Reportaron un problema.' : 'Problema reportado: lo decide el Jefe de Almacén.'}</b> ${d ? `${esc(d.motivo)}. Lotes: ${esc(d.afectados.map(x => x.lote).join(', '))}.` : ''} Mientras tanto no puede salir.</div>`;
  }
  // Por qué regresó: el último evento que no es un intento contra NetSuite
  const ultimo = (t.eventos || []).filter(e => !e.evento.startsWith('operacion_')).at(-1);
  if (['carrito_devuelto', 'revision_devuelta', 'incidencia'].includes(ultimo?.evento)) {
    html += `<div class="tr-aviso alerta"><b>${EVENTOS[ultimo.evento]}:</b> ${esc(ultimo.datos.comentario || ultimo.datos.motivo)}</div>`;
  }
  return html;
}

function accionesHTML(t) {
  const b = (accion, texto, clase = 'btn-primary') => `<button class="btn ${clase}" data-accion="${accion}">${texto}</button>`;
  const botones = [];
  if (t.estado === 'por_autorizar' && esSupply()) botones.push(b('autorizar', 'Autorizar carrito'), b('devolver-carrito', 'Devolver al Jefe', 'btn-ghost'));
  if (t.estado === 'por_aprobar' && esJefe()) botones.push(b('crear-if', 'Crear IF'), b('devolver-revision', 'Devolver a revisión', 'btn-ghost'));
  const problema = conProblema(t);
  if (problema && esJefe()) botones.push(b('confirmar-problema', 'Eliminar IF y revisar otra vez'), b('descartar-problema', 'No hay problema', 'btn-ghost'));
  if (!problema && t.estado === 'preparada' && esAlmacen()) botones.push(b('en-riel', 'En riel'));
  if (!problema && t.estado === 'en_riel' && esAlmacen()) {
    botones.push(`<a class="btn btn-primary" href="index.html">Ir al escáner</a><span class="tr-sub">Para la salida, elige ${esc(t.if_tranid)} y escanea todas las placas.</span>`);
  }
  if (!problema && ['preparada', 'en_riel'].includes(t.estado)) botones.push(b('incidencia', 'Reportar problema', 'btn-ghost'));
  if (esSupply() && !['enviada', 'cancelada'].includes(t.estado)) botones.push(b('cancelar', 'Cancelar transferencia', 'btn-stop fin'));
  return botones.length ? `<div class="tr-acciones">${botones.join('')}</div>` : '';
}

const variacionTexto = l => `± ${Number(l.variacion_pct)} %`;

function avanceHTML(l, total) {
  const pedido = Number(l.m2_solicitados);
  const ok = Math.abs(total - pedido) <= pedido * l.variacion_pct / 100 + 1e-5;
  return `<div class="tr-avance${ok ? ' ok' : ''}"><i style="width:${Math.min(100, total / pedido * 100)}%"></i></div>
    <div class="tr-sub">${ok ? 'Dentro de la variación' : total < pedido ? `Faltan ${m2(pedido - total)}` : `Sobran ${m2(total - pedido)}`} · ${variacionTexto(l)}</div>`;
}

function lineaHTML(t, l) {
  const total = l.m2_apartados;
  const visibles = l.lotes.filter(x => x.estado !== 'liberado');
  const cuerpo = visibles.length ? `<ul class="tr-lotes">${visibles.map(x => loteHTML(t, x)).join('')}</ul>` : '<p class="tr-sub">Sin lotes apartados.</p>';
  return `<div class="tr-card">
    <div class="tr-linea-head">
      <div><span class="tr-sku">${esc(articulo(l))}</span></div>
      <span class="tr-m2">${m2(total)} de ${m2(l.m2_solicitados)}</span>
    </div>
    ${avanceHTML(l, total)}${cuerpo}</div>`;
}

function loteHTML(t, x) {
  const cambio = pendientesDe(t).find(c => c.original_id === x.id);
  const marcas = [
    x.estado === 'sugerido' ? '<span class="estado-pill">Sugerido, sin apartar</span>' : x.es_sugerido ? '<span class="estado-pill">Sugerido</span>' : '',
    x.estado === 'propuesto' ? '<span class="estado-pill en_revision">Propuesto</span>' : '',
    cambio ? '<span class="estado-pill en_revision">Cambio por decidir</span>' : '',
    x.estado === 'apartado' && x.revisado_at ? `<span class="estado-pill justificada">✓ ${x.placas} ${x.placas === 1 ? 'placa' : 'placas'}</span>` : ''
  ].join(' ');
  return `<li class="tr-lote"><span class="nombre">${esc(x.lote)}</span> ${marcas}
    <span class="fin"><span class="tr-m2">${m2(x.m2)}</span></span></li>`;
}

const puedeDecidir = (t, c) => !t.operacion && (esSupply() || (state.rol === 'jefe_almacen' && c.decide === 'jefe_almacen'));

/** m² del artículo si el cambio se aprueba. */
const totalCon = (l, tipo, original, nuevos) => redondear(
  Number(l.m2_apartados) - (tipo === 'agregar' ? 0 : Number(original.m2)) + (tipo === 'quitar' ? 0 : Number(nuevos) || 0));

const quedariaHTML = (l, total) => `<div class="tr-dato"><span class="tr-sub">Quedaría en</span><span class="tr-m2">${m2(total)} de ${m2(l.m2_solicitados)}</span></div>${avanceHTML(l, total)}`;

function cambioHTML(t, c) {
  const l = t.lineas.find(x => x.id === c.linea_id);
  const original = l.lotes.find(x => x.id === c.original_id);
  const dato = (nombre, lote, n) => `<div class="tr-dato"><span class="tr-sub">${nombre}</span><span><b class="tr-lote-nombre">${esc(lote)}</b>, ${m2(n)}</span></div>`;
  const datos = {
    sustituir: () => dato('Se queda', original.lote, original.m2) + dato('Se envía', c.nuevo_lote, c.m2),
    agregar: () => dato('Se agrega', c.nuevo_lote, c.m2),
    quitar: () => dato('Se queda', original.lote, original.m2),
    ajustar: () => dato('Dice el sistema', original.lote, original.m2) + dato('Hay', original.lote, c.m2)
  }[c.tipo]();
  return `<section class="tr-card tr-cambio"><h2>${CAMBIOS[c.tipo]}</h2><div>${articuloHTML(l)}</div>
    <div class="tr-cuadro">${datos}<div class="tr-motivo">Motivo: ${esc(c.motivo)}</div></div>
    <div>${quedariaHTML(l, totalCon(l, c.tipo, original, c.m2))}</div>
    ${c.nuevo_lote_id ? `<div class="tr-sub">${original ? 'Los dos lotes siguen apartados' : 'El lote ya está apartado'} mientras se decide.</div>` : ''}
    ${puedeDecidir(t, c) ? `<div class="tr-acciones"><button class="btn btn-primary" data-accion="aprobar-cambio" data-id="${c.id}">Aprobar cambio</button>
      <button class="btn btn-ghost" data-accion="rechazar-cambio" data-id="${c.id}">Rechazar</button></div>` : `<div><b>Lo decide ${esc(ROLES[c.decide])}.</b></div>`}</section>`;
}

function historialHTML(t) {
  const eventos = t.eventos.filter(e => e.evento !== 'operacion_iniciada').reverse();
  return `<details class="tr-card"><summary style="cursor:pointer;font-weight:700">Historial (${eventos.length})</summary>
    <ul class="timeline" style="margin-top:14px">${eventos.map(e => {
      const d = e.datos;
      const lotes = (d.cambios || []).map(c => c.nuevo_lote).filter(Boolean)
        .concat(e.evento === 'lote_revisado' ? (d.lotes_antes || []).map(x => `${x.lote}: ${d.lotes[0].placas} placas`) : [])
        .concat((d.afectados || []).map(x => x.lote))
        .concat(e.evento === 'material_apartado' ? d.lotes.filter(x => x.estado === 'apartado')
          .map(x => `${x.lote || d.lotes_antes?.find(a => a.id === x.id)?.lote} (${m2(x.m2)})`) : []);
      const nota = [e.evento === 'cambio_propuesto' ? CAMBIOS[d.cambios[0].tipo] : '', lotes.join(', '), d.motivo || d.cambios?.[0]?.motivo, d.comentario || d.cambios?.[0]?.comentario, d.error].filter(Boolean).join(' · ');
      return `<li class="timeline-item"><div class="timeline-head"><span class="timeline-title">${esc(EVENTOS[e.evento] || e.evento)}</span>
        <span class="timeline-date">${fecha(e.created_at)}</span><span class="timeline-actor">${esc(e.actor?.nombre_completo)}</span></div>
        ${nota ? `<div class="timeline-comment">${esc(nota)}</div>` : ''}</li>`;
    }).join('')}</ul></details>`;
}

// =================== PLACAS Y M² ===================
/*
 * `medida` viene del servidor ({ area, total }) solo si el lote se puede convertir.
 * Lo que se guarda son siempre los m²; las placas se deducen de ellos.
 */
const placasTexto = n => {
  const enteras = Math.floor(n);
  return `${enteras || ''}${n % 1 ? '½' : ''} ${n > 1 ? 'placas' : 'placa'}`;
};
const piezas = n => Math.ceil(n); // una media placa se escanea como una pieza

/** Placas que son esos m², 0 si no hay m², o null si no dan placas completas. */
function placasDe({ medida, tope }, valor) {
  const n = Number(valor);
  if (!(n > 0)) return 0;
  if (Math.abs(n - tope) < 1e-5) return medida.total;
  const placas = Math.round(n / medida.area * 2) / 2;
  const posible = placas > 0 && placas <= medida.total && (placas % 1 === 0 || medida.total % 1 !== 0);
  return posible && Math.abs(n / medida.area - placas) <= 0.02 ? placas : null;
}

/** El lote completo son exactamente sus m², para no dejar sobrantes por redondeo. */
const m2De = ({ medida, tope }, placas) => (placas >= medida.total ? tope : redondear(placas * medida.area));

/** m² con los que entra un lote: las placas que más se acercan a lo que falta, mínimo una. */
function m2ParaMeta({ medida, tope }, falta) {
  if (!medida) return falta > 0 ? Math.min(tope, redondear(falta)) : ''; // meta cubierta: que lo escriba
  const media = medida.total % 1;
  const opciones = Array.from({ length: Math.floor(medida.total) }, (_, i) => i + 1);
  // La media solo entra sola si es lo único que hay, o para completar
  if (media) opciones.push(...(opciones.length ? opciones.map(n => n + media) : [media]));
  const lejos = n => Math.abs(n * medida.area - Math.max(0, falta));
  return m2De({ medida, tope }, opciones.reduce((a, b) => (lejos(b) < lejos(a) - 1e-5 ? b : a)));
}

/** De dónde salen y dónde se guardan los m² de cada control: un lote del carrito o el cambio en revisión. */
function cantidad(id) {
  if (id !== 'cambio') {
    const x = state.disponibles.find(l => l.loteId === id);
    return { medida: x.medida, tope: x.disponible, lote: x.lote, m2: state.carrito.get(id), guardar: v => { state.carrito.set(id, v); refrescarCarrito(); } };
  }
  const r = state.rev;
  const x = r.nuevo || loteRev();
  return { medida: x.medida, tope: r.nuevo ? x.disponible : x.m2, lote: x.lote, m2: r.m2, guardar: v => { r.m2 = v; refrescarCambio(); } };
}

/** Placas con − y +, la media si el lote la trae, y sus m². Mover uno actualiza el otro. */
function cantidadHTML(id, etiqueta = 'm²') {
  const c = cantidad(id);
  const enteras = c.medida ? Math.floor(c.medida.total) : 0;
  return `<div class="tr-cantidad" data-cantidad="${esc(id)}">
    ${c.medida ? `<div class="tr-placas">
      ${enteras ? `<div class="tr-contador"><button data-accion="mover-placa" data-id="-1" aria-label="Quitar una placa de ${esc(c.lote)}">−</button>
        <input data-placas type="number" min="0" max="${enteras}" step="1" inputmode="numeric" aria-label="Placas de ${esc(c.lote)}" />
        <button data-accion="mover-placa" data-id="1" aria-label="Agregar una placa de ${esc(c.lote)}">+</button></div>` : ''}
      ${c.medida.total % 1 ? '<label class="tr-media"><input data-media type="checkbox" /> Media placa</label>' : ''}
      <span class="tr-sub">${state.rev?.tipo === 'ajustar' ? 'Apartado:' : 'Hay'} ${placasTexto(c.medida.total)}</span></div>` : '<div class="tr-sin-medida">No se pueden calcular las placas de este lote. Escribe los m².</div>'}
    <label class="tr-m2-campo"><span>${etiqueta}</span><input class="tr-num" data-m2 type="number" min="0" max="${c.tope}" step="any" inputmode="decimal" aria-label="m² de ${esc(c.lote)}" value="${esc(c.m2)}" />
      <span class="tr-sub">Máx ${m2(c.tope)}</span></label>
    <div class="tr-inexacto" data-aviso aria-live="polite"></div></div>`;
}

/** Pone al día las placas y el aviso a partir de los m², sin tocar el campo donde se escribe. */
function sincronizarCantidad(caja) {
  const c = cantidad(caja.dataset.cantidad);
  if (!c.medida) return;
  const n = placasDe(c, c.m2);
  const [campo, media] = [caja.querySelector('[data-placas]'), caja.querySelector('[data-media]')];
  if (campo && campo !== document.activeElement) campo.value = n === null ? '' : Math.floor(n);
  if (media) media.checked = Boolean(n % 1);
  caja.querySelector('[data-aviso]').textContent = n === null ? inexacto(c) : '';
}

const inexacto = c => (Number(c.m2) > c.tope + 1e-5 ? `Solo hay ${m2(c.tope)}.`
  : `${m2(c.m2)} no son placas completas: cada placa mide ${m2(c.medida.area)}.`);

/** Cambió el campo de placas, la casilla de media o un botón: recalcula los m². */
function moverPlacas(caja, paso = 0) {
  const c = cantidad(caja.dataset.cantidad);
  const campo = caja.querySelector('[data-placas]');
  // Con m² inexactos el campo está vacío: se parte de las placas completas que caben
  const antes = campo ? (campo.value === '' ? Math.floor(Number(c.m2) / c.medida.area) || 0 : Math.floor(Number(campo.value))) : 0;
  const enteras = Math.min(Math.floor(c.medida.total), Math.max(0, antes + paso));
  const placas = enteras + (caja.querySelector('[data-media]')?.checked ? 0.5 : 0);
  const valor = placas ? m2De(c, placas) : '';
  if (paso || Number(campo?.value) > enteras) campo.value = enteras;
  caja.querySelector('[data-m2]').value = valor;
  c.guardar(valor);
  sincronizarCantidad(caja);
}

/** Atiende lo que se escribe en cualquiera de los controles; devuelve si era suyo. */
function escribirCantidad(campo) {
  const caja = campo.closest('[data-cantidad]');
  if (!caja) return false;
  if (campo.dataset.m2 !== undefined) {
    cantidad(caja.dataset.cantidad).guardar(campo.value);
    sincronizarCantidad(caja);
  } else moverPlacas(caja);
  return true;
}

// =================== CARRITO DEL JEFE ===================
const disponiblesDe = l => (Array.isArray(state.disponibles) ? state.disponibles.filter(x => x.articuloId === l.articulo_id) : []);
const totalCarrito = l => suma(disponiblesDe(l).filter(x => state.carrito.has(x.loteId)).map(x => state.carrito.get(x.loteId)));

const sugeridosDe = l => new Set(l.lotes.filter(x => x.es_sugerido && x.estado !== 'liberado').map(x => x.lote_id));
const nombreDe = l => articulo(l).replace(`${l.sku} · `, '');

/** Misma distribución que Etiquetas (css/etiquetas.css): búsqueda, existencias y carrito. */
function armarHTML(t) {
  const { texto, linea } = state.filtro;
  return `<section class="search-bar">
      <div class="search-input-wrap">
        ${LUPA}
        <input id="buscarLote" type="text" autocomplete="off" aria-label="Buscar lotes" placeholder="Buscar por SKU, lote o descripción..." value="${esc(texto)}" />
      </div>
      ${t.lineas.length > 1 ? `<div class="search-filters"><select id="filtroArticulo" class="filter-select" aria-label="Artículo">
        <option value="">Todos los artículos solicitados</option>${t.lineas.map(l =>
          `<option value="${l.id}"${String(l.id) === linea ? ' selected' : ''}>${esc(articulo(l))}</option>`).join('')}</select></div>` : ''}
    </section>
    <div class="etiquetas-layout">
      <section class="results-card">
        <div class="card-head"><div class="card-title">Stock disponible <span class="count-badge" id="countResult">0</span></div></div>
        <div class="table-wrap"><table>
          <thead><tr><th>SKU</th><th>Descripción</th><th>Lote</th><th>Ubicación</th><th class="num">Disponible</th><th class="num"></th></tr></thead>
          <tbody id="tbodyResult"></tbody>
        </table></div>
      </section>
      <aside class="cart-card" aria-label="Carrito">
        <div class="card-head">
          <div class="card-title">Lotes seleccionados <span class="count-badge" id="countCart">0</span></div>
          <button class="btn btn-ghost btn-sm" data-accion="vaciar-carrito">Limpiar</button>
        </div>
        <div class="cart-list" id="cartList"></div>
        <div class="cart-footer">
          <div class="cart-total"><span class="cart-total-label">Total a apartar</span><span class="cart-total-value" id="cartTotal">0</span><span class="cart-total-unit">m²</span></div>
          <button class="btn btn-primary btn-wide" data-accion="confirmar" disabled>Confirmar y apartar</button>
        </div>
      </aside>
    </div>`;
}

/** Solo lotes con disponible de los artículos solicitados; los sugeridos van primero. */
function pintarLotes() {
  const { t, disponibles, filtro } = state;
  const aviso = html => { $('tbodyResult').innerHTML = `<tr><td colspan="6">${html}</td></tr>`; };
  if (!disponibles) return aviso('<div class="loading-inline">Consultando disponibles en NetSuite…</div>');
  if (disponibles.error) return aviso(errorCarga(disponibles.error));

  const palabras = sinAcentos(filtro.texto).split(/\s+/).filter(Boolean);
  const filas = t.lineas.filter(l => !filtro.linea || String(l.id) === filtro.linea).flatMap(l => {
    const sugeridos = sugeridosDe(l);
    return disponiblesDe(l).map(x => ({ ...x, l, sugerido: sugeridos.has(x.loteId) }));
  }).filter(x => { const v = sinAcentos(`${x.l.sku} ${x.l.descripcion} ${x.lote}`); return palabras.every(p => v.includes(p)); })
    .sort((a, b) => b.sugerido - a.sugerido || a.l.id - b.l.id || a.lote.localeCompare(b.lote));
  const perdidos = t.lineas.flatMap(l => l.lotes.filter(x => sugeridosDe(l).has(x.lote_id) && !disponibles.some(d => d.loteId === x.lote_id)));

  $('countResult').textContent = filas.length;
  $('tbodyResult').innerHTML = (perdidos.length ? `<tr><td colspan="6" class="tr-sub">Ya no está disponible el sugerido ${esc(perdidos.map(x => x.lote).join(', '))}.</td></tr>` : '') +
    (filas.length ? filas.map(x => {
      const puesto = state.carrito.has(x.loteId);
      return `<tr>
        <td class="sku-cell">${esc(x.l.sku)}</td>
        <td class="descripcion-cell">${esc(nombreDe(x.l))}</td>
        <td class="lote-cell">${esc(x.lote)}${x.sugerido ? ' <span class="estado-pill">Sugerido</span>' : ''}</td>
        <td class="ubicacion-cell">${esc(t.origen_nombre)}</td>
        <td class="num">${x.medida ? `<b>${placasTexto(x.medida.total)}</b><br>` : ''}${m2(x.disponible)}</td>
        <td class="num"><button class="btn-agregar${puesto ? ' agregado' : ''}" data-accion="agregar-lote" data-id="${esc(x.loteId)}" ${puesto ? 'disabled' : ''}
          aria-label="${puesto ? 'Agregado' : 'Agregar'} ${esc(x.lote)}">${puesto ? '✓ Agregado' : '+ Agregar'}</button></td></tr>`;
    }).join('') : `<tr><td colspan="6"><div class="empty-state">${palabras.length ? 'Sin resultados. Ajusta la búsqueda.' : 'No hay lotes disponibles de lo solicitado.'}</div></td></tr>`);
}

/** Cada artículo con su meta y sus lotes; aquí se ajustan las placas o los m² de cada lote. */
function pintarCarrito() {
  $('cartList').innerHTML = state.t.lineas.map(l => {
    const total = totalCarrito(l);
    return `<div class="tr-grupo" data-material="${l.id}">
      <div class="cart-item-sku">${esc(l.sku)}</div><div class="tr-articulo">${esc(nombreDe(l))}</div>
      <div class="tr-m2">${m2(total)} de ${m2(l.m2_solicitados)}</div>
      <div data-avance>${avanceHTML(l, total)}</div>
      ${disponiblesDe(l).filter(x => state.carrito.has(x.loteId)).map(x => `<div class="cart-item">
        <div class="cart-item-top"><div class="cart-item-lote">${esc(x.lote)}</div>
          <button class="cart-item-remove" data-accion="quitar-lote" data-id="${esc(x.loteId)}" title="Quitar" aria-label="Quitar ${esc(x.lote)}">✕</button></div>
        ${cantidadHTML(x.loteId)}</div>`).join('')}</div>`;
  }).join('') + (state.carrito.size ? '' : '<div class="cart-empty">Agrega lotes desde los resultados</div>');
  $('cartList').querySelectorAll('[data-cantidad]').forEach(sincronizarCantidad);
  refrescarCarrito();
}

/** Actualiza totales sin redibujar, para no perder el foco del campo. */
function refrescarCarrito() {
  state.t.lineas.forEach(l => {
    const total = totalCarrito(l);
    const grupo = document.querySelector(`[data-material="${l.id}"]`);
    grupo.querySelector('.tr-m2').textContent = `${m2(total)} de ${m2(l.m2_solicitados)}`;
    grupo.querySelector('[data-avance]').innerHTML = avanceHTML(l, total);
  });
  $('cartTotal').textContent = m2(suma([...state.carrito.values()])).replace(' m²', '');
  $('countCart').textContent = state.carrito.size;
  document.querySelector('[data-accion="confirmar"]').disabled = !state.carrito.size;
  document.querySelector('[data-accion="vaciar-carrito"]').disabled = !state.carrito.size;
}

/** Agrega el lote con lo que falta para la meta, lo quita, o vacía el carrito si no se indica cuál. */
function cambiarCarrito(id, agregar) {
  if (agregar) {
    const x = state.disponibles.find(y => y.loteId === id);
    const l = state.t.lineas.find(y => y.articulo_id === x.articuloId);
    state.carrito.set(id, m2ParaMeta({ medida: x.medida, tope: x.disponible }, l.m2_solicitados - totalCarrito(l)));
  }
  else if (id) state.carrito.delete(id);
  else state.carrito.clear();
  pintarLotes();
  pintarCarrito();
  // El botón que se presionó ya no sirve: el foco pasa al siguiente lote por agregar
  const botones = [...document.querySelectorAll('.btn-agregar')];
  const desde = Math.max(0, botones.findIndex(b => b.dataset.id === id));
  (botones.slice(desde).find(b => !b.disabled) || $('buscarLote')).focus({ preventScroll: true });
}

async function confirmar() {
  const lotes = [...state.carrito].map(([loteId, v]) => ({ loteId, m2: Number(v) }));
  if (lotes.some(x => !(x.m2 > 0))) return showToast('Hay un lote sin m²', 'error');
  const demas = state.disponibles.find(x => Number(state.carrito.get(x.loteId)) > x.disponible + 1e-5);
  if (demas) return showToast(`${demas.lote} solo tiene ${m2(demas.disponible)} disponibles`, 'error');
  const fuera = state.t.lineas.filter(l => Math.abs(totalCarrito(l) - l.m2_solicitados) > l.m2_solicitados * l.variacion_pct / 100 + 1e-5);
  const omitidos = lotesDe(state.t, 'sugerido', 'apartado').filter(x => x.es_sugerido && !state.carrito.has(x.lote_id));
  const raros = lotes.map(x => cantidad(x.loteId)).filter(c => c.medida && placasDe(c, c.m2) === null);
  const ok = await pedir({
    titulo: 'Confirmar carrito', boton: 'Confirmar y apartar',
    texto: (lotes.length === 1 ? 'Se apartará 1 lote en la TO.' : `Se apartarán ${lotes.length} lotes en la TO.`) +
      (fuera.length ? ` ${fuera.map(articulo).join(', ')} queda fuera de la variación: Supply Chain tendrá que autorizarlo.` : '') +
      (omitidos.length ? ` No añadiste lo sugerido (${omitidos.map(x => x.lote).join(', ')}): también lo autoriza Supply Chain.` : '') +
      (raros.length ? ` Revisa ${raros.length === 1 ? 'este lote' : 'estos lotes'}: ${raros.map(c => `${c.lote}, ${inexacto(c)}`).join(' ')}` : '')
  });
  if (ok) await actuar('/confirmar', { lotes }, { texto: 'Apartando material…', netsuite: true, exito: 'Material apartado' });
}

// =================== REVISIÓN FÍSICA ===================
/*
 * state.rev es el paso abierto:
 *   contar    { id, placas }            se escaneó un lote de la lista
 *   problema  { id }                    se elige qué pasa con ese lote
 *   escanear  { id, disp }              falta escanear el lote que lo reemplaza
 *   cambio    { tipo, id, linea, … }    datos del cambio antes de proponerlo
 */
let camaraElegida = false;

function mostrarLector(si) {
  const lector = $('lector');
  if (!si && !lector.hidden) {
    camaraElegida = window.getScannerState().cameraActive;
    if (camaraElegida) window.setScanSource('pistola');
  }
  const reabrir = si && lector.hidden && camaraElegida;
  lector.hidden = !si;
  // Fuera de la revisión la pistola no debe interceptar el teclado
  if (!si) window.stopScanner();
  else if (reabrir) window.setScanSource('camara');
  else window.startScanner();
}

const MOTIVOS = {
  sustituir: ['Está tapado', 'Está dañado', 'No lo encuentro'],
  agregar: ['Falta para completar la meta'],
  ajustar: ['Hay menos placas', 'Hay placas dañadas', 'No coincide con el sistema'],
  quitar: ['No lo encuentro', 'Está dañado', 'Está tapado']
};
const OTRO = 'Otro motivo';

const loteRev = () => lotesDe(state.t, 'apartado').find(x => x.id === state.rev?.id);
const cambioDe = x => pendientesDe(state.t).find(c => c.original_id === x.id);

function abrirPaso(rev, enfocar) {
  state.rev = rev;
  pintarRevision();
  if (enfocar) document.querySelector(enfocar)?.focus();
}

function pintarRevision() {
  const { t } = state;
  // El lote pudo cambiar mientras se capturaba
  if (state.rev?.id && (!loteRev() || cambioDe(loteRev()))) state.rev = null;
  const modo = state.rev?.modo;
  vistaAncha();
  const barra = '<div class="tr-barra"><a class="tr-volver" href="#">← Transferencias</a></div>';

  if (modo === 'cambio') {
    vistaAncha('cambio');
    $('vista').innerHTML = barra;
    $('vistaExtra').innerHTML = formCambioHTML();
    $('vistaExtra').querySelectorAll('[data-cantidad]').forEach(sincronizarCantidad);
    refrescarCambio();
    return mostrarLector(false);
  }
  if (modo === 'escanear') {
    $('vista').innerHTML = `${barra}<div class="tr-escanea"><div>En lugar de <b class="tr-lote-nombre">${esc(loteRev().lote)}</b></div><h1>Escanea el lote que sí vas a llevar</h1></div>`;
    $('vistaExtra').innerHTML = `${puedesLlevarHTML()}<div class="tr-acciones"><button class="btn btn-ghost" data-accion="cerrar-paso">Cancelar</button></div>`;
    return mostrarLector(true);
  }

  const lotes = lotesDe(t, 'apartado');
  const faltan = lotes.filter(x => !x.revisado_at && !cambioDe(x)).length;
  const cambios = pendientesDe(t);
  const resto = [faltan && `${faltan} ${faltan === 1 ? 'lote' : 'lotes'}`, cambios.length && `${cambios.length} ${cambios.length === 1 ? 'decisión' : 'decisiones'}`].filter(Boolean);
  const verbo = (faltan || cambios.length) === 1 ? 'Falta' : 'Faltan';
  $('vista').innerHTML = `${barra}${encabezadoRevisionHTML(t, lotes)}${avisosHTML(t)}${accionesHTML(t)}`;
  $('vistaExtra').innerHTML = `
    ${cambios.filter(c => puedeDecidir(t, c)).map(c => cambioHTML(t, c)).join('')}
    <section class="tr-card tr-revision">
      <div class="card-head"><div class="card-title">Lotes por revisar <span class="count-badge">${faltan}</span></div></div>
      ${t.lineas.map(l => `<div class="tr-grupo-lotes"><div class="tr-articulo-rev">${articuloHTML(l)}<span class="tr-sub">${m2(l.m2_apartados)} de ${m2(l.m2_solicitados)}</span></div>
        <ul>${l.lotes.filter(x => x.estado === 'apartado').map(filaRevisionHTML).join('')}
          ${cambios.filter(c => c.tipo === 'agregar' && c.linea_id === l.id).map(c => filaCambioHTML(c)).join('')}</ul></div>`).join('')}
    </section>
    <div class="tr-acciones tr-cierre"><button class="btn btn-primary" data-accion="cerrar-revision" ${resto.length ? 'disabled' : ''}>${resto.length ? `${verbo} ${resto.join(' y ')}` : 'Terminar revisión'}</button></div>
    ${historialHTML(t)}`;
  mostrarLector(true);
}

function encabezadoRevisionHTML(t, lotes) {
  const listos = lotes.filter(x => x.revisado_at).length;
  return `<div class="tr-card tr-encabezado-rev">
    <div><span class="tr-folio">${esc(t.folio)}</span> ${badge(t.estado)}
      <div class="tr-ruta grande">${esc(t.origen_nombre)} → ${esc(t.destino_nombre)}</div>
      <div class="tr-sub">Pidió: ${esc(t.solicitado_por)}${t.to_tranid ? ` · ${esc(t.to_tranid)}` : ''}${t.notas ? ` · Notas: ${esc(t.notas)}` : ''}</div></div>
    <div><div class="tr-dato"><b class="tr-cuenta">${listos} de ${lotes.length}</b><span class="tr-sub">lotes revisados</span></div>
      <div class="tr-segmentos" aria-hidden="true">${lotes.map((x, i) => `<i class="${i < listos ? 'hecho' : ''}"></i>`).join('')}</div></div></div>`;
}

const botonProblema = x => `<button class="btn btn-ghost" data-accion="problema" data-id="${x.id}" aria-label="Problema con ${esc(x.lote)}">Problema</button>`;

function filaRevisionHTML(x) {
  const cambio = cambioDe(x);
  if (cambio) return filaCambioHTML(cambio, x);
  const { rev } = state;
  if (rev?.id === x.id && rev.modo === 'contar') {
    return `<li class="tr-abierta" id="filaAbierta"><div><b class="tr-lote-nombre">${esc(x.lote)}</b><div>${m2(x.m2)}. ${debenSer(x)}¿Cuántas hay?</div></div>
      ${contadorHTML(rev.placas)}
      <div class="tr-botones"><button class="btn btn-primary" data-accion="guardar-placas">Todo bien</button>${botonProblema(x)}</div></li>`;
  }
  if (rev?.id === x.id && rev.modo === 'problema') {
    const opcion = (id, titulo, nota) => `<button class="tr-opcion" data-accion="elegir-problema" data-id="${id}"><b>${titulo}</b><span>${nota}</span></button>`;
    return `<li class="tr-abierta columna" id="filaAbierta"><div><b class="tr-lote-nombre">${esc(x.lote)}</b><div>${m2(x.m2)}. ¿Qué pasa con este lote?</div></div>
      ${opcion('sustituir', 'Voy a llevar otro lote', 'Está tapado o hay uno más fácil de sacar')}
      ${opcion('ajustar', 'Hay menos m²', 'Lo que hay no coincide con el sistema')}
      ${opcion('quitar', 'No está o no sirve', 'Se quita de la transferencia')}
      <button class="btn btn-ghost" data-accion="cerrar-paso">Cancelar</button></li>`;
  }
  return `<li class="${x.revisado_at ? 'lista' : ''}"><span class="tr-marca" aria-hidden="true">${x.revisado_at ? '✓' : ''}</span>
    <div class="tr-lote-datos"><b class="tr-lote-nombre">${esc(x.lote)}</b><div class="tr-sub">${x.medida ? `${placasTexto(x.medida.total)} · ` : ''}${m2(x.m2)}</div></div>
    ${x.revisado_at ? `<span class="caso-badge aprobado">${placasTexto(x.placas)}</span>` : ''}${botonProblema(x)}</li>`;
}

const debenSer = x => {
  if (!x.medida) return '';
  const n = piezas(x.medida.total);
  return `${n === 1 ? 'Debe ser' : 'Deben ser'} <b>${n} ${n === 1 ? 'pieza' : 'piezas'}</b>${x.medida.total % 1 ? ` (${placasTexto(x.medida.total)})` : ''}. `;
};

/** Un cambio ya propuesto: los demás lotes se siguen revisando mientras se decide. */
function filaCambioHTML(c, x) {
  const que = {
    sustituir: () => `${x.lote} → ${c.nuevo_lote}`, agregar: () => `+ ${c.nuevo_lote}`,
    quitar: () => `Quitar ${x.lote}`, ajustar: () => `${x.lote}: ${m2(c.m2)}`
  }[c.tipo]();
  const quedan = lotesDe(state.t, 'apartado').some(y => !y.revisado_at && !cambioDe(y));
  return `<li class="tr-espera"><div><b class="tr-lote-nombre">${esc(que)}</b>
    <div><span class="caso-badge pendiente">Espera a ${esc(ROLES[c.decide])}</span></div>
    <div class="tr-sub">${c.tipo === 'sustituir' ? 'Los dos lotes siguen apartados. ' : ''}${quedan ? 'Sigue con los demás.' : ''}</div></div></li>`;
}

const contadorHTML = placas => `<div class="tr-contador"><button data-accion="placas" data-id="-1" aria-label="Quitar una placa">−</button>
  <input id="rPlacas" type="number" min="1" step="1" inputmode="numeric" aria-label="Placas" placeholder="0" value="${esc(placas ?? '')}" />
  <button data-accion="placas" data-id="1" aria-label="Agregar una placa">+</button></div>`;

function sumarPlaca(n) {
  state.rev.placas = Math.max(1, (Number(state.rev.placas) || 0) + n);
  $('rPlacas').value = state.rev.placas;
}

/** Placas capturadas, o null (y avisa) si no es un número razonable. */
function placasRev() {
  const n = Number(state.rev.placas);
  if (Number.isInteger(n) && n > 0 && n < 1000) return n;
  showToast('Escribe cuántas placas hay', 'error');
  return null;
}

async function guardarPlacas() {
  const x = loteRev();
  const placas = placasRev();
  if (!placas) return;
  const deben = x.medida ? piezas(x.medida.total) : placas;
  if (placas > deben) return showToast(`Solo ${deben === 1 ? 'está apartada 1 placa' : `están apartadas ${deben} placas`} de ${x.lote}. Lleva solo ${deben === 1 ? 'esa' : 'esas'}.`, 'error');
  if (placas < deben) {
    showToast(`Faltan ${deben - placas} de ${deben}. Propón la reducción o cancela para volver a contar.`, 'info');
    return abrirPaso({
      modo: 'cambio', tipo: 'ajustar', id: x.id, linea: x.linea.id, motivo: 'Hay menos placas', otro: '', placas,
      m2: redondear(Math.min(placas, Math.floor(x.medida.total)) * x.medida.area)
    }, '[data-accion="proponer"]');
  }
  await actuar(`/lotes/${x.id}/revisar`, { lote_escaneado: state.rev.escaneado, placas }, { exito: `${x.lote} revisado` });
}

// --- Cambio de lote ---
/** Lotes con disponible en el origen que aún no están en la transferencia. */
async function otrosLotes() {
  const { t } = state;
  const { lotes } = await api(`/${t.id}/disponibles`);
  const puestos = new Set(lotesDe(t, 'apartado', 'propuesto').map(x => x.lote_id));
  return lotes.filter(x => !puestos.has(x.loteId));
}

function elegirProblema(tipo) {
  const x = loteRev();
  if (tipo !== 'sustituir') {
    return abrirPaso({ modo: 'cambio', tipo, id: x.id, linea: x.linea.id, m2: '', placas: '', motivo: '', otro: '' }, tipo === 'ajustar' ? '[data-cantidad] input' : '[data-accion="motivo"]');
  }
  const rev = { modo: 'escanear', id: x.id, disp: null };
  abrirPaso(rev);
  otrosLotes().then(d => { rev.disp = d; }, e => { rev.disp = { error: e.message }; })
    .then(() => { if (state.rev === rev) pintarRevision(); });
}

function puedesLlevarHTML() {
  const { disp } = state.rev;
  const { linea } = loteRev();
  const lotes = Array.isArray(disp) ? disp.filter(x => x.articuloId === linea.articulo_id).sort((a, b) => a.lote.localeCompare(b.lote, 'es', { numeric: true })) : [];
  const cuerpo = !disp ? '<div class="loading-inline">Consultando lotes en NetSuite…</div>'
    : disp.error ? `<p class="tr-sub">No se pudo consultar la lista (${esc(disp.error)}). Escanea el lote para intentarlo.</p>`
      : lotes.length ? `<ul>${lotes.map(x => `<li><b class="tr-lote-nombre">${esc(x.lote)}</b><span class="fin">${m2(x.disponible)} disponibles</span></li>`).join('')}</ul>`
        : '<p class="tr-sub">No hay otro lote disponible de este artículo.</p>';
  return `<section class="tr-card tr-revision"><div class="card-head"><div class="card-title">Puedes llevar${lotes.length ? ` <span class="count-badge">${lotes.length}</span>` : ''}</div></div>
    <div class="tr-articulo-rev">${articuloHTML(linea)}</div>${cuerpo}</section>`;
}

function formCambioHTML() {
  const r = state.rev;
  const l = state.t.lineas.find(x => x.id === r.linea);
  const x = loteRev();
  const caja = (titulo, lote, n, nuevo) => `<div class="tr-caja${nuevo ? ' nuevo' : ''}"><span class="tr-sub">${titulo}</span><b class="tr-lote-nombre">${esc(lote)}</b><span>${m2(n)}${nuevo ? ' disponibles' : ''}</span></div>`;
  const ficha = (accion, id, texto, puesto) => `<button class="tr-ficha" data-accion="${accion}" data-id="${esc(id)}" aria-pressed="${puesto}">${esc(texto)}</button>`;
  const cajas = {
    sustituir: () => `${caja('Se queda', x.lote, x.m2)}<span aria-hidden="true">→</span>${caja('Se envía', r.nuevo.lote, r.nuevo.disponible, true)}`,
    agregar: () => caja('Se agrega', r.nuevo.lote, r.nuevo.disponible, true),
    ajustar: () => caja('Dice el sistema', x.lote, x.m2),
    quitar: () => caja('Se queda', x.lote, x.m2)
  }[r.tipo];
  return `<section class="tr-card tr-form-cambio">
    <h2>${r.libre ? `${esc(r.nuevo.lote)} no está en la transferencia` : CAMBIOS[r.tipo]}</h2>
    <div>${articuloHTML(l)}</div>
    ${r.libre ? `<div><b>¿En lugar de cuál?</b><div class="tr-fichas">${l.lotes.filter(y => y.estado === 'apartado' && !cambioDe(y))
      .map(y => ficha('en-lugar', y.id, `${y.lote}, ${m2(y.m2)}`, y.id === r.id)).join('')}${ficha('en-lugar', '', 'De ninguno: agregarlo', r.tipo === 'agregar')}</div></div>` : ''}
    ${cajas ? `<div class="tr-cajas">${cajas()}</div>` : ''}
    ${!r.tipo ? '' : `
      ${r.tipo === 'quitar' ? '' : `<div><b>${r.tipo === 'ajustar' ? '¿Cuánto hay?' : '¿Cuánto te llevas?'}</b>${cantidadHTML('cambio')}</div>
      ${cantidad('cambio').medida ? '' : `<div><b>¿Cuántas placas hay?</b>${contadorHTML(r.placas)}</div>`}`}
      <div><b>¿Por qué?</b><div class="tr-fichas">${[...MOTIVOS[r.tipo], OTRO].map(m => ficha('motivo', m, m, m === r.motivo)).join('')}</div>
        ${r.motivo === OTRO ? `<textarea id="rOtro" rows="2" aria-label="Escribe el motivo">${esc(r.otro)}</textarea>` : ''}</div>
      <div id="rQuedaria"></div>`}
  </section>
  <div class="tr-acciones tr-cierre"><button class="btn btn-ghost" data-accion="cerrar-paso">Cancelar</button>
    <button class="btn btn-primary" data-accion="proponer" ${r.tipo ? '' : 'disabled'}>Proponer cambio</button></div>`;
}

/** Cómo quedaría el artículo y quién lo decide, con la misma regla que el servidor. */
function refrescarCambio() {
  const r = state.rev;
  if (!r.tipo) return;
  const l = state.t.lineas.find(x => x.id === r.linea);
  const x = loteRev();
  const total = totalCon(l, r.tipo, x, r.m2);
  const pedido = Number(l.m2_solicitados);
  const fuera = Math.abs(total - pedido) > pedido * l.variacion_pct / 100 + 1e-5;
  $('rQuedaria').innerHTML = (r.tipo === 'quitar' || Number(r.m2) > 0)
    ? `${quedariaHTML(l, total)}<div class="tr-sub">Lo decide ${x?.es_sugerido || fuera ? 'Supply Chain' : 'el Jefe de Almacén'}.</div>` : '';
}

/** Se escaneó un lote que no está en la lista: se elige a cuál reemplaza o si se suma. */
function enLugarDe(id) {
  const r = state.rev;
  Object.assign(r, { id: id ? Number(id) : null, tipo: id ? 'sustituir' : 'agregar', motivo: '' });
  const l = state.t.lineas.find(x => x.id === r.linea);
  r.m2 = m2ParaMeta({ medida: r.nuevo.medida, tope: r.nuevo.disponible }, loteRev()?.m2 ?? l.m2_solicitados - l.m2_apartados);
  conFoco(pintarRevision);
}

async function proponer() {
  const r = state.rev;
  const x = loteRev();
  const cuerpo = { tipo: r.tipo, motivo: r.motivo === OTRO ? r.otro.trim() : r.motivo };
  if (r.tipo === 'agregar') cuerpo.linea_id = r.linea; else cuerpo.original_id = r.id;
  if (r.tipo !== 'quitar') {
    cuerpo.m2 = Number(r.m2);
    if (!(cuerpo.m2 > 0)) return showToast('Escribe los m²', 'error');
    if (r.tipo === 'ajustar' && cuerpo.m2 >= x.m2) return showToast(`Deben ser menos de ${m2(x.m2)}`, 'error');
    if (r.nuevo && cuerpo.m2 > r.nuevo.disponible + 1e-5) return showToast(`${r.nuevo.lote} solo tiene ${m2(r.nuevo.disponible)} disponibles`, 'error');
    // Con medidas, las piezas salen de los m²; sin ellas se cuentan
    const { medida } = cantidad('cambio');
    cuerpo.placas = medida ? piezas(placasDe(cantidad('cambio'), cuerpo.m2) || cuerpo.m2 / medida.area) : placasRev();
    if (!cuerpo.placas) return;
  }
  if (!cuerpo.motivo) return showToast('Elige por qué', 'error');
  if (r.nuevo) cuerpo.lote_escaneado = r.escaneado;
  await actuar('/cambios', cuerpo, { texto: r.nuevo ? 'Apartando el lote propuesto…' : 'Guardando…', netsuite: Boolean(r.nuevo), exito: 'Cambio propuesto' });
}

/** js/scanner.js entrega aquí cada QR leído: { sku, lote }. */
window.addRecord = async function (qr) {
  const { t, rev } = state;
  if (!t || $('lector').hidden || resolverDialogo) return;
  const lote = normalizarLote(qr.lote);
  const x = lotesDe(t, 'apartado').find(l => normalizarLote(l.lote) === lote);
  const original = rev?.modo === 'escanear' ? loteRev() : null;

  if (x) {
    if (original) return showToast(`${x.lote} ya está en la transferencia. Escanea otro lote.`, 'error');
    if (cambioDe(x)) return showToast(`${x.lote} tiene un cambio por decidir`, 'error');
    abrirPaso({ modo: 'contar', id: x.id, placas: x.placas, escaneado: qr.lote });
    $('filaAbierta').scrollIntoView({ block: 'center' });
    return;
  }
  if (lotesDe(t, 'propuesto').some(l => normalizarLote(l.lote) === lote)) return showToast('Ese lote ya está propuesto', 'info');

  const linea = t.lineas.find(l => l.sku.toUpperCase() === String(qr.sku).toUpperCase());
  if (!linea) return showToast(`${qr.sku} no está en esta transferencia`, 'error');
  if (original && linea.id !== original.linea.id) return showToast(`Debe ser del mismo artículo: ${articulo(original.linea)}`, 'error');

  let nuevo;
  try {
    const otros = await ocupado('Consultando el lote…', otrosLotes, true);
    nuevo = otros.find(l => l.articuloId === linea.articulo_id && normalizarLote(l.lote) === lote);
  } catch (e) { return showToast(e.message, 'error'); }
  if (state.t !== t || state.rev !== rev) return;
  if (!nuevo) return showToast(`${qr.lote} no tiene m² disponibles en ${t.origen_nombre}`, 'error');
  abrirPaso({
    modo: 'cambio', tipo: original ? 'sustituir' : null, libre: !original, id: original?.id || null, linea: linea.id, nuevo, escaneado: qr.lote,
    m2: original ? m2ParaMeta({ medida: nuevo.medida, tope: nuevo.disponible }, original.m2) : '', placas: '', motivo: '', otro: ''
  });
  window.scrollTo(0, 0);
};

// =================== ACCIONES ===================
const NS = { netsuite: true };
const ACCIONES = {
  tab: id => { state.tab = id; state.lista.elegida = null; abrirLista(); },
  elegir,
  recargar: () => navegar(),
  crear,
  'quitar-material': i => {
    state.nueva.lineas.splice(Number(i), 1);
    Object.assign(state.nueva, { activa: 0, texto: '', soloSugeridos: false });
    pintarNueva();
    $('nMaterial').focus();
  },
  'abrir-material': i => abrirMaterial(Number(i)),
  'ver-lotes': id => { state.nueva.soloSugeridos = id === 'sugeridos'; pintarLotesNueva(); },
  sugerir,
  'agregar-lote': id => cambiarCarrito(id, true),
  'quitar-lote': id => cambiarCarrito(id, false),
  'vaciar-carrito': () => cambiarCarrito(),
  confirmar,
  problema: id => abrirPaso({ modo: 'problema', id: Number(id) }, '[data-accion="elegir-problema"]'),
  'elegir-problema': elegirProblema,
  'cerrar-paso': () => abrirPaso(null),
  placas: n => sumarPlaca(Number(n)),
  'guardar-placas': guardarPlacas,
  'mover-placa': (n, boton) => moverPlacas(boton.closest('[data-cantidad]'), Number(n)),
  'en-lugar': enLugarDe,
  motivo: m => { state.rev.motivo = m; conFoco(pintarRevision); if (m === OTRO) $('rOtro').focus(); },
  proponer,
  reintentar: () => actuar('/reintentar', {}, { texto: 'Reintentando…', ...NS, exito: 'Operación terminada' }),
  autorizar: async () => {
    const r = await pedir({ titulo: 'Autorizar carrito', boton: 'Autorizar', texto: 'La transferencia seguirá con lo que ya está apartado.', campos: [comentario(true)] });
    if (r) await actuar('/autorizar', { aprobar: true, ...r }, { exito: 'Carrito autorizado' });
  },
  'devolver-carrito': async () => {
    const r = await pedir({ titulo: 'Devolver al Jefe', boton: 'Devolver', texto: 'El material sigue apartado hasta que el Jefe confirme otro carrito.', campos: [comentario()] });
    if (r) await actuar('/autorizar', { aprobar: false, ...r }, { exito: 'Devuelto al Jefe' });
  },
  'aprobar-cambio': async id => {
    const r = await pedir({ titulo: 'Aprobar cambio', boton: 'Aprobar', campos: [comentario(true)] });
    if (r) await actuar(`/cambios/${id}/decidir`, { aprobar: true, ...r }, { texto: 'Actualizando la TO…', ...NS, exito: 'Cambio aprobado' });
  },
  'rechazar-cambio': async id => {
    const r = await pedir({ titulo: 'Rechazar cambio', boton: 'Rechazar', campos: [comentario()] });
    if (r) await actuar(`/cambios/${id}/decidir`, { aprobar: false, ...r }, { texto: 'Actualizando la TO…', ...NS, exito: 'Cambio rechazado' });
  },
  'cerrar-revision': async () => {
    const crea = esJefe();
    const r = await pedir({
      titulo: 'Terminar revisión', boton: crea ? 'Terminar y crear IF' : 'Terminar',
      texto: crea ? 'Se creará la IF con los lotes revisados.' : 'El Jefe de Almacén recibirá la transferencia para crear la IF.'
    });
    if (r) await actuar('/cerrar-revision', {}, crea ? { texto: 'Creando la IF…', ...NS, exito: 'IF creada' } : { exito: 'Enviada al Jefe de Almacén' });
  },
  'crear-if': async () => {
    const r = await pedir({ titulo: 'Crear IF', boton: 'Crear IF', texto: 'Se creará en NetSuite con los lotes revisados.' });
    if (r) await actuar('/crear-if', {}, { texto: 'Creando la IF…', ...NS, exito: 'IF creada' });
  },
  'devolver-revision': async () => {
    const r = await pedir({ titulo: 'Devolver a revisión', boton: 'Devolver', texto: 'El material sigue apartado.', campos: [comentario()] });
    if (r) await actuar('/devolver-revision', r, { exito: 'Devuelta a revisión' });
  },
  'en-riel': async () => {
    const r = await pedir({ titulo: 'Material en riel', boton: 'Está en riel', texto: `${state.t.if_tranid} aparecerá en el escáner para la salida.` });
    if (r) await actuar('/en-riel', {}, { texto: 'Actualizando la IF…', ...NS, exito: 'Lista para escanear la salida' });
  },
  incidencia: async () => {
    const elimina = esJefe();
    const r = await pedir({
      titulo: 'Reportar problema', boton: elimina ? 'Regresar a revisión' : 'Reportar', peligro: elimina,
      texto: elimina ? `Se eliminará ${state.t.if_tranid} y los lotes que marques se revisarán otra vez. El material sigue apartado.`
        : 'La transferencia se detiene hasta que el Jefe de Almacén decida si se revisa otra vez.',
      campos: [{ nombre: 'lotes', etiqueta: 'Lotes con problema', tipo: 'casillas', opciones: lotesDe(state.t, 'apartado').map(x => ({ valor: x.id, texto: x.lote })) }, MOTIVO]
    });
    if (r) await actuar('/incidencia', { motivo: r.motivo, lotes: r.lotes.map(Number) },
      elimina ? { texto: 'Eliminando la IF…', ...NS, exito: 'Regresó a revisión' } : { exito: 'Reportado al Jefe de Almacén' });
  },
  'confirmar-problema': async () => {
    const r = await pedir({
      titulo: 'Eliminar la IF', boton: 'Eliminar IF', peligro: true,
      texto: `Se eliminará ${state.t.if_tranid} y los lotes reportados se revisarán otra vez. El material sigue apartado.`
    });
    if (r) await actuar('/incidencia/resolver', { confirmar: true }, { texto: 'Eliminando la IF…', ...NS, exito: 'Regresó a revisión' });
  },
  'descartar-problema': async () => {
    const r = await pedir({ titulo: 'No hay problema', boton: 'Continuar', texto: `${state.t.if_tranid} sigue como está y la transferencia puede avanzar.`, campos: [comentario()] });
    if (r) await actuar('/incidencia/resolver', { confirmar: false, ...r }, { exito: 'La transferencia continúa' });
  },
  cancelar: async () => {
    const r = await pedir({
      titulo: 'Cancelar transferencia', boton: 'Cancelar transferencia', peligro: true, campos: [MOTIVO],
      texto: state.t.to_tranid ? `Se cerrará ${state.t.to_tranid} y se liberará el material. No se puede deshacer.` : 'No se puede deshacer.'
    });
    if (r) await actuar('/cancelar', r, { texto: 'Cancelando…', netsuite: Boolean(state.t.to_id), exito: 'Transferencia cancelada' });
  }
};

function navegar() {
  cerrarDialogo();
  const ruta = location.hash.slice(1);
  if (/^\d+$/.test(ruta)) return abrirDetalle(Number(ruta));
  state.t = null;
  state.rev = null;
  mostrarLector(false);
  $('vistaExtra').innerHTML = '';
  return ruta === 'nueva' ? abrirNueva() : abrirLista();
}

// =================== INICIO ===================
document.addEventListener('DOMContentLoaded', () => {
  let user = null;
  try { user = JSON.parse(sessionStorage.getItem('currentUser')); } catch (e) { /* sesión dañada: vuelve al login */ }
  state.rol = String(user?.rol || '').toLowerCase().trim();
  if (!sessionStorage.getItem('authToken') || !ROLES[state.rol]) { window.location.href = 'index.html'; return; }
  if (state.rol === 'admin') state.tab = 'abiertas';

  $('currentUserName').textContent = user.nombre || user.email || 'Usuario';
  $('currentUserLocation').textContent = user.ubicacion?.nombre || '—';
  $('currentUserRole').textContent = ROLES[state.rol];
  $('mainApp').style.display = 'flex';

  document.addEventListener('click', e => {
    const b = e.target.closest('[data-accion]');
    if (b && !b.disabled) ACCIONES[b.dataset.accion](b.dataset.id, b);
    if (e.target.closest('[data-dialogo="cerrar"]')) cerrarDialogo();
  });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') cerrarDialogo(); });
  $('dialogoForm').addEventListener('submit', enviarDialogo);

  $('vista').addEventListener('input', e => {
    const d = e.target.dataset;
    if (d.nueva && d.nueva !== 'origen_id') state.nueva[d.nueva] = e.target.value;
    if (d.campo) { state.nueva.lineas[state.nueva.activa][d.campo] = e.target.value; refrescarNueva(); }
    if (d.loteM2) { state.nueva.lineas[state.nueva.activa].lotes.set(d.loteM2, e.target.value); refrescarNueva(); }
    if (e.target.id === 'buscarLoteNueva') { state.nueva.texto = e.target.value; pintarLotesNueva(); }
    if (e.target.id === 'buscarTransferencia') { state.lista.texto = e.target.value; pintarFilas(); }
    if (e.target.id === 'nMaterial') mostrarArticulos();
  });
  $('vista').addEventListener('focusin', e => { if (e.target.id === 'nMaterial') mostrarArticulos(); });
  $('vista').addEventListener('focusout', e => { if (e.target.id === 'nMaterial') ocultarArticulos(); });
  $('vista').addEventListener('keydown', e => { if (e.target.id === 'nMaterial') teclaArticulos(e); });
  // Tocar o desplazar la lista no debe quitarle el foco al buscador
  $('vista').addEventListener('mousedown', e => { if (e.target.closest('#nArticulos')) e.preventDefault(); });
  $('vista').addEventListener('click', e => {
    const articulo = e.target.closest('[data-articulo]');
    if (articulo) agregarMaterial(articulo.dataset.articulo);
    else if (e.target.id === 'nMaterial') mostrarArticulos();
  });
  $('vista').addEventListener('change', e => { if (e.target.id === 'nOrigen') cambiarOrigen(e.target.value); });
  $('vistaExtra').addEventListener('input', e => {
    if (e.target.id === 'buscarLote') { state.filtro.texto = e.target.value; pintarLotes(); }
    if (e.target.id === 'rPlacas') state.rev.placas = e.target.value;
    if (e.target.id === 'rOtro') state.rev.otro = e.target.value;
    if (e.target.id === 'filtroArticulo') { state.filtro.linea = e.target.value; pintarLotes(); }
    escribirCantidad(e.target);
  });

  window.addEventListener('hashchange', navegar);
  setInterval(() => { if (!location.hash.slice(1) && !document.hidden && !resolverDialogo && !$('ocupado').classList.contains('active')) abrirLista({ silencioso: true }); }, 60000);
  navegar();
});
