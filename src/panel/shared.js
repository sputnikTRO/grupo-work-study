/**
 * Panel — conversación compartida por link, SIN login (para las asesoras desde la hoja).
 *
 * /panel/c/<id>/<firma> muestra SOLO esa conversación del evento (mensajes, casos y capturas).
 * La firma es un HMAC del id de la conversación con PANEL_LINK_SECRET: no se adivina
 * ni se puede pasar de una conversación a otra cambiando el id. Solo sirve para conversaciones que
 * entraron a modo evento; el resto del panel (lista, Ed, comerciales) sigue con login.
 * Para invalidar TODOS los links: cambiar PANEL_LINK_SECRET (la hoja se reescribe sola).
 * Página hecha en el servidor, sin scripts (CSP estricta).
 */
import crypto from 'node:crypto';
import { esc } from './html.js';

const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const ID_RE = /^[0-9a-f-]{36}$/i;

/** Ruta relativa de la conversación compartida ("c/<id>/<firma>"). null sin secreto. */
export function sharedPath(conversationId, secret) {
  const sig = conversationToken(conversationId, secret);
  return sig ? `c/${conversationId}/${sig}` : null;
}

/** Token de la conversación (32 bytes base64url = 43 caracteres). null sin secreto. */
export function conversationToken(conversationId, secret) {
  if (!secret || !conversationId) return null;
  return crypto.createHmac('sha256', secret).update(`conv:${conversationId}`).digest('base64url');
}

/** ¿El token corresponde a esa conversación? (comparación en tiempo constante) */
export function tokenMatches(token, conversationId, secret) {
  const want = conversationToken(conversationId, secret);
  if (!want || !TOKEN_RE.test(String(token || ''))) return false;
  return crypto.timingSafeEqual(Buffer.from(want), Buffer.from(String(token)));
}

const fmt = (d) => (d ? new Intl.DateTimeFormat('es-MX', { timeZone: 'America/Mexico_City', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(d)) : '');
const STATUS = { pendiente_aviso: 'pendiente de aviso', asignado: 'esperando ATIENDO', atendiendo: 'atendiendo', sin_confirmar: 'nadie respondió', resuelto: 'resuelto' };

/** HTML de la conversación compartida. data: { phoneLast4, messages, cases, loose } */
export function sharedPage(data) {
  const base = `/panel/c/${data.conversationId}/${data.sig}`;
  const thumbs = (atts) => (atts.length ? `<div class="thumbs">${atts.map((a) => `<a href="${base}/a/${esc(a.id)}" target="_blank" rel="noopener" title="Captura · ${esc(fmt(a.createdAt))}"><img class="thumb" src="${base}/a/${esc(a.id)}" alt="Captura ${esc(fmt(a.createdAt))}" loading="lazy"></a>`).join('')}</div>` : '');
  const cases = data.cases.map((c) => `<div class="ws-case">
  <p><b>Caso #${esc(c.caseNumber)}</b> · ${esc(c.status === 'duplicado' ? `duplicado de #${c.duplicateOf}` : STATUS[c.status] || c.status)} · ${esc(c.confirmedBy || c.assignedName || '—')}</p>
  <p class="muted">${esc(c.stage)} · ${esc(fmt(c.createdAt))} · capturas: ${c.attachments.length}</p>
  ${thumbs(c.attachments)}
  <p class="body">${esc(c.description)}</p>
</div>`).join('');
  const loose = data.loose.length ? `<div class="ws-case"><p class="muted">Capturas sin caso todavía: ${data.loose.length}</p>${thumbs(data.loose)}</div>` : '';
  const sender = (m) => (m.direction === 'inbound' ? 'Docente' : m.senderType === 'bot' ? 'Ox' : 'Equipo');
  const msgs = data.messages.map((m) => `<li class="msg ${m.direction === 'inbound' ? 'in' : 'out'}"><span class="meta">${esc(fmt(m.createdAt))} · ${sender(m)}${m.contentType !== 'text' ? ` · ${esc(m.contentType)}` : ''}</span><span class="body">${esc(m.content)}</span></li>`).join('');
  return `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex, nofollow, noarchive">
<title>Conversación · Evento Edomex</title>
<link rel="icon" href="data:,">
<link rel="stylesheet" href="/panel/assets/panel.css">
</head>
<body>
<header class="bar"><span class="brand">Evento Edomex <span>Teléfono …${esc(data.phoneLast4)}</span></span></header>
<div class="wrap">
  ${cases || loose ? `<section class="card"><h2>Casos y capturas</h2>${cases}${loose}</section>` : ''}
  <section class="card">
    <h2>Conversación${data.more ? ` (últimos ${data.messages.length} mensajes)` : ''}</h2>
    <ol class="messages">${msgs || '<li class="muted">Sin mensajes.</li>'}</ol>
  </section>
</div>
</body>
</html>`;
}

const NOT_FOUND = '<!doctype html><html lang="es"><head><meta charset="utf-8"><title>No disponible</title><link rel="stylesheet" href="/panel/assets/panel.css"></head><body><div class="wrap"><section class="card"><p>Este link no es válido o ya no está disponible.</p></section></div></body></html>';

/**
 * Registra /c/:id/:sig y /c/:id/:sig/a/:att dentro del scope /panel (rutas públicas: la firma es la llave).
 * dataSource.sharedConversation(id) → { conversationId, phoneLast4, messages, cases, loose, more } | null (solo modo evento)
 * dataSource.sharedAttachment(conversationId, attId) → { mimeType, data } | null
 */
export function registerShared(scope, { db, dataSource, secret, logAccess }) {
  const meta = (request) => ({ ip: request.ip, userAgent: request.headers['user-agent'] });
  const valid = (id, sig) => Boolean(secret) && ID_RE.test(id) && tokenMatches(sig, id, secret);

  scope.get('/c/:id/:sig', async (request, reply) => {
    const { id, sig } = request.params;
    const data = valid(id, sig) ? await dataSource.sharedConversation(id) : null;
    if (!data) return reply.code(404).type('text/html; charset=utf-8').send(NOT_FOUND);
    await logAccess(db, { action: 'view_shared', detail: `conv ${id.slice(0, 8)}`, ...meta(request) });
    return reply.type('text/html; charset=utf-8').send(sharedPage({ ...data, conversationId: id, sig }));
  });

  scope.get('/c/:id/:sig/a/:att', async (request, reply) => {
    const { id, sig, att } = request.params;
    if (!valid(id, sig) || !ID_RE.test(att)) return reply.code(404).send('No encontrado');
    const a = await dataSource.sharedAttachment(id, att);
    if (!a) return reply.code(404).send('No encontrado');
    reply.header('Content-Disposition', 'inline');
    return reply.type(a.mimeType).send(a.data);
  });
}
