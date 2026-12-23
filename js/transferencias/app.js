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
  por_aprobar: ['Por aprobar', 'pendiente'],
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
  revision_cerrada: 'Revisión cerrada', revision_devuelta: 'Devuelta a revisión',
  if_creada: 'IF creada', en_riel: 'Material en riel', enviada: 'Transferencia enviada', incidencia: 'Incidencia',
  cancelada: 'Transferencia cancelada', operacion_fallida: 'Falló la operación en NetSuite'
};
const CAMBIOS = { sustituir: 'Cambiar lote', agregar: 'Agregar lote', quitar: 'Quitar lote', ajustar: 'Reducir m²' };

/** "SKU · NOMBRE COMPLETO". Algunos nombres de NetSuite ya empiezan con el SKU: no se repite. */
const articulo = ({ sku, descripcion }) => {
  const nombre = String(descripcion || '').trim();
  const limpio = nombre.toUpperCase().startsWith(`${sku.toUpperCase()} `) ? nombre.slice(sku.length).trim() : nombre;
  return limpio ? `${sku} · ${limpio}` : sku;
};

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
  nueva: null
};
const es = (...roles) => roles.includes(state.rol) || state.rol === 'admin';
const esSupply = () => es('supply_chain');
const esJefe = () => es('jefe_almacen');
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
    await abrirDetalle(id, { conservarCarrito: !bien });
  }, netsuite);
  return bien;
}

// =================== LISTA ===================
const TABS = [['pendientes', 'Por atender'], ['abiertas', 'Abiertas'], ['enviada', 'Enviadas'], ['cancelada', 'Canceladas']];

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
  const tabs = TABS.filter(([id]) => id !== 'pendientes' || state.rol !== 'admin');
  const cuenta = { pendientes, abiertas: transferencias.length };
  const filas = otras ? otras.transferencias
    : state.tab === 'pendientes' ? transferencias.filter(t => t.pendiente_de.includes(state.rol)) : transferencias;
  // Lo detenido va primero
  filas.sort((a, b) => b.sin_avance - a.sin_avance);
  const vacio = state.tab === 'pendientes' ? 'No tienes transferencias por atender.' : 'No hay transferencias aquí.';

  $('vista').innerHTML = `
    <div class="tr-barra">
      <div class="casos-tabs" role="tablist">${tabs.map(([id, nombre]) => `
        <button class="casos-tab${id === state.tab ? ' active' : ''}" role="tab" aria-selected="${id === state.tab}" data-accion="tab" data-id="${id}">${nombre}${cuenta[id] !== undefined ? `<span class="tab-count">${cuenta[id]}</span>` : ''}</button>`).join('')}
      </div>
      ${esSupply() && activa ? '<a class="btn btn-primary" href="#nueva" style="text-decoration:none">+ Nueva solicitud</a>' : ''}
    </div>
    ${activa ? '' : '<div class="tr-aviso alerta">El módulo está desactivado: no se pueden crear transferencias, pero sí terminar o cancelar las abiertas.</div>'}
    ${filas.length ? filas.map(itemHTML).join('') : `<div class="empty-state">${vacio}</div>`}`;
}

function itemHTML(t) {
  const espera = t.pendiente_de.map(r => ROLES[r]).join(' o ');
  return `<a class="tr-card tr-item" href="#${t.id}">
    <div>
      <span class="tr-folio">${esc(t.folio)}</span> <span class="tr-sub">${esc([t.to_tranid, t.if_tranid].filter(Boolean).join(' · '))}</span>
      <div class="tr-ruta">${esc(t.origen_nombre)} → ${esc(t.destino_nombre)}</div>
      ${t.lineas.map(l => `<div class="tr-articulo">${esc(articulo(l))} <span class="tr-sub">${m2(l.m2_solicitados)}</span></div>`).join('')}
    </div>
    <div class="tr-derecha">
      ${badge(t.estado)}
      ${t.operacion ? '<span class="caso-badge rechazado">NetSuite pendiente</span>' : ''}
      ${t.sin_avance ? '<span class="caso-badge rechazado">Sin avance</span>' : ''}
      <span class="tr-sub">${espera ? `Espera a ${esc(espera)} · ` : ''}${fecha(t.ultimo_avance_at)}</span>
    </div></a>`;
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
  state.nueva = { solicitado_por: '', origen_id: '', destino_id: '', notas: '', lineas: [], existencias: [] };
  pintarNueva();
}

function pintarNueva() {
  const n = state.nueva;
  const opciones = sel => `<option value="">Elige…</option>${state.catalogos.ubicaciones
    .map(u => `<option value="${esc(u.id)}"${u.id === sel ? ' selected' : ''}>${esc(u.nombre)}</option>`).join('')}`;
  $('vista').innerHTML = `
    <div class="tr-barra"><a class="tr-volver" href="#">← Transferencias</a></div>
    <div class="tr-card">
      <h2>Nueva solicitud</h2>
      <div class="tr-campos">
        <div class="form-field"><label for="nOrigen">Origen <span class="req">*</span></label><select id="nOrigen" data-nueva="origen_id">${opciones(n.origen_id)}</select></div>
        <div class="form-field"><label for="nDestino">Destino <span class="req">*</span></label><select id="nDestino" data-nueva="destino_id">${opciones(n.destino_id)}</select></div>
        <div class="form-field"><label for="nQuien">Quién la pidió <span class="req">*</span></label><input id="nQuien" type="text" data-nueva="solicitado_por" value="${esc(n.solicitado_por)}" /></div>
        <div class="form-field"><label for="nNotas">Notas</label><input id="nNotas" type="text" data-nueva="notas" value="${esc(n.notas)}" /></div>
      </div>
    </div>
    ${n.lineas.map(lineaNuevaHTML).join('')}
    <div class="tr-card">
      <div class="form-field">
        <label for="nMaterial">Agregar artículo</label>
        <div class="tr-buscador">
          <input id="nMaterial" type="text" role="combobox" autocomplete="off" aria-expanded="false" aria-controls="nArticulos" aria-autocomplete="list"
            ${n.existencias.length ? 'placeholder="Busca por SKU o nombre"' : 'disabled placeholder="Primero elige el origen"'} />
          <ul id="nArticulos" class="tr-articulos" role="listbox" aria-label="Artículos disponibles" hidden></ul>
        </div>
        <div class="form-hint">Solo aparecen artículos con m² disponibles en el origen (lo apartado o comprometido no cuenta).</div>
      </div>
    </div>
    <div class="tr-acciones"><button class="btn btn-primary" data-accion="crear" ${n.lineas.length ? '' : 'disabled'}>Crear solicitud</button></div>`;
}

const articuloNuevo = sku => articulo(state.nueva.existencias.find(x => x.sku === sku));
const disponibleNueva = sku => suma(state.nueva.existencias.filter(x => x.sku === sku).map(x => x.disponible));

function lineaNuevaHTML(l, i) {
  const lotes = state.nueva.existencias.filter(x => x.sku === l.sku);
  const disponible = disponibleNueva(l.sku);
  return `<div class="tr-card">
    <div class="tr-linea-head">
      <div><span class="tr-sku">${esc(articuloNuevo(l.sku))}</span><div class="tr-sub">${m2(disponible)} disponibles</div></div>
      <button class="btn btn-ghost chico" data-accion="quitar-material" data-id="${i}">Quitar</button>
    </div>
    <div class="tr-campos" style="margin-top:12px">
      <div class="form-field"><label for="nM2_${i}">Meta en m² <span class="req">*</span></label><input id="nM2_${i}" type="number" min="0" max="${disponible}" step="any" inputmode="decimal" data-linea="${i}" data-campo="m2" value="${esc(l.m2)}" /></div>
      <div class="form-field"><label for="nVar_${i}">Porcentaje de variación (±) <span class="req">*</span></label><input id="nVar_${i}" type="number" min="0" max="100" step="any" inputmode="decimal" data-linea="${i}" data-campo="variacion_pct" value="${esc(l.variacion_pct)}" /></div>
    </div>
    <details ${l.lotes.size ? 'open' : ''}>
      <summary class="tr-sub" style="cursor:pointer;padding:8px 0">Sugerir lotes (opcional) · ${lotes.length} disponibles</summary>
      <ul class="tr-lotes lista">${lotes.map(x => loteElegibleHTML(x, l.lotes, `data-sugerido="${i}"`)).join('')}</ul>
    </details></div>`;
}

/** Renglón con casilla y m² para sugerir un lote. */
function loteElegibleHTML(x, elegidos, atributo) {
  const puesto = elegidos.has(x.loteId);
  return `<li class="tr-lote">
    <label><input type="checkbox" ${atributo} data-lote="${esc(x.loteId)}" ${puesto ? 'checked' : ''} />
      <span><span class="nombre">${esc(x.lote)}</span><br><span class="tr-sub">${m2(x.disponible)} disponibles</span></span></label>
    <input class="tr-num" type="number" min="0" step="any" inputmode="decimal" aria-label="m² de ${esc(x.lote)}" ${atributo} data-lote-m2="${esc(x.loteId)}"
      value="${esc(puesto ? elegidos.get(x.loteId) : x.disponible)}" ${puesto ? '' : 'disabled'} /></li>`;
}

async function cambiarOrigen(id) {
  const n = state.nueva;
  Object.assign(n, { origen_id: id, lineas: [], existencias: [] });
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
  pintarNueva();
  $(`nM2_${n.lineas.length - 1}`).focus();
}

async function crear() {
  const n = state.nueva;
  if (!n.origen_id || !n.destino_id || !n.solicitado_por.trim()) return showToast('Completa origen, destino y quién la pidió', 'error');
  if (n.origen_id === n.destino_id) return showToast('El origen y el destino deben ser distintos', 'error');
  const sinM2 = n.lineas.find(l => !(Number(l.m2) > 0));
  if (sinM2) return showToast(`Escribe la meta en m² de ${articuloNuevo(sinM2.sku)}`, 'error');
  const sinPct = n.lineas.find(l => l.variacion_pct === '' || !(l.variacion_pct >= 0 && l.variacion_pct <= 100));
  if (sinPct) return showToast(`Escribe el porcentaje de ${articuloNuevo(sinPct.sku)}, de 0 a 100`, 'error');
  const demas = n.lineas.find(l => Number(l.m2) > disponibleNueva(l.sku) + 1e-5);
  if (demas) return showToast(`${articuloNuevo(demas.sku)} solo tiene ${m2(disponibleNueva(demas.sku))} disponibles`, 'error');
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
  if (state.t?.id !== id) { $('vista').innerHTML = '<div class="loading-inline">Cargando transferencia…</div>'; $('vistaExtra').innerHTML = ''; }
  try {
    const t = await api(`/${id}`);
    if (mio !== turno) return;
    state.t = t;
    if (!conservarCarrito) { state.carrito = new Map(); state.disponibles = null; state.filtro = { texto: '', linea: '' }; }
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
  $('vista').innerHTML = `
    <div class="tr-barra"><a class="tr-volver" href="#">← Transferencias</a></div>
    ${encabezadoHTML(t)}${avisosHTML(t)}
    ${libre ? accionesHTML(t) : ''}`;
  $('vistaExtra').innerHTML = `
    ${pendientesDe(t).map(c => cambioHTML(t, c)).join('')}
    ${armando ? armarHTML(t) : t.lineas.map(l => lineaHTML(t, l)).join('')}
    ${historialHTML(t)}`;
  document.querySelector('.tr-main').classList.toggle('tr-ancho', armando);
  if (armando) { pintarLotes(); pintarCarrito(); }
  mostrarLector(revisando);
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
          Reintentar no duplica la TO ni la IF.<br><button class="btn btn-primary" data-accion="reintentar">Reintentar</button></div>`
      : `<div class="tr-aviso alerta">NetSuite está procesando un cambio (${que}). <button class="btn btn-ghost chico" data-accion="recargar">Actualizar</button></div>`;
  }
  if (t.sin_avance) html += '<div class="tr-aviso error">Esta transferencia no ha avanzado y mantiene material comprometido.</div>';
  if (t.estado === 'por_autorizar') {
    const cual = sku => articulo(t.lineas.find(l => l.sku === sku));
    html += `<div class="tr-aviso alerta"><b>Supply Chain debe autorizar el carrito.</b> El material ya está apartado.<ul>${t.motivos_autorizacion.map(m => `<li>${esc(
      m.tipo === 'cantidad' ? `${cual(m.sku)}: se apartaron ${m2(m.apartado)} de ${m2(m.solicitado)}` : `${cual(m.sku)}: no se usó el lote sugerido ${m.lotes.join(', ')}`)}</li>`).join('')}</ul></div>`;
  }
  // Por qué regresó: el último evento que no es un intento contra NetSuite
  const ultimo = t.eventos.filter(e => !e.evento.startsWith('operacion_')).at(-1);
  if (['carrito_devuelto', 'revision_devuelta', 'incidencia'].includes(ultimo?.evento)) {
    html += `<div class="tr-aviso alerta"><b>${EVENTOS[ultimo.evento]}:</b> ${esc(ultimo.datos.comentario || ultimo.datos.motivo)}</div>`;
  }
  return html;
}

function accionesHTML(t) {
  const b = (accion, texto, clase = 'btn-primary') => `<button class="btn ${clase}" data-accion="${accion}">${texto}</button>`;
  const botones = [];
  if (t.estado === 'por_autorizar' && esSupply()) botones.push(b('autorizar', 'Autorizar carrito'), b('devolver-carrito', 'Devolver al Jefe', 'btn-ghost'));
  if (t.estado === 'en_revision' && esAlmacen()) {
    const lotes = lotesDe(t, 'apartado');
    const listos = lotes.filter(x => x.revisado_at).length;
    const puede = listos === lotes.length && !pendientesDe(t).length;
    botones.push(puede ? b('cerrar-revision', 'Terminar revisión')
      : `<b>Revisados ${listos} de ${lotes.length}</b><span class="tr-sub">Escanea una placa de cada lote.</span>`);
  }
  if (t.estado === 'por_aprobar' && esSupply()) botones.push(b('aprobar', 'Aprobar y crear IF'), b('devolver-revision', 'Devolver a revisión', 'btn-ghost'));
  if (t.estado === 'preparada' && esAlmacen()) botones.push(b('en-riel', 'En riel'));
  if (t.estado === 'en_riel' && esAlmacen()) {
    botones.push(`<a class="btn btn-primary" href="index.html">Ir al escáner</a><span class="tr-sub">Para la salida, elige ${esc(t.if_tranid)} y escanea todas las placas.</span>`);
  }
  if (['preparada', 'en_riel'].includes(t.estado)) botones.push(b('incidencia', 'Reportar problema', 'btn-ghost'));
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
  const reportar = t.estado === 'en_revision' && !t.operacion && esAlmacen() && x.estado === 'apartado' && !cambio;
  return `<li class="tr-lote"><span class="nombre">${esc(x.lote)}</span> ${marcas}
    <span class="fin"><span class="tr-m2">${m2(x.m2)}</span>
    ${reportar ? `<button class="btn btn-ghost chico" data-accion="reportar" data-id="${x.id}" aria-label="Reportar diferencia en ${esc(x.lote)}">Reportar</button>` : ''}</span></li>`;
}

function cambioHTML(t, c) {
  const original = t.lineas.flatMap(l => l.lotes).find(x => x.id === c.original_id);
  const linea = t.lineas.find(l => l.id === c.linea_id);
  const que = {
    sustituir: () => `${original.lote} (${m2(original.m2)}) → ${c.nuevo_lote} (${m2(c.m2)})`,
    agregar: () => `${c.nuevo_lote} (${m2(c.m2)})`,
    quitar: () => `${original.lote} (${m2(original.m2)})`,
    ajustar: () => `${original.lote}: ${m2(original.m2)} → ${m2(c.m2)}`
  }[c.tipo]();
  const puede = !t.operacion && (esSupply() || (state.rol === 'jefe_almacen' && c.decide === 'jefe_almacen'));
  return `<div class="tr-aviso alerta"><b>${CAMBIOS[c.tipo]} · ${esc(articulo(linea))}</b><br>${esc(que)}<br>Motivo: ${esc(c.motivo)}
    ${c.nuevo_lote_id ? `<br>El lote nuevo ya está apartado${original ? ' junto con el original' : ''} mientras se decide.` : ''}
    <br>${puede ? `<button class="btn btn-primary" data-accion="aprobar-cambio" data-id="${c.id}">Aprobar</button>
      <button class="btn btn-ghost" data-accion="rechazar-cambio" data-id="${c.id}">Rechazar</button>` : `Lo decide ${esc(ROLES[c.decide])}.`}</div>`;
}

function historialHTML(t) {
  const eventos = t.eventos.filter(e => e.evento !== 'operacion_iniciada').reverse();
  return `<details class="tr-card"><summary style="cursor:pointer;font-weight:700">Historial (${eventos.length})</summary>
    <ul class="timeline" style="margin-top:14px">${eventos.map(e => {
      const d = e.datos;
      const lotes = (d.cambios || []).map(c => c.nuevo_lote).filter(Boolean)
        .concat(e.evento === 'lote_revisado' ? (d.lotes_antes || []).map(x => `${x.lote}: ${d.lotes[0].placas} placas`) : [])
        .concat(e.evento === 'material_apartado' ? d.lotes.filter(x => x.estado === 'apartado')
          .map(x => `${x.lote || d.lotes_antes?.find(a => a.id === x.id)?.lote} (${m2(x.m2)})`) : []);
      const nota = [e.evento === 'cambio_propuesto' ? CAMBIOS[d.cambios[0].tipo] : '', lotes.join(', '), d.motivo || d.cambios?.[0]?.motivo, d.comentario || d.cambios?.[0]?.comentario, d.error].filter(Boolean).join(' · ');
      return `<li class="timeline-item"><div class="timeline-head"><span class="timeline-title">${esc(EVENTOS[e.evento] || e.evento)}</span>
        <span class="timeline-date">${fecha(e.created_at)}</span><span class="timeline-actor">${esc(e.actor?.nombre_completo)}</span></div>
        ${nota ? `<div class="timeline-comment">${esc(nota)}</div>` : ''}</li>`;
    }).join('')}</ul></details>`;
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
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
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
        <td class="num">${m2(x.disponible)}</td>
        <td class="num"><button class="btn-agregar${puesto ? ' agregado' : ''}" data-accion="agregar-lote" data-id="${esc(x.loteId)}" ${puesto ? 'disabled' : ''}
          aria-label="${puesto ? 'Agregado' : 'Agregar'} ${esc(x.lote)}">${puesto ? '✓ Agregado' : '+ Agregar'}</button></td></tr>`;
    }).join('') : `<tr><td colspan="6"><div class="empty-state">${palabras.length ? 'Sin resultados. Ajusta la búsqueda.' : 'No hay lotes disponibles de lo solicitado.'}</div></td></tr>`);
}

/** Cada artículo con su meta y sus lotes; los m² de un lote se pueden bajar aquí. */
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
        <div class="cart-item-qty"><input class="tr-num" type="number" min="0" max="${x.disponible}" step="any" inputmode="decimal" aria-label="m² de ${esc(x.lote)}"
          data-carrito data-lote-m2="${esc(x.loteId)}" value="${esc(state.carrito.get(x.loteId))}" /><span class="qty-max">Máx ${m2(x.disponible)}</span></div></div>`).join('')}</div>`;
  }).join('') + (state.carrito.size ? '' : '<div class="cart-empty">Agrega lotes desde los resultados</div>');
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

/** Agrega el lote completo, lo quita, o vacía el carrito si no se indica cuál. */
function cambiarCarrito(id, agregar) {
  if (agregar) state.carrito.set(id, state.disponibles.find(x => x.loteId === id).disponible);
  else if (id) state.carrito.delete(id);
  else state.carrito.clear();
  pintarLotes();
  pintarCarrito();
  // El botón que se presionó ya no sirve: el foco pasa al siguiente lote por agregar
  const botones = [...document.querySelectorAll('.btn-agregar')];
  const desde = Math.max(0, botones.findIndex(b => b.dataset.id === id));
  (botones.slice(desde).find(b => !b.disabled) || $('buscarLote')).focus({ preventScroll: true });
}

/** Casilla o m² de un lote sugerido por Supply Chain. */
function elegirLote(input, elegidos) {
  const campo = input.closest('.tr-lote').querySelector('.tr-num');
  const id = campo.dataset.loteM2;
  if (input.type === 'checkbox') {
    campo.disabled = !input.checked;
    if (input.checked) elegidos.set(id, campo.value); else elegidos.delete(id);
  } else {
    elegidos.set(id, input.value);
  }
}

async function confirmar() {
  const lotes = [...state.carrito].map(([loteId, v]) => ({ loteId, m2: Number(v) }));
  if (lotes.some(x => !(x.m2 > 0))) return showToast('Hay un lote sin m²', 'error');
  const demas = state.disponibles.find(x => Number(state.carrito.get(x.loteId)) > x.disponible + 1e-5);
  if (demas) return showToast(`${demas.lote} solo tiene ${m2(demas.disponible)} disponibles`, 'error');
  const fuera = state.t.lineas.filter(l => Math.abs(totalCarrito(l) - l.m2_solicitados) > l.m2_solicitados * l.variacion_pct / 100 + 1e-5);
  const omitidos = lotesDe(state.t, 'sugerido', 'apartado').filter(x => x.es_sugerido && !state.carrito.has(x.lote_id));
  const ok = await pedir({
    titulo: 'Confirmar carrito', boton: 'Confirmar y apartar',
    texto: (lotes.length === 1 ? 'Se apartará 1 lote en la TO.' : `Se apartarán ${lotes.length} lotes en la TO.`) +
      (fuera.length ? ` ${fuera.map(articulo).join(', ')} queda fuera de la variación: Supply Chain tendrá que autorizarlo.` : '') +
      (omitidos.length ? ` No añadiste lo sugerido (${omitidos.map(x => x.lote).join(', ')}): también lo autoriza Supply Chain.` : '')
  });
  if (ok) await actuar('/confirmar', { lotes }, { texto: 'Apartando material…', netsuite: true, exito: 'Material apartado' });
}

// =================== REVISIÓN FÍSICA ===================
function mostrarLector(si) {
  const lector = $('lector');
  if (!si && !lector.hidden && window.getScannerState().cameraActive) window.setScanSource('pistola');
  lector.hidden = !si;
  // Fuera de la revisión la pistola no debe interceptar el teclado
  if (si) window.startScanner(); else window.stopScanner();
}

/** js/scanner.js entrega aquí cada QR leído: { sku, lote }. */
window.addRecord = async function (qr) {
  const { t } = state;
  if (!t || $('lector').hidden || resolverDialogo) return;
  const lote = normalizarLote(qr.lote);
  const x = lotesDe(t, 'apartado').find(l => normalizarLote(l.lote) === lote);

  if (x) {
    if (pendientesDe(t).some(c => c.original_id === x.id)) return showToast(`${x.lote} tiene un cambio por decidir`, 'error');
    const r = await pedir({
      titulo: x.lote, boton: 'Guardar revisión', texto: `${articulo(x.linea)}: ${m2(x.m2)} en la transferencia. Si no coincide, ciérralo y usa "Reportar".`,
      campos: [{ nombre: 'placas', etiqueta: '¿Cuántas placas hay?', tipo: 'entero', valor: x.placas }]
    });
    if (r) await actuar(`/lotes/${x.id}/revisar`, { lote_escaneado: qr.lote, placas: r.placas }, { exito: `${x.lote} revisado` });
    return;
  }
  if (lotesDe(t, 'propuesto').some(l => normalizarLote(l.lote) === lote)) return showToast('Ese lote ya está propuesto', 'info');

  const linea = t.lineas.find(l => l.sku.toUpperCase() === String(qr.sku).toUpperCase());
  if (!linea) return showToast(`${qr.sku} no está en esta transferencia`, 'error');
  const cambiables = linea.lotes.filter(l => l.estado === 'apartado' && !pendientesDe(t).some(c => c.original_id === l.id));
  const r = await pedir({
    titulo: `${qr.lote} no está en la transferencia`, boton: 'Proponer', texto: `${articulo(linea)}. Puedes proponerlo. Quedará apartado mientras se decide.`,
    campos: [
      { nombre: 'original', etiqueta: '¿Qué quieres hacer?', tipo: 'opciones', opciones: [
        ...cambiables.map(l => ({ valor: l.id, texto: `Usarlo en lugar de ${l.lote} (${m2(l.m2)})` })), { valor: 'agregar', texto: 'Agregarlo' }] },
      { nombre: 'm2', etiqueta: 'm² que se llevarán', tipo: 'numero', valor: cambiables[0]?.m2 },
      { nombre: 'placas', etiqueta: '¿Cuántas placas hay?', tipo: 'entero' }, MOTIVO]
  });
  if (!r) return;
  const destino = r.original === 'agregar' ? { tipo: 'agregar', linea_id: linea.id } : { tipo: 'sustituir', original_id: Number(r.original) };
  await actuar('/cambios', { ...destino, lote_escaneado: qr.lote, m2: r.m2, placas: r.placas, motivo: r.motivo },
    { texto: 'Apartando el lote propuesto…', netsuite: true, exito: 'Cambio propuesto' });
};

async function reportar(id) {
  const x = lotesDe(state.t, 'apartado').find(l => l.id === id);
  const que = await pedir({
    titulo: `Reportar ${x.lote}`, boton: 'Continuar', texto: `${articulo(x.linea)}. Para cambiarlo por otro lote, cierra este aviso y escanea el lote nuevo.`,
    campos: [{ nombre: 'tipo', etiqueta: '¿Qué pasa?', tipo: 'opciones', opciones: [
      { valor: 'ajustar', texto: 'Hay menos m² de los que dice' }, { valor: 'quitar', texto: 'No está o no se puede llevar' }] }]
  });
  if (!que) return;
  const r = await pedir({
    titulo: `${CAMBIOS[que.tipo]}: ${x.lote}`, boton: 'Proponer',
    campos: que.tipo === 'quitar' ? [MOTIVO] : [
      { nombre: 'm2', etiqueta: 'm² reales', tipo: 'numero', ayuda: `Debe ser menor que ${m2(x.m2)}` },
      { nombre: 'placas', etiqueta: '¿Cuántas placas hay?', tipo: 'entero' }, MOTIVO]
  });
  if (r) await actuar('/cambios', { tipo: que.tipo, original_id: id, ...r }, { exito: 'Cambio propuesto' });
}

// =================== ACCIONES ===================
const NS = { netsuite: true };
const ACCIONES = {
  tab: id => { state.tab = id; abrirLista(); },
  recargar: () => navegar(),
  crear,
  'quitar-material': i => { state.nueva.lineas.splice(Number(i), 1); pintarNueva(); },
  'agregar-lote': id => cambiarCarrito(id, true),
  'quitar-lote': id => cambiarCarrito(id, false),
  'vaciar-carrito': () => cambiarCarrito(),
  confirmar,
  reportar: id => reportar(Number(id)),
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
    const conCambios = state.t.requiere_aprobacion;
    const r = await pedir({
      titulo: 'Terminar revisión', boton: 'Terminar',
      texto: conCambios ? 'Hubo cambios: Supply Chain dará la aprobación final.' : 'No hubo cambios: se creará la IF.'
    });
    if (r) await actuar('/cerrar-revision', {}, { texto: conCambios ? 'Guardando…' : 'Creando la IF…', netsuite: !conCambios, exito: 'Revisión terminada' });
  },
  aprobar: async () => {
    const r = await pedir({ titulo: 'Aprobar y crear IF', boton: 'Aprobar', campos: [comentario(true)] });
    if (r) await actuar('/aprobar', { aprobar: true, ...r }, { texto: 'Creando la IF…', ...NS, exito: 'IF creada' });
  },
  'devolver-revision': async () => {
    const r = await pedir({ titulo: 'Devolver a revisión', boton: 'Devolver', campos: [comentario()] });
    if (r) await actuar('/aprobar', { aprobar: false, ...r }, { exito: 'Devuelta a revisión' });
  },
  'en-riel': async () => {
    const r = await pedir({ titulo: 'Material en riel', boton: 'Está en riel', texto: `${state.t.if_tranid} aparecerá en el escáner para la salida.` });
    if (r) await actuar('/en-riel', {}, { texto: 'Actualizando la IF…', ...NS, exito: 'Lista para escanear la salida' });
  },
  incidencia: async () => {
    const r = await pedir({
      titulo: 'Reportar problema', boton: 'Regresar a revisión', peligro: true,
      texto: `Se eliminará ${state.t.if_tranid} y los lotes que marques se revisarán otra vez. El material sigue apartado.`,
      campos: [{ nombre: 'lotes', etiqueta: 'Lotes con problema', tipo: 'casillas', opciones: lotesDe(state.t, 'apartado').map(x => ({ valor: x.id, texto: x.lote })) }, MOTIVO]
    });
    if (r) await actuar('/incidencia', { motivo: r.motivo, lotes: r.lotes.map(Number) }, { texto: 'Eliminando la IF…', ...NS, exito: 'Regresó a revisión' });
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
  mostrarLector(false);
  $('vistaExtra').innerHTML = '';
  document.querySelector('.tr-main').classList.remove('tr-ancho');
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
    if (b && !b.disabled) ACCIONES[b.dataset.accion](b.dataset.id);
    if (e.target.closest('[data-dialogo="cerrar"]')) cerrarDialogo();
  });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') cerrarDialogo(); });
  $('dialogoForm').addEventListener('submit', enviarDialogo);

  $('vista').addEventListener('input', e => {
    const d = e.target.dataset;
    if (d.nueva && d.nueva !== 'origen_id') state.nueva[d.nueva] = e.target.value;
    if (d.campo) state.nueva.lineas[d.linea][d.campo] = e.target.value;
    if (d.sugerido !== undefined) elegirLote(e.target, state.nueva.lineas[d.sugerido].lotes);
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
    if (e.target.id === 'filtroArticulo') { state.filtro.linea = e.target.value; pintarLotes(); }
    if (e.target.dataset.carrito === undefined) return;
    state.carrito.set(e.target.dataset.loteM2, e.target.value);
    refrescarCarrito();
  });

  window.addEventListener('hashchange', navegar);
  setInterval(() => { if (!location.hash.slice(1) && !document.hidden) abrirLista({ silencioso: true }); }, 60000);
  navegar();
});
