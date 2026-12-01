/**
 * Evento Edomex — pestaña "Docentes" en la hoja "Casos Evento OTCC Edomex":
 * UNA fila por cada docente (conversación) que entró a modo evento, se escale o no.
 *   - upsert por ID de conversación, en lote cada 60 s (una sola llamada de escritura);
 *   - si la pestaña no existe la crea con sus encabezados; columnas por NOMBRE de encabezado;
 *   - reintentos; si Sheets falla, el bot sigue y queda en el log.
 * NUNCA escribe códigos (se enmascaran en el texto del docente) ni la lista de participantes;
 * el teléfono va solo con sus últimos 4.
 */
import prisma from '../../../core/database/client.js';
import * as sheets from '../../../core/sheets/client.js';
import { env } from '../../../config/env.js';
import logger from '../../../utils/logger.js';
import { cdmx, chainSummary } from './cases-sheet.js';
import { examLabel } from './codes.js';
import { sharedPath } from '../../../panel/shared.js';

export const DOCENTES_TAB = 'Docentes';
export const DOCENTES_HEADERS = [
  'ID', 'Primer mensaje (CDMX)', 'Último mensaje (CDMX)', 'Teléfono (últimos 4)', 'Nombre que dio', 'Código',
  'Examen', 'Grupo', 'Consultas de código', 'Mensajes del docente', 'Último mensaje del docente', 'Casos escalados',
  'Estado', 'Última actualización', 'Asesores avisados', 'Atendió', 'Conversación completa',
];
// El panel (solo admin) muestra la conversación completa y las capturas del caso.
export const PANEL_BASE = process.env.PANEL_PUBLIC_URL || 'https://grupo-work-study-production.up.railway.app/panel';
const CASE_STATUS = { pendiente_aviso: 'pendiente de aviso', asignado: 'esperando ATIENDO', atendiendo: 'atendiendo', sin_confirmar: 'nadie respondió', resuelto: 'resuelto', duplicado: 'duplicado' };
const hhmm = (d) => (d ? cdmx(d).slice(11) : '');
const many = (cases, f) => cases.map((c) => (cases.length > 1 ? `#${c.caseNumber} ${f(c)}` : f(c))).join(' · ');
/** "Jorge Gil 17:10 · resuelto 17:25" / "— · nadie respondió" */
export function atendio(c) {
  const quien = c.confirmedBy && !/^PRUEBA/.test(c.confirmedBy) ? `${c.confirmedBy} ${hhmm(c.confirmedAt)}`.trim() : '—';
  const st = c.status === 'duplicado' ? `duplicado de #${c.duplicateOf}` : CASE_STATUS[c.status] || c.status || '';
  return `${quien} · ${st}${c.status === 'resuelto' && c.resolvedAt ? ` ${hhmm(c.resolvedAt)}` : ''}`;
}
const log = () => logger.child({ unit: 'oxford_education', mod: 'evento-docentes-sheet' });
const txt = (v) => (v === null || v === undefined || v === '' ? '' : `'${String(v)}`);
const CODE_RE = /\b[A-Z0-9]{3}[-\s]?[A-Z0-9]{3}[-\s]?[A-Z0-9]{3}\b/gi;
/** Quita códigos (ABC-123-XYZ) y recorta. */
export const scrub = (s, max = 200) => {
  const t = String(s || '').replace(CODE_RE, (m) => (/\d/.test(m) && /[a-z]/i.test(m) ? '[código]' : m)).replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

const OUTCOME = {
  entregado: 'Entregado', otro_numero: 'No entregado: ligado a otro número', homonimo: 'No entregado: homónimo',
  pendiente_lista: 'Pendiente de verificar', limite: 'Límite de intentos', fallido: 'No encontrado', prueba: 'Prueba del equipo',
  multiple_examen: 'Eligiendo examen',
};

/**
 * Conversación → { encabezado: valor }.
 * @param {object} d { conv, phone, inbound: {count, first, last, lastText}, requests[], cases[], participants: Map }
 */
export function docenteToRecord({ conv, phone, inbound = {}, requests = [], cases = [], participants = new Map(), ticket = null, linkSecret = env.PANEL_LINK_SECRET }) {
  const digits = String(phone || '').replace(/\D/g, '');
  const reqs = [...requests].sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
  const entregados = reqs.filter((r) => r.outcome === 'entregado');
  const ultima = reqs.at(-1);
  const estadoCodigo = entregados.length ? 'Entregado' : ultima ? OUTCOME[ultima.outcome] || ultima.outcome : '';
  const part = entregados.length ? participants.get(entregados.at(-1).participantId) : null;
  const examenes = [...new Set(entregados.map((r) => examLabel(r.exam)).filter(Boolean))];
  const nombre = [...reqs].reverse().find((r) => r.fullName)?.fullName || [...cases].reverse().find((c) => c.fullName && c.fullName !== 'sin nombre')?.fullName || '';
  const ev = conv.metadata?.evento || {};
  return {
    ID: conv.id.slice(0, 8),
    'Primer mensaje (CDMX)': txt(cdmx(inbound.first || conv.startedAt)),
    'Último mensaje (CDMX)': txt(cdmx(inbound.last || conv.lastMessageAt)),
    'Teléfono (últimos 4)': digits ? txt(`…${digits.slice(-4)}`) : '',
    'Nombre que dio': txt(nombre),
    'Código': txt(estadoCodigo),
    Examen: txt(examenes.join(', ')),
    Grupo: txt(part?.group || ''),
    'Consultas de código': String(reqs.length),
    'Mensajes del docente': String(inbound.count || 0),
    'Último mensaje del docente': txt(scrub(inbound.lastText)),
    'Casos escalados': txt(cases.map((c) => `#${c.caseNumber} ${c.stage}${c.status === 'duplicado' ? ` (duplicado de #${c.duplicateOf})` : ''}`).join(' · ')),
    Estado: txt(conv.flowNode === 'evento' || ev.activo ? 'En modo evento' : 'Salió al menú'),
    'Última actualización': txt(cdmx(new Date())),
    'Asesores avisados': txt(many(cases, chainSummary)),
    'Atendió': txt(many(cases, atendio)),
    // Link firmado sin login (solo esta conversación); sin llave, el del panel con login.
    'Conversación completa': sharedPath(conv.id, linkSecret) ? txt(`${PANEL_BASE}/${sharedPath(conv.id, linkSecret)}`) : ticket ? txt(`${PANEL_BASE}/lead/ox/${ticket}`) : '',
  };
}

const colLetter = (i) => { let s = ''; let n = i + 1; while (n) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); } return s; };
async function withRetry(fn, tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    try { return await fn(); } catch (err) { last = err; await new Promise((r) => setTimeout(r, 1000 * 3 ** i)); }
  }
  throw last;
}

let state = null; // { id, headers }
let lastSync = null;

/** Verifica (o crea) la pestaña "Docentes" con sus encabezados. Nunca lanza. */
export async function checkDocentesSheet(id = env.OXED_EVENT_CASES_SHEET_ID) {
  if (!id) return null;
  try {
    const meta = await withRetry(() => sheets.getSpreadsheetMetadata(id));
    const tabs = (meta.sheets || []).map((s) => s.title || s.properties?.title);
    if (!tabs.includes(DOCENTES_TAB)) {
      await withRetry(() => sheets.createSheet(id, DOCENTES_TAB));
      log().info('Pestaña "Docentes" creada en la hoja del evento');
    }
    let headers = ((await withRetry(() => sheets.readRange(id, `'${DOCENTES_TAB}'!1:1`)))[0] || []).map((h) => String(h).trim());
    if (!headers.filter(Boolean).length) {
      await withRetry(() => sheets.updateRange(id, `'${DOCENTES_TAB}'!A1:${colLetter(DOCENTES_HEADERS.length - 1)}1`, [DOCENTES_HEADERS]));
      headers = DOCENTES_HEADERS.slice();
    }
    let missing = DOCENTES_HEADERS.filter((h) => !headers.includes(h));
    if (missing.length) {
      // Columnas nuevas: se agregan al final de la fila 1 sin mover las existentes.
      const next = [...headers, ...missing];
      await withRetry(() => sheets.updateRange(id, `'${DOCENTES_TAB}'!A1:${colLetter(next.length - 1)}1`, [next]));
      log().info({ added: missing }, 'Pestaña "Docentes": columnas nuevas agregadas');
      headers = next; missing = [];
    }
    state = { id, headers };
    return { missing };
  } catch (err) {
    log().error({ err }, 'ALERTA: no se pudo preparar la pestaña "Docentes" de la hoja del evento — el bot sigue');
    state = null;
    return null;
  }
}

/** Conversaciones que entraron a modo evento y tuvieron actividad desde `since`. */
async function changedConversations(since) {
  const viaCases = since
    ? (await prisma.supportCase.findMany({ where: { programa: 'evento_edomex', updatedAt: { gte: since } }, select: { conversationId: true } })).map((c) => c.conversationId)
    : [];
  const rows = since
    ? await prisma.$queryRaw`SELECT id FROM conversations WHERE unit::text = 'oxford_education' AND metadata ? 'evento' AND last_message_at >= ${since}`
    : await prisma.$queryRaw`SELECT id FROM conversations WHERE unit::text = 'oxford_education' AND metadata ? 'evento'`;
  return [...new Set([...rows.map((r) => r.id), ...viaCases])];
}

/** Una pasada: upsert de los docentes con actividad desde la última. Nunca lanza. */
export async function syncDocentes(now = new Date()) {
  try {
    if (!state) await checkDocentesSheet();
    if (!state) return { ok: false };
    const ids = await changedConversations(lastSync ? new Date(lastSync.getTime() - 5000) : null);
    if (!ids.length) { lastSync = now; return { ok: true, updated: 0, appended: 0 }; }
    const convs = await prisma.conversation.findMany({ where: { id: { in: ids } }, include: { contact: { select: { phone: true } } } });
    const [reqs, cases, inb] = await Promise.all([
      prisma.eventCodeRequest.findMany({ where: { conversationId: { in: ids } } }),
      prisma.supportCase.findMany({ where: { conversationId: { in: ids }, programa: 'evento_edomex' }, orderBy: { caseNumber: 'asc' } }),
      prisma.message.groupBy({ by: ['conversationId'], where: { conversationId: { in: ids }, direction: 'inbound' }, _count: { _all: true }, _min: { createdAt: true }, _max: { createdAt: true } }),
    ]);
    const lastTexts = await Promise.all(ids.map((cid) => prisma.message.findFirst({ where: { conversationId: cid, direction: 'inbound' }, orderBy: { createdAt: 'desc' }, select: { content: true } })));
    const partIds = [...new Set(reqs.map((r) => r.participantId).filter(Boolean))];
    const parts = partIds.length ? await prisma.eventParticipant.findMany({ where: { id: { in: partIds } }, select: { id: true, group: true, exam: true } }) : [];
    const participants = new Map(parts.map((p) => [p.id, p]));
    const inbBy = new Map(inb.map((x) => [x.conversationId, x]));
    const leads = await prisma.oxfordLead.findMany({ where: { contactId: { in: [...new Set(convs.map((c) => c.contactId).filter(Boolean))] } }, select: { contactId: true, ticketNumber: true }, orderBy: { createdAt: 'desc' } }).catch(() => []);
    const ticketBy = new Map(); for (const l of leads) if (!ticketBy.has(l.contactId)) ticketBy.set(l.contactId, l.ticketNumber);
    const textBy = new Map(ids.map((cid, i) => [cid, lastTexts[i]?.content]));

    const { id, headers } = state;
    const keyCol = headers.indexOf('ID');
    if (keyCol < 0) { log().error('ALERTA: la pestaña "Docentes" no tiene columna "ID"; no se puede hacer upsert'); return { ok: false }; }
    const col = colLetter(keyCol);
    const existing = await withRetry(() => sheets.readRange(id, `'${DOCENTES_TAB}'!${col}:${col}`));
    const rowOf = new Map();
    existing.forEach((r, i) => { const v = String(r?.[0] ?? '').replace(/^'/, '').trim(); if (i > 0 && v) rowOf.set(v, i + 1); });
    const lastCol = colLetter(headers.length - 1);
    const updates = []; const fresh = [];
    for (const conv of convs.sort((a, b) => new Date(a.startedAt) - new Date(b.startedAt))) {
      const g = inbBy.get(conv.id);
      const rec = docenteToRecord({
        conv, phone: conv.contact?.phone,
        inbound: { count: g?._count?._all ?? 0, first: g?._min?.createdAt, last: g?._max?.createdAt, lastText: textBy.get(conv.id) },
        requests: reqs.filter((r) => r.conversationId === conv.id), cases: cases.filter((c) => c.conversationId === conv.id), participants, ticket: ticketBy.get(conv.contactId),
      });
      const row = headers.map((h) => rec[h] ?? '');
      const r = rowOf.get(rec.ID);
      if (r) updates.push({ range: `'${DOCENTES_TAB}'!A${r}:${lastCol}${r}`, values: [row] });
      else fresh.push(row);
    }
    if (updates.length) await withRetry(() => sheets.batchUpdateRanges(id, updates));
    if (fresh.length) await withRetry(() => sheets.appendRows(id, DOCENTES_TAB, fresh));
    lastSync = now;
    if (updates.length || fresh.length) log().info({ updated: updates.length, appended: fresh.length }, 'Docentes del evento copiados a la hoja');
    return { ok: true, updated: updates.length, appended: fresh.length };
  } catch (err) {
    log().error({ err }, 'No se pudieron copiar los docentes del evento a la hoja (se reintenta en la siguiente pasada; el bot sigue)');
    return { ok: false };
  }
}

export function _resetDocentesForTests() { state = null; lastSync = null; }
