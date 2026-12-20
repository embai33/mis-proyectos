/* Mis proyectos — PWA personal de seguimiento de proyectos
 * Datos: Supabase (sincronización) + caché local (funciona sin conexión).
 * Cada cambio se aplica primero en local y se encola; la cola se envía cuando hay red.
 */
(() => {
'use strict';

const CFG = window.APP_CONFIG;
const sb = window.supabase.createClient(CFG.supabaseUrl, CFG.supabaseKey, {
  auth: { persistSession: true, autoRefreshToken: true, storageKey: 'sp-auth' }
});

const TABLES = ['areas', 'projects', 'project_log', 'inbox', 'reviews'];
const CACHE_KEY = 'sp_cache_v1';
const OUTBOX_KEY = 'sp_outbox_v1';
const SYNC_KEY = 'sp_lastsync_v1';
const DEFAULT_AREAS = [
  { name: 'IA', color: '#8e44ad' },
  { name: 'Hospital', color: '#16a085' },
  { name: 'Docencia', color: '#d35400' },
  { name: 'Otros', color: '#7f8c8d' }
];
const STATUS = {
  activo: { label: 'Activo', badge: 'badge-green' },
  en_pausa: { label: 'En pausa', badge: 'badge-orange' },
  cerrado: { label: 'Cerrado', badge: 'badge-grey' }
};
const REVIEW_DAYS = 7;

// ── Estado ─────────────────────────────────────────────────────────
let user = null;
let db = loadJSON(CACHE_KEY, null) || emptyDb();
let outbox = loadJSON(OUTBOX_KEY, []);
let lastSync = loadJSON(SYNC_KEY, {});
let syncing = false;
let syncError = null;
let view = 'hoy';
let detailId = null;
let filters = { q: '', area: '', status: 'activo' };
let review = null; // { ids:[], i:0, changes:{} }

function emptyDb() { const o = {}; TABLES.forEach(t => o[t] = {}); return o; }
function loadJSON(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } }
function saveLocal() {
  localStorage.setItem(CACHE_KEY, JSON.stringify(db));
  localStorage.setItem(OUTBOX_KEY, JSON.stringify(outbox));
  localStorage.setItem(SYNC_KEY, JSON.stringify(lastSync));
}
function uuid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const r = crypto.getRandomValues(new Uint8Array(1))[0] % 16;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}
const nowISO = () => new Date().toISOString();
const rows = t => Object.values(db[t]).filter(r => !r.deleted);

// ── Utilidades de fecha y texto ────────────────────────────────────
function todayStr() { const d = new Date(); return ymd(d); }
function ymd(d) { return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }
function addDays(s, n) { const d = new Date(s + 'T12:00:00'); d.setDate(d.getDate() + n); return ymd(d); }
function fmtDate(s) {
  if (!s) return '';
  const d = new Date(s.length === 10 ? s + 'T12:00:00' : s);
  return d.toLocaleDateString('es-ES', { weekday: 'short', day: 'numeric', month: 'short' });
}
function fmtDateTime(s) {
  return new Date(s).toLocaleString('es-ES', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}
function daysSince(iso) { return iso ? Math.floor((Date.now() - new Date(iso).getTime()) / 86400000) : Infinity; }
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function safeUrl(u) {
  try { const x = new URL(u); return ['http:', 'https:', 'mailto:'].includes(x.protocol) ? x.href : null; } catch { return null; }
}
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.add('hidden'), 2600);
}

// ── Escritura local + cola ─────────────────────────────────────────
function put(table, row) {
  const prev = db[table][row.id] || {};
  const full = { ...prev, ...row, updated_at: nowISO() };
  if (!full.created_at) full.created_at = full.updated_at;
  db[table][row.id] = full;
  // Se encola la fila completa (sin user_id: lo pone el servidor)
  const payload = { ...full };
  delete payload.user_id;
  delete payload.updated_at;
  outbox = outbox.filter(o => !(o.table === table && o.row.id === row.id));
  outbox.push({ table, row: payload });
  saveLocal();
  scheduleSync();
  return full;
}
function logEntry(projectId, kind, text) {
  put('project_log', { id: uuid(), project_id: projectId, kind, text, at: nowISO(), deleted: false });
}

// ── Sincronización ─────────────────────────────────────────────────
let syncTimer = null;
function scheduleSync(ms = 800) { clearTimeout(syncTimer); syncTimer = setTimeout(sync, ms); }

async function sync() {
  if (!user || syncing) return;
  if (!navigator.onLine) { syncError = null; renderSync(); return; }
  syncing = true; renderSync();
  try {
    // 1) Enviar cambios pendientes en orden (áreas y proyectos antes que su historial)
    const order = { areas: 0, projects: 1, project_log: 2, inbox: 3, reviews: 4 };
    const pending = [...outbox].sort((a, b) => order[a.table] - order[b.table]);
    for (const op of pending) {
      const { error } = await sb.from(op.table).upsert(op.row, { onConflict: 'id' });
      if (error) throw error;
      outbox = outbox.filter(o => o !== op);
      saveLocal();
    }
    // 2) Traer cambios desde la última sincronización
    for (const t of TABLES) {
      let q = sb.from(t).select('*').order('updated_at', { ascending: true }).limit(1000);
      if (lastSync[t]) q = q.gt('updated_at', lastSync[t]);
      const { data, error } = await q;
      if (error) throw error;
      for (const r of data) {
        const queued = outbox.some(o => o.table === t && o.row.id === r.id);
        if (!queued) db[t][r.id] = r;
        if (!lastSync[t] || r.updated_at > lastSync[t]) lastSync[t] = r.updated_at;
      }
    }
    syncError = null;
    saveLocal();
    await ensureAreas();
  } catch (e) {
    console.warn('Sync', e);
    syncError = e.message || String(e);
  } finally {
    syncing = false;
    renderSync();
    render();
  }
}

async function ensureAreas() {
  // Crea las áreas por defecto la primera vez (solo si el servidor tampoco tiene ninguna)
  if (Object.keys(db.areas).length) return;
  DEFAULT_AREAS.forEach((a, i) => put('areas', { id: uuid(), name: a.name, color: a.color, sort: i, deleted: false }));
}

function renderSync() {
  const el = $('#sync');
  if (!user) { el.textContent = ''; return; }
  if (!navigator.onLine) el.textContent = `⚪ Sin conexión${outbox.length ? ` · ${outbox.length} pendiente(s)` : ''}`;
  else if (syncing) el.textContent = '🔄 Sincronizando…';
  else if (syncError) el.textContent = '🔴 Error de sincronización';
  else if (outbox.length) el.textContent = `🟠 ${outbox.length} pendiente(s)`;
  else el.textContent = '🟢 Sincronizado';
  el.title = syncError || 'Estado de sincronización';
}

// ── Consultas de dominio ───────────────────────────────────────────
const areasSorted = () => rows('areas').sort((a, b) => a.sort - b.sort || a.name.localeCompare(b.name));
const areaOf = p => db.areas[p.area_id];
const projects = () => rows('projects');
const pendingInbox = () => rows('inbox').filter(i => !i.processed).sort((a, b) => a.created_at.localeCompare(b.created_at));
const lastReview = () => rows('reviews').sort((a, b) => b.done_at.localeCompare(a.done_at))[0];
function projectLog(id) { return rows('project_log').filter(l => l.project_id === id).sort((a, b) => b.at.localeCompare(a.at)); }

function areaBadge(p) {
  const a = areaOf(p);
  if (!a || a.deleted) return '<span class="badge badge-grey">Sin área</span>';
  return `<span class="badge badge-area" style="background:${esc(a.color)}">${esc(a.name)}</span>`;
}
function statusBadge(p) { const s = STATUS[p.status]; return `<span class="badge ${s.badge}">${s.label}</span>`; }
function dueBadge(p) {
  if (!p.next_action_due) return '';
  const t = todayStr();
  if (p.next_action_due < t) return `<span class="badge badge-red">Vencida · ${fmtDate(p.next_action_due)}</span>`;
  if (p.next_action_due === t) return '<span class="badge badge-orange">Hoy</span>';
  return `<span class="badge badge-blue">${fmtDate(p.next_action_due)}</span>`;
}
function calendarUrl(p) {
  const d = p.next_action_due || todayStr();
  const start = d.replace(/-/g, '');
  const end = addDays(d, 1).replace(/-/g, '');
  const details = `Proyecto: ${p.title}` + (p.notes ? `\n\n${p.notes.slice(0, 800)}` : '');
  const qs = new URLSearchParams({ action: 'TEMPLATE', text: `${p.next_action} · ${p.title}`, dates: `${start}/${end}`, details });
  return `https://calendar.google.com/calendar/render?${qs}`;
}

// ── Navegación ─────────────────────────────────────────────────────
function go(v, id = null) {
  view = v; detailId = id;
  $$('#tabs button').forEach(b => b.classList.toggle('active', b.dataset.view === (v === 'detalle' ? 'proyectos' : v)));
  render();
  window.scrollTo(0, 0);
}

function render() {
  if (!user) return;
  const n = pendingInbox().length;
  const c = $('#inbox-count');
  c.textContent = n; c.classList.toggle('hidden', !n);
  const main = $('#main');
  if (view === 'hoy') main.innerHTML = viewHoy();
  else if (view === 'proyectos') main.innerHTML = viewProyectos();
  else if (view === 'detalle') main.innerHTML = viewDetalle();
  else if (view === 'bandeja') main.innerHTML = viewBandeja();
  else if (view === 'revision') main.innerHTML = viewRevision();
  bindView();
}

// ── Vista Hoy ──────────────────────────────────────────────────────
function projectCard(p, opts = {}) {
  const a = areaOf(p);
  const color = a && !a.deleted ? a.color : 'var(--azul-claro)';
  return `<div class="card" data-open="${p.id}" style="border-left-color:${esc(color)}">
    <div class="card-head">
      <h3 class="card-title">${p.focus ? '⭐ ' : ''}${esc(p.title)}</h3>
      <span class="spacer"></span>${areaBadge(p)} ${opts.status ? statusBadge(p) : ''}
    </div>
    <div class="next"><b>Próxima acción:</b> ${esc(p.next_action)} ${dueBadge(p)}</div>
    ${opts.actions ? `<div class="card-actions">
      <button class="btn btn-success btn-sm" data-done="${p.id}">✓ Hecha</button>
      <a class="btn btn-secondary btn-sm" href="${calendarUrl(p)}" target="_blank" rel="noopener" data-stop>📅 Calendar</a>
    </div>` : ''}
  </div>`;
}

function viewHoy() {
  const t = todayStr(), week = addDays(t, 7);
  const act = projects().filter(p => p.status === 'activo');
  const byDue = (a, b) => (a.next_action_due || '9999').localeCompare(b.next_action_due || '9999');
  const overdue = act.filter(p => p.next_action_due && p.next_action_due < t).sort(byDue);
  const today = act.filter(p => p.next_action_due === t);
  const focus = act.filter(p => p.focus && !(p.next_action_due && p.next_action_due <= t));
  const soon = act.filter(p => p.next_action_due > t && p.next_action_due <= week && !p.focus).sort(byDue);
  const undated = act.filter(p => !p.next_action_due && !p.focus);
  const inboxN = pendingInbox().length;
  const lr = lastReview();
  const since = daysSince(lr?.done_at);
  let html = `<div class="row" style="margin-bottom:1rem"><h2 class="section-title" style="margin:0">${new Date().toLocaleDateString('es-ES', { weekday: 'long', day: 'numeric', month: 'long' })}</h2></div>`;
  if (inboxN) html += `<div class="msg-info">📥 Tienes ${inboxN} idea(s) sin clasificar en la bandeja.<span class="spacer"></span><button class="btn btn-primary btn-sm" data-go="bandeja">Procesar</button></div>`;
  if (since >= REVIEW_DAYS && projects().length) html += `<div class="msg-warn">🔁 ${lr ? `Hace ${since} días de tu última revisión semanal.` : 'Aún no has hecho ninguna revisión semanal.'}<span class="spacer"></span><button class="btn btn-primary btn-sm" data-go="revision">Revisar ahora</button></div>`;
  if (!projects().length) {
    return html + `<div class="panel empty">Todavía no tienes proyectos.<br><br><button class="btn btn-primary" data-new>＋ Crear el primero</button></div>`;
  }
  const sec = (title, list, cls = '') => list.length ? `<div class="section ${cls}"><h2 class="section-title">${title} <span class="n">${list.length}</span></h2>${list.map(p => projectCard(p, { actions: true })).join('')}</div>` : '';
  const body = sec('🔴 Vencidas', overdue) + sec('📌 Para hoy', today) + sec('⭐ En foco', focus) + sec('🗓️ Próximos 7 días', soon);
  html += body || '<div class="panel empty">Nada urgente para hoy. 👌</div>';
  if (undated.length) html += `<details class="section"><summary class="meta" style="cursor:pointer">Activos sin fecha (${undated.length})</summary><div style="margin-top:.75rem">${undated.map(p => projectCard(p, { actions: true })).join('')}</div></details>`;
  return html;
}

// ── Vista Proyectos ────────────────────────────────────────────────
function viewProyectos() {
  const q = filters.q.trim().toLowerCase();
  let list = projects().filter(p =>
    (!filters.area || p.area_id === filters.area) &&
    (!filters.status || p.status === filters.status) &&
    (!q || (p.title + ' ' + p.next_action + ' ' + p.notes).toLowerCase().includes(q)));
  list.sort((a, b) => (b.focus - a.focus) || (a.next_action_due || '9999').localeCompare(b.next_action_due || '9999') || a.title.localeCompare(b.title));
  const counts = {};
  projects().forEach(p => counts[p.status] = (counts[p.status] || 0) + 1);
  return `<div class="panel">
      <div class="filters-grid">
        <div><label for="f-q">Buscar</label><input id="f-q" type="search" placeholder="Título, acción o notas" value="${esc(filters.q)}"></div>
        <div><label for="f-area">Área</label><select id="f-area"><option value="">Todas</option>${areasSorted().map(a => `<option value="${a.id}" ${filters.area === a.id ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}</select></div>
        <div><label for="f-status">Estado</label><select id="f-status"><option value="">Todos</option>${Object.entries(STATUS).map(([k, s]) => `<option value="${k}" ${filters.status === k ? 'selected' : ''}>${s.label} (${counts[k] || 0})</option>`).join('')}</select></div>
      </div>
      <div class="row" style="margin-top:1rem">
        <button class="btn btn-primary" data-new>＋ Nuevo proyecto</button>
        <button class="btn btn-clear" id="f-clear">Limpiar filtros</button>
        <span class="spacer"></span>
        <span class="meta">${list.length} de ${projects().length} proyectos</span>
      </div>
    </div>
    ${list.length ? list.map(p => projectCard(p, { status: true })).join('') : '<div class="empty">No hay proyectos con estos filtros.</div>'}`;
}

// ── Vista Detalle / edición ────────────────────────────────────────
function viewDetalle() {
  const isNew = !detailId || !db.projects[detailId];
  const p = isNew ? { id: detailId || uuid(), title: viewDetalle.prefill || '', area_id: areasSorted()[0]?.id || '', status: 'activo', next_action: '', next_action_due: '', focus: false, notes: '', links: [] } : db.projects[detailId];
  if (isNew) detailId = p.id;
  const log = isNew ? [] : projectLog(p.id);
  const links = Array.isArray(p.links) ? p.links : [];
  return `<button class="btn btn-clear back" data-go="proyectos">← Volver a proyectos</button>
  <div class="panel">
    ${isNew ? '<h2 class="detail-title">Nuevo proyecto</h2>' : `<div class="row"><h2 class="detail-title" style="margin:0">${esc(p.title)}</h2><span class="spacer"></span>${areaBadge(p)} ${statusBadge(p)}</div><p class="meta" style="margin:.25rem 0 1rem">Creado ${fmtDate(p.created_at)} · Última revisión: ${p.last_reviewed_at ? fmtDate(p.last_reviewed_at) : 'nunca'}</p>`}
    <form id="pform" autocomplete="off">
      <div class="field"><label for="p-title">Título <span class="req">*</span></label><input id="p-title" required maxlength="200" value="${esc(p.title)}"></div>
      <div class="grid2">
        <div class="field"><label for="p-area">Área</label><select id="p-area">${areasSorted().map(a => `<option value="${a.id}" ${p.area_id === a.id ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}</select></div>
        <div class="field"><label for="p-status">Estado</label><select id="p-status">${Object.entries(STATUS).map(([k, s]) => `<option value="${k}" ${p.status === k ? 'selected' : ''}>${s.label}</option>`).join('')}</select></div>
      </div>
      <div class="field"><label for="p-next">Próxima acción <span class="req">*</span></label><input id="p-next" required maxlength="300" placeholder="Lo siguiente concreto que harás" value="${esc(p.next_action)}"></div>
      <div class="grid2">
        <div class="field"><label for="p-due">Fecha de la acción</label><input id="p-due" type="date" value="${esc(p.next_action_due || '')}"></div>
        <div class="field"><label class="desk-only">&nbsp;</label><label class="check"><input id="p-focus" type="checkbox" ${p.focus ? 'checked' : ''}> ⭐ En foco (aparece en Hoy)</label></div>
      </div>
      <div class="field"><label for="p-notes">Notas</label><textarea id="p-notes" rows="4" placeholder="Contexto, ideas, personas implicadas… (sin datos de pacientes)">${esc(p.notes)}</textarea></div>
      <div class="row">
        <button type="submit" class="btn btn-primary">Guardar</button>
        ${isNew ? '' : `<button type="button" class="btn btn-success" data-done="${p.id}">✓ Acción hecha</button>
        <a class="btn btn-secondary" href="${calendarUrl(p)}" target="_blank" rel="noopener">📅 Añadir a Calendar</a>`}
        <span class="spacer"></span>
        ${isNew ? '' : `<button type="button" class="btn btn-danger btn-sm" id="p-delete">Eliminar</button>`}
      </div>
    </form>
  </div>
  ${isNew ? '' : `<div class="panel">
    <h2>Enlaces y correos</h2>
    ${links.length ? `<ul class="links">${links.map((l, i) => { const u = safeUrl(l.url); return `<li>${/mail\.google\.com/.test(l.url) ? '✉️' : '🔗'} ${u ? `<a href="${esc(u)}" target="_blank" rel="noopener">${esc(l.label || l.url)}</a>` : esc(l.label || l.url)}<span class="spacer"></span><button class="btn btn-clear btn-sm" data-dellink="${i}">✕</button></li>`; }).join('')}</ul>` : '<p class="empty-sm">Sin enlaces. Para enlazar un correo: ábrelo en Gmail y copia la dirección de la barra del navegador.</p>'}
    <form id="lform" class="grid2" autocomplete="off">
      <div><label for="l-url">Enlace (Gmail, Drive, web…)</label><input id="l-url" type="url" required placeholder="https://mail.google.com/…"></div>
      <div><label for="l-label">Descripción</label><input id="l-label" maxlength="120" placeholder="Correo de …"></div>
      <div><button class="btn btn-secondary btn-sm" type="submit">＋ Añadir enlace</button></div>
    </form>
  </div>
  <div class="panel">
    <h2>Historial</h2>
    <form id="nform" class="row" autocomplete="off" style="margin-bottom:.75rem"><input id="n-text" maxlength="500" placeholder="Añadir una nota rápida" style="flex:1;min-width:180px"><button class="btn btn-secondary btn-sm" type="submit">Añadir</button></form>
    ${log.length ? `<ul class="log">${log.map(l => `<li><span class="meta">${fmtDateTime(l.at)} · ${l.kind === 'accion' ? '✓ Acción hecha' : l.kind === 'estado' ? '↻ Estado' : '📝 Nota'}</span><br>${esc(l.text)}</li>`).join('')}</ul>` : '<p class="empty-sm">Aún no hay historial.</p>'}
  </div>`}`;
}

function saveProjectForm(e) {
  e.preventDefault();
  const prev = db.projects[detailId];
  const row = {
    id: detailId,
    title: $('#p-title').value.trim(),
    area_id: $('#p-area').value || null,
    status: $('#p-status').value,
    next_action: $('#p-next').value.trim(),
    next_action_due: $('#p-due').value || null,
    focus: $('#p-focus').checked,
    notes: $('#p-notes').value,
    deleted: false
  };
  if (!row.title || !row.next_action) { toast('El título y la próxima acción son obligatorios'); return; }
  if (!prev) row.links = [];
  if (row.status === 'cerrado' && prev?.status !== 'cerrado') { row.closed_at = nowISO(); row.focus = false; }
  if (row.status !== 'cerrado') row.closed_at = null;
  put('projects', row);
  if (prev && prev.status !== row.status) logEntry(row.id, 'estado', `${STATUS[prev.status].label} → ${STATUS[row.status].label}`);
  if (!prev) logEntry(row.id, 'nota', 'Proyecto creado');
  viewDetalle.prefill = '';
  if (viewDetalle.fromInbox) { put('inbox', { ...db.inbox[viewDetalle.fromInbox], processed: true }); viewDetalle.fromInbox = null; }
  toast('Guardado');
  render();
}

// Completar la próxima acción obliga a definir la siguiente
function openDone(id) {
  const p = db.projects[id];
  modal(`<h2>✓ Acción hecha</h2>
    <p class="meta" style="margin-top:-.5rem">${esc(p.title)}</p>
    <p><s>${esc(p.next_action)}</s></p>
    <form id="dform" autocomplete="off">
      <div class="field"><label for="d-next">Nueva próxima acción <span class="req">*</span></label><input id="d-next" required maxlength="300" placeholder="¿Qué es lo siguiente?"></div>
      <div class="field"><label for="d-due">Fecha (opcional)</label><input id="d-due" type="date"></div>
      <label class="check" style="margin-bottom:.5rem"><input id="d-close" type="checkbox"> Era la última: cerrar el proyecto</label>
      <div class="modal-actions"><button type="button" class="btn btn-secondary" data-close>Cancelar</button><button class="btn btn-success" type="submit">Guardar</button></div>
    </form>`);
  const close = $('#d-close'), next = $('#d-next');
  close.onchange = () => { next.required = !close.checked; next.disabled = close.checked; };
  next.focus();
  $('#dform').onsubmit = e => {
    e.preventDefault();
    logEntry(id, 'accion', p.next_action);
    if (close.checked) {
      put('projects', { id, status: 'cerrado', closed_at: nowISO(), focus: false, next_action: 'Proyecto cerrado', next_action_due: null });
      logEntry(id, 'estado', `${STATUS[p.status].label} → Cerrado`);
      toast('Proyecto cerrado');
    } else {
      put('projects', { id, next_action: next.value.trim(), next_action_due: $('#d-due').value || null });
      toast('¡Hecho! Próxima acción actualizada');
    }
    closeModal(); render();
  };
}

// ── Vista Bandeja (captura rápida) ─────────────────────────────────
function viewBandeja() {
  const items = pendingInbox();
  return `<div class="panel">
    <h2>📥 Bandeja de entrada</h2>
    <p class="meta" style="margin-top:-.4rem">Lo que capturas con el botón ＋ queda aquí hasta que lo clasifiques.</p>
    <form id="iform" class="row" autocomplete="off"><input id="i-text" maxlength="500" placeholder="Escribe una idea y pulsa Enter" style="flex:1;min-width:200px"><button class="btn btn-primary" type="submit">Capturar</button></form>
  </div>
  ${items.length ? items.map(i => `<div class="card" style="cursor:default">
      <div>${esc(i.text)}</div>
      <div class="meta">${fmtDateTime(i.created_at)}</div>
      <div class="card-actions">
        <button class="btn btn-primary btn-sm" data-toproject="${i.id}">→ Nuevo proyecto</button>
        <button class="btn btn-secondary btn-sm" data-tonote="${i.id}">→ Nota en un proyecto</button>
        <button class="btn btn-secondary btn-sm" data-toaction="${i.id}">→ Próxima acción de un proyecto</button>
        <button class="btn btn-clear btn-sm" data-discard="${i.id}">Descartar</button>
      </div></div>`).join('') : '<div class="empty">Bandeja vacía. 👌</div>'}`;
}

function capture(text) {
  text = text.trim();
  if (!text) return false;
  put('inbox', { id: uuid(), text, processed: false, deleted: false });
  return true;
}

function openCapture() {
  if (!user) return;
  modal(`<h2>Captura rápida</h2>
    <form id="cform" autocomplete="off">
      <div class="field"><textarea id="c-text" rows="3" maxlength="500" placeholder="Idea, tarea o proyecto nuevo… (la clasificas después)"></textarea></div>
      <div class="modal-actions"><button type="button" class="btn btn-secondary" data-close>Cancelar</button><button class="btn btn-primary" type="submit">Guardar en bandeja</button></div>
    </form>`);
  const ta = $('#c-text'); ta.focus();
  ta.onkeydown = e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('#cform').requestSubmit(); } };
  $('#cform').onsubmit = e => {
    e.preventDefault();
    if (capture(ta.value)) { closeModal(); toast('Guardado en la bandeja'); render(); }
  };
}

function pickProject(item, mode) {
  const list = projects().filter(p => p.status !== 'cerrado').sort((a, b) => a.title.localeCompare(b.title));
  if (!list.length) { toast('No hay proyectos abiertos'); return; }
  modal(`<h2>${mode === 'nota' ? 'Añadir como nota' : 'Usar como próxima acción'}</h2>
    <p>${esc(item.text)}</p>
    <form id="pkform"><div class="field"><label for="pk">Proyecto</label><select id="pk">${list.map(p => `<option value="${p.id}">${esc(p.title)}</option>`).join('')}</select></div>
    ${mode === 'accion' ? '<p class="meta">La próxima acción actual del proyecto quedará guardada como nota en su historial.</p>' : ''}
    <div class="modal-actions"><button type="button" class="btn btn-secondary" data-close>Cancelar</button><button class="btn btn-primary" type="submit">Aceptar</button></div></form>`);
  $('#pkform').onsubmit = e => {
    e.preventDefault();
    const pid = $('#pk').value, p = db.projects[pid];
    if (mode === 'nota') logEntry(pid, 'nota', item.text);
    else {
      logEntry(pid, 'nota', `Próxima acción sustituida: ${p.next_action}`);
      put('projects', { id: pid, next_action: item.text.slice(0, 300) });
    }
    put('inbox', { ...item, processed: true });
    closeModal(); toast('Clasificado'); render();
  };
}

// ── Vista Revisión semanal guiada ──────────────────────────────────
function viewRevision() {
  const lr = lastReview();
  if (!review) {
    const open = projects().filter(p => p.status !== 'cerrado');
    const inboxN = pendingInbox().length;
    return `<div class="panel">
      <h2>🔁 Revisión semanal</h2>
      <p>Repasa uno a uno tus proyectos activos y en pausa: decide si siguen activos, los pausas o los cierras, y deja clara su próxima acción.</p>
      <p class="meta">Última revisión: ${lr ? `${fmtDateTime(lr.done_at)} (hace ${daysSince(lr.done_at)} días)` : 'ninguna'} · ${open.length} proyecto(s) a revisar</p>
      ${inboxN ? `<div class="msg-info">📥 Antes conviene vaciar la bandeja: tienes ${inboxN} idea(s) sin clasificar.<span class="spacer"></span><button class="btn btn-secondary btn-sm" data-go="bandeja">Ir a la bandeja</button></div>` : ''}
      <button class="btn btn-primary" id="r-start" ${open.length ? '' : 'disabled'}>Empezar revisión</button>
    </div>
    ${rows('reviews').length ? `<div class="panel"><h2>Revisiones anteriores</h2><table><thead><tr><th>Fecha</th><th>Revisados</th><th>Pausados</th><th>Cerrados</th></tr></thead><tbody>${rows('reviews').sort((a, b) => b.done_at.localeCompare(a.done_at)).slice(0, 12).map(r => `<tr><td>${fmtDateTime(r.done_at)}</td><td>${r.summary.revisados ?? ''}</td><td>${r.summary.pausados ?? ''}</td><td>${r.summary.cerrados ?? ''}</td></tr>`).join('')}</tbody></table></div>` : ''}`;
  }
  if (review.i >= review.ids.length) {
    const ch = Object.values(review.changes);
    const s = { revisados: review.ids.length, activos: ch.filter(c => c.status === 'activo').length, pausados: ch.filter(c => c.status === 'en_pausa').length, cerrados: ch.filter(c => c.status === 'cerrado').length };
    return `<div class="panel"><h2>✅ Revisión completada</h2>
      <p>${s.revisados} revisados · ${s.activos} activos · ${s.pausados} en pausa · ${s.cerrados} cerrados</p>
      <button class="btn btn-primary" id="r-finish">Guardar revisión</button></div>`;
  }
  const p = db.projects[review.ids[review.i]];
  const st = review.changes[p.id]?.status || p.status;
  const pct = Math.round((review.i / review.ids.length) * 100);
  return `<div class="progress"><div style="width:${pct}%"></div></div>
  <div class="panel">
    <div class="row"><span class="meta">Proyecto ${review.i + 1} de ${review.ids.length}</span><span class="spacer"></span>${areaBadge(p)}</div>
    <h2 class="detail-title" style="margin-top:.5rem">${esc(p.title)}</h2>
    ${p.notes ? `<p class="meta" style="white-space:pre-wrap">${esc(p.notes.slice(0, 400))}${p.notes.length > 400 ? '…' : ''}</p>` : ''}
    <p class="meta">Última actividad: ${fmtDate(p.updated_at)}</p>
    <div class="label">¿Cómo sigue?</div>
    <div class="choice">${Object.entries(STATUS).map(([k, s]) => `<button type="button" data-s="${k}" class="${st === k ? 'on' : ''}">${s.label}</button>`).join('')}</div>
    <div id="r-nextbox" class="${st === 'cerrado' ? 'hidden' : ''}">
      <div class="field"><label for="r-next">Próxima acción <span class="req">*</span></label><input id="r-next" maxlength="300" value="${esc(review.changes[p.id]?.next_action ?? p.next_action)}"></div>
      <div class="field"><label for="r-due">Fecha</label><input id="r-due" type="date" value="${esc(review.changes[p.id]?.next_action_due ?? p.next_action_due ?? '')}"></div>
    </div>
    <div class="row">
      <button class="btn btn-secondary" id="r-prev" ${review.i ? '' : 'disabled'}>← Anterior</button>
      <span class="spacer"></span>
      <button class="btn btn-clear" id="r-cancel">Salir</button>
      <button class="btn btn-primary" id="r-next-btn">Siguiente →</button>
    </div>
  </div>`;
}

function reviewStep(dir) {
  const p = db.projects[review.ids[review.i]];
  const status = $('.choice button.on')?.dataset.s || p.status;
  const next = $('#r-next').value.trim();
  if (status !== 'cerrado' && !next) { toast('Indica la próxima acción'); return; }
  review.changes[p.id] = { status, next_action: next || p.next_action, next_action_due: $('#r-due').value || null };
  review.i += dir;
  render();
}

function finishReview() {
  const now = nowISO();
  let summary = { revisados: review.ids.length, activos: 0, pausados: 0, cerrados: 0 };
  for (const id of review.ids) {
    const p = db.projects[id], c = review.changes[id];
    if (!c) continue;
    const row = { id, last_reviewed_at: now, status: c.status };
    if (c.status === 'cerrado') { row.closed_at = now; row.focus = false; }
    else { row.next_action = c.next_action; row.next_action_due = c.next_action_due; }
    if (c.status !== p.status) logEntry(id, 'estado', `Revisión: ${STATUS[p.status].label} → ${STATUS[c.status].label}`);
    put('projects', row);
    summary[{ activo: 'activos', en_pausa: 'pausados', cerrado: 'cerrados' }[c.status]]++;
  }
  put('reviews', { id: uuid(), done_at: now, summary, deleted: false });
  review = null;
  toast('Revisión guardada');
  go('hoy');
}

// ── Eventos de cada vista ──────────────────────────────────────────
function bindView() {
  const main = $('#main');
  main.onclick = e => {
    const t = e.target.closest('[data-open],[data-done],[data-go],[data-new],[data-toproject],[data-tonote],[data-toaction],[data-discard],[data-dellink],[data-stop]');
    if (!t) return;
    if (t.dataset.stop !== undefined) { e.stopPropagation(); return; }
    if (t.dataset.done) { e.stopPropagation(); openDone(t.dataset.done); return; }
    if (t.dataset.open) { go('detalle', t.dataset.open); return; }
    if (t.dataset.go) { go(t.dataset.go); return; }
    if (t.dataset.new !== undefined) { viewDetalle.prefill = ''; viewDetalle.fromInbox = null; go('detalle', null); return; }
    if (t.dataset.toproject) { viewDetalle.prefill = db.inbox[t.dataset.toproject].text.slice(0, 200); viewDetalle.fromInbox = t.dataset.toproject; go('detalle', null); return; }
    if (t.dataset.tonote) { pickProject(db.inbox[t.dataset.tonote], 'nota'); return; }
    if (t.dataset.toaction) { pickProject(db.inbox[t.dataset.toaction], 'accion'); return; }
    if (t.dataset.discard) { put('inbox', { ...db.inbox[t.dataset.discard], processed: true, deleted: true }); toast('Descartado'); render(); return; }
    if (t.dataset.dellink) {
      const p = db.projects[detailId];
      const links = [...(p.links || [])]; links.splice(+t.dataset.dellink, 1);
      put('projects', { id: p.id, links }); render(); return;
    }
  };
  if (view === 'proyectos') {
    const q = $('#f-q');
    q.oninput = () => { filters.q = q.value; const pos = q.selectionStart; render(); const nq = $('#f-q'); nq.focus(); nq.setSelectionRange(pos, pos); };
    $('#f-area').onchange = e => { filters.area = e.target.value; render(); };
    $('#f-status').onchange = e => { filters.status = e.target.value; render(); };
    $('#f-clear').onclick = () => { filters = { q: '', area: '', status: '' }; render(); };
  }
  if (view === 'detalle') {
    $('#pform').onsubmit = saveProjectForm;
    const del = $('#p-delete');
    if (del) del.onclick = () => confirmModal('¿Eliminar este proyecto? Si solo está terminado, mejor márcalo como «Cerrado».', () => {
      put('projects', { id: detailId, deleted: true }); toast('Proyecto eliminado'); go('proyectos');
    });
    const lf = $('#lform');
    if (lf) lf.onsubmit = e => {
      e.preventDefault();
      const url = $('#l-url').value.trim();
      if (!safeUrl(url)) { toast('Enlace no válido'); return; }
      const p = db.projects[detailId];
      put('projects', { id: p.id, links: [...(p.links || []), { url, label: $('#l-label').value.trim() }] });
      render();
    };
    const nf = $('#nform');
    if (nf) nf.onsubmit = e => { e.preventDefault(); const v = $('#n-text').value.trim(); if (v) { logEntry(detailId, 'nota', v); render(); } };
    if (!db.projects[detailId]) $('#p-title').focus();
  }
  if (view === 'bandeja') {
    $('#iform').onsubmit = e => { e.preventDefault(); if (capture($('#i-text').value)) { toast('Capturado'); render(); $('#i-text').focus(); } };
  }
  if (view === 'revision') {
    const s = $('#r-start');
    if (s) s.onclick = () => {
      const order = { activo: 0, en_pausa: 1 };
      const ids = projects().filter(p => p.status !== 'cerrado').sort((a, b) => order[a.status] - order[b.status] || a.title.localeCompare(b.title)).map(p => p.id);
      review = { ids, i: 0, changes: {} }; render();
    };
    $$('.choice button').forEach(b => b.onclick = () => {
      $$('.choice button').forEach(x => x.classList.toggle('on', x === b));
      $('#r-nextbox').classList.toggle('hidden', b.dataset.s === 'cerrado');
    });
    const n = $('#r-next-btn'); if (n) n.onclick = () => reviewStep(1);
    const pv = $('#r-prev'); if (pv) pv.onclick = () => reviewStep(-1);
    const c = $('#r-cancel'); if (c) c.onclick = () => confirmModal('¿Salir de la revisión? Se perderán los cambios de esta revisión.', () => { review = null; render(); });
    const f = $('#r-finish'); if (f) f.onclick = finishReview;
  }
}

// ── Modales ────────────────────────────────────────────────────────
function modal(html, wide = false) {
  $('#modal-root').innerHTML = `<div class="modal-overlay"><div class="modal-box ${wide ? 'wide' : ''}" role="dialog" aria-modal="true">${html}</div></div>`;
  const ov = $('.modal-overlay');
  ov.onclick = e => { if (e.target === ov || e.target.closest('[data-close]')) closeModal(); };
}
function closeModal() { $('#modal-root').innerHTML = ''; }
function confirmModal(text, onYes) {
  modal(`<h2>Confirmar</h2><p>${esc(text)}</p><div class="modal-actions"><button class="btn btn-secondary" data-close>Cancelar</button><button class="btn btn-danger" id="yes">Sí</button></div>`);
  $('#yes').onclick = () => { closeModal(); onYes(); };
}

function openInfo() {
  const areas = areasSorted();
  modal(`<h2>Acerca de esta aplicación</h2>
    <p>Gestor personal de proyectos: cada proyecto tiene área, estado y una <b>próxima acción</b> obligatoria. Los datos se guardan en tu base de datos de Supabase y en este dispositivo, de modo que funciona sin conexión y se sincroniza al volver la red.</p>
    <p class="msg-warn" style="display:block">No introduzcas datos de pacientes ni información clínica identificable: la aplicación no está diseñada para cumplir la normativa de protección de datos sanitarios.</p>
    <p class="meta">Esta herramienta es un apoyo y no debe utilizarse como único criterio para la toma de decisiones.</p>
    ${user ? `
    <h3>Áreas</h3>
    <div id="areas-edit">${areas.map(a => `<div class="area-row" data-id="${a.id}"><input value="${esc(a.name)}" maxlength="40" class="a-name"><input type="color" value="${esc(a.color)}" class="a-color"><button class="btn btn-clear btn-sm a-del" title="Eliminar área">✕</button></div>`).join('')}</div>
    <div class="row" style="margin-top:.4rem"><button class="btn btn-secondary btn-sm" id="a-add">＋ Área</button><button class="btn btn-primary btn-sm" id="a-save">Guardar áreas</button></div>
    <h3>Datos</h3>
    <div class="row"><button class="btn btn-export btn-sm" id="x-export">📥 Excel</button><button class="btn btn-secondary btn-sm" id="x-sync">🔄 Sincronizar ahora</button><button class="btn btn-clear btn-sm" id="x-logout">Cerrar sesión</button></div>
    <p class="meta" style="margin-top:.6rem">Sesión: ${esc(user.email)}${syncError ? `<br><span style="color:var(--rojo)">Último error: ${esc(syncError)}</span>` : ''}<br>Atajo de teclado: <b>C</b> abre la captura rápida.</p>` : ''}
    <div class="modal-footer"><span>Aplicación creada por</span><a href="https://www.linkedin.com/in/emilio-monte-boquet" target="_blank" rel="noopener">EMB</a><span class="spacer"></span><button class="btn btn-secondary btn-sm" data-close>Cerrar</button></div>`, true);
  if (!user) return;
  $('#a-add').onclick = () => {
    const d = document.createElement('div');
    d.className = 'area-row'; d.dataset.id = '';
    d.innerHTML = '<input class="a-name" maxlength="40" placeholder="Nueva área"><input type="color" value="#2980b9" class="a-color"><button class="btn btn-clear btn-sm a-del">✕</button>';
    $('#areas-edit').appendChild(d); d.querySelector('input').focus();
  };
  $('#areas-edit').onclick = e => {
    const b = e.target.closest('.a-del'); if (!b) return;
    const r = b.closest('.area-row');
    const used = projects().some(p => p.area_id === r.dataset.id);
    if (used) { toast('Hay proyectos en esta área: cámbialos de área antes de eliminarla'); return; }
    r.dataset.deleted = '1'; r.style.display = 'none';
  };
  $('#a-save').onclick = () => {
    $$('#areas-edit .area-row').forEach((r, i) => {
      const name = r.querySelector('.a-name').value.trim();
      const color = r.querySelector('.a-color').value;
      if (r.dataset.deleted) { if (r.dataset.id) put('areas', { id: r.dataset.id, deleted: true }); return; }
      if (!name) return;
      const id = r.dataset.id || uuid();
      const prev = db.areas[id];
      if (!prev || prev.name !== name || prev.color !== color || prev.sort !== i) put('areas', { id, name, color, sort: i, deleted: false });
    });
    closeModal(); toast('Áreas guardadas'); render();
  };
  $('#x-export').onclick = exportExcel;
  $('#x-sync').onclick = () => { closeModal(); sync(); };
  $('#x-logout').onclick = () => confirmModal('¿Cerrar sesión? Se borrará la copia local de este dispositivo.', async () => {
    if (outbox.length && navigator.onLine) await sync();
    await sb.auth.signOut();
    localStorage.removeItem(CACHE_KEY); localStorage.removeItem(OUTBOX_KEY); localStorage.removeItem(SYNC_KEY);
    location.reload();
  });
}

// ── Exportación a Excel (SheetJS, cargado bajo demanda) ────────────
function loadScript(src) {
  return new Promise((res, rej) => { const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = rej; document.head.appendChild(s); });
}
async function exportExcel() {
  const btn = $('#x-export'); btn.disabled = true; btn.textContent = 'Preparando…';
  try {
    if (!window.XLSX) await loadScript('vendor/xlsx.mini.min.js');
    const ps = projects().map(p => ({
      Título: p.title, Área: areaOf(p)?.name || '', Estado: STATUS[p.status].label, 'Próxima acción': p.next_action,
      Fecha: p.next_action_due || '', Foco: p.focus ? 'Sí' : '', Notas: p.notes,
      Enlaces: (p.links || []).map(l => l.url).join(' '), Creado: p.created_at?.slice(0, 10), 'Última revisión': p.last_reviewed_at?.slice(0, 10) || ''
    }));
    const log = rows('project_log').map(l => ({ Proyecto: db.projects[l.project_id]?.title || '', Fecha: l.at.slice(0, 16).replace('T', ' '), Tipo: l.kind, Texto: l.text }));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(ps), 'Proyectos');
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(log), 'Historial');
    XLSX.writeFile(wb, `MisProyectos_proyectos_${todayStr()}.xlsx`);
  } catch (e) { toast('No se pudo exportar: ' + (e.message || e)); }
  btn.disabled = false; btn.textContent = '📥 Excel';
}

// ── Inicio de sesión ───────────────────────────────────────────────
function viewLogin(msg = '', isError = false) {
  $('#tabs').classList.add('hidden'); $('#fab').classList.add('hidden');
  $('#main').innerHTML = `<div class="panel login">
    <h2>Entrar</h2>
    ${msg ? `<div class="${isError ? 'msg-error' : 'msg-info'}">${esc(msg)}</div>` : ''}
    <form id="lgform">
      <div class="field"><label for="lg-email">Correo</label><input id="lg-email" type="email" autocomplete="username" required></div>
      <div class="field"><label for="lg-pass">Contraseña</label><input id="lg-pass" type="password" autocomplete="current-password" minlength="8" required></div>
      <div class="row"><button class="btn btn-primary" type="submit">Entrar</button><span class="spacer"></span><button class="btn btn-secondary" type="button" id="lg-signup">Crear cuenta</button></div>
    </form>
    <p class="meta" style="margin-top:1rem"><b>Primera vez:</b> escribe tu correo y una contraseña nueva (mínimo 8 caracteres) y pulsa «Crear cuenta». Después confirma el correo que te llegará.<br>Aplicación de uso personal: solo el propietario puede registrarse.</p>
  </div>`;
  const creds = () => ({ email: $('#lg-email').value.trim(), password: $('#lg-pass').value });
  $('#lgform').onsubmit = async e => {
    e.preventDefault();
    const { error } = await sb.auth.signInWithPassword(creds());
    if (error) viewLogin(error.message === 'Email not confirmed' ? 'Confirma tu correo con el enlace que te enviamos y vuelve a entrar.' : 'Correo o contraseña incorrectos. Si es la primera vez, aún no tienes cuenta: escribe correo y contraseña y pulsa «Crear cuenta».', true);
  };
  $('#lg-signup').onclick = async () => {
    const c = creds();
    if (!c.email || c.password.length < 8) { viewLogin('Escribe tu correo y una contraseña de al menos 8 caracteres y pulsa de nuevo «Crear cuenta».', true); return; }
    const { data, error } = await sb.auth.signUp({ ...c, options: { emailRedirectTo: location.origin + location.pathname } });
    if (error) viewLogin('No se pudo crear la cuenta: ' + error.message, true);
    else if (!data.session) viewLogin('Cuenta creada. Abre el enlace de confirmación que te ha llegado por correo y vuelve aquí para entrar.');
  };
}

async function onSession(session) {
  const u = session?.user || null;
  if (u && user && u.id === user.id) { user = u; return; }
  user = u;
  if (!user) { viewLogin(); renderSync(); return; }
  // Si cambia el usuario en este dispositivo, se descarta la caché anterior
  const owner = localStorage.getItem('sp_owner');
  if (owner && owner !== user.id) { db = emptyDb(); outbox = []; lastSync = {}; saveLocal(); }
  localStorage.setItem('sp_owner', user.id);
  $('#tabs').classList.remove('hidden'); $('#fab').classList.remove('hidden');
  go(view === 'detalle' ? 'proyectos' : view);
  sync();
}

// ── Arranque ───────────────────────────────────────────────────────
$('#btn-info').onclick = openInfo;
$('#fab').onclick = openCapture;
$$('#tabs button').forEach(b => b.onclick = () => { if (b.dataset.view !== 'revision' || !review) go(b.dataset.view); else go('revision'); });
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') closeModal();
  const typing = /INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName);
  if (!typing && !$('#modal-root').innerHTML && (e.key === 'c' || e.key === 'C') && !e.metaKey && !e.ctrlKey && !e.altKey) { e.preventDefault(); openCapture(); }
});
window.addEventListener('online', () => sync());
window.addEventListener('offline', renderSync);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') sync(); });
setInterval(() => { if (document.visibilityState === 'visible') sync(); }, 120000);

// Captura desde el acceso directo del icono (?captura=1)
const params = new URLSearchParams(location.search);

sb.auth.onAuthStateChange((_ev, session) => { setTimeout(() => onSession(session), 0); });
sb.auth.getSession().then(({ data }) => {
  if (!data.session) {
    // Sin red pero con datos locales: se permite consultar la caché
    viewLogin();
    return;
  }
  onSession(data.session).then(() => { if (params.get('captura')) openCapture(); });
});

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
}
})();
