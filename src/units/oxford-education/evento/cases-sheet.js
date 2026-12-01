/**
 * Evento Edomex — espejo de los casos escalados en la hoja "Casos Evento OTCC Edomex"
 * (OXED_EVENT_CASES_SHEET_ID). La fuente de verdad es la DB (support_cases,
 * programa 'evento_edomex'); la hoja es solo un espejo:
 *   - upsert por número de caso, en lote cada 60 s;
 *   - reintentos; si Sheets falla, el bot sigue y queda en el log;
 *   - mapea columnas por NOMBRE de encabezado (fila 1); al arrancar verifica acceso y encabezados.
 * NUNCA escribe códigos ni la lista de participantes.
 */
import prisma from '../../../core/database/client.js';
import * as sheets from '../../../core/sheets/client.js';
import { env } from '../../../config/env.js';
import logger from '../../../utils/logger.js';

export const EVENT_CASES_HEADERS = [
  'Caso', 'Fecha y hora (CDMX)', 'Tipo de caso', 'Quién decide', 'Nombre completo', 'Correo', 'Teléfono (últimos 4)',
  'Examen / etapa', 'CCT o escuela', 'Municipio', 'Descripción', 'Capturas', 'Asesor/a asignado/a', 'Estado',
  'Hora ATIENDO', 'Hora LISTO', 'Reasignaciones', 'Última actualización',
];
const STATUS_LABEL = { pendiente_aviso: 'Pendiente de aviso', asignado: 'Asignado (esperando ATIENDO)', atendiendo: 'Atendiendo', sin_confirmar: 'Sin confirmar (nadie respondió)', resuelto: 'Resuelto' };
const log = () => logger.child({ unit: 'oxford_education', mod: 'evento-cases-sheet' });

/** "2026-11-30 17:05" en hora CDMX. */
export function cdmx(d) {
  if (!d) return '';
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(d)).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}
// Texto literal en la hoja (sin fórmulas ni conversión de fechas).
const txt = (v) => (v === null || v === undefined || v === '' ? '' : `'${String(v)}`);
const pick = (desc, label) => {
  const m = new RegExp(`${label}\\s*:\\s*([^;|\\n]+?)(?=\\.\\s|\\.$|[;|\\n]|$)`, 'i').exec(String(desc || ''));
  return m ? m[1].trim() : '';
};

const hhmm = (d) => (d ? cdmx(d).slice(11) : '');
const corto = (nombre) => { const t = String(nombre || '').trim().split(/\s+/); return t.length > 1 ? t.slice(0, -1).join(' ') : t[0] || '?'; };
const MARCA = { confirmo: '✓', no_confirmo: '✗', otro_confirmo: '✗', esperando: '⏳', cerrado_prueba: '(prueba)' };

/**
 * "2 · Karen 17:04 ✗ → María José 17:07 ✗ → Jorge 17:10 ✓": número de
 * reasignaciones y recorrido de la cadena (para monitorear a quién se avisó y
 * quién no respondió). Si lo tomó alguien fuera de la cadena (ATIENDO tardío),
 * se agrega "→ ATIENDO Julio 17:20".
 */
export function chainSummary(c) {
  const attempts = Array.isArray(c.attempts) ? c.attempts : [];
  const n = Math.max(0, attempts.length - 1);
  if (!attempts.length) return String(n);
  const pasos = attempts.map((a) => `${corto(a.nombre)} ${hhmm(a.assignedAt)} ${MARCA[a.result] || ''}`.trim());
  const tomoEnCadena = attempts.some((a) => a.result === 'confirmo');
  if (c.confirmedBy && c.confirmedAt && !tomoEnCadena && !/^PRUEBA/.test(c.confirmedBy)) pasos.push(`ATIENDO ${corto(c.confirmedBy)} ${hhmm(c.confirmedAt)}`);
  return `${n} · ${pasos.join(' → ')}`;
}

/** Caso → { encabezado: valor }. */
export function caseToRecord(c, attachments = 0) {
  const attempts = Array.isArray(c.attempts) ? c.attempts : [];
  const digits = String(c.phone || '').replace(/\D/g, '');
  const cct = pick(c.description, 'CCT') || (/\b\d{2}[A-Z]{3}\d{4}[A-Z]\b/.exec(String(c.description || '').toUpperCase())?.[0] ?? '');
  return {
    Caso: String(c.caseNumber),
    'Fecha y hora (CDMX)': txt(cdmx(c.createdAt)),
    'Tipo de caso': txt(c.stage),
    'Quién decide': txt(c.motivo),
    'Nombre completo': txt(c.fullName),
    Correo: txt(c.email),
    'Teléfono (últimos 4)': digits ? txt(`…${digits.slice(-4)}`) : '',
    'Examen / etapa': txt(pick(c.description, 'Examen')),
    'CCT o escuela': txt(cct || pick(c.description, 'Escuela')),
    Municipio: txt(pick(c.description, 'Municipio')),
    'Descripción': txt(c.description),
    Capturas: String(attachments),
    'Asesor/a asignado/a': txt(c.confirmedBy || c.assignedName),
    Estado: txt(c.status === 'duplicado' ? `Duplicado de #${c.duplicateOf}` : STATUS_LABEL[c.status] || c.status),
    'Hora ATIENDO': txt(cdmx(c.confirmedAt)),
    'Hora LISTO': txt(cdmx(c.resolvedAt)),
    Reasignaciones: txt(chainSummary(c)),
    'Última actualización': txt(cdmx(c.updatedAt || new Date())),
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

let state = null; // { id, tab, headers }

/** Verifica acceso y encabezados. Nunca lanza: si algo no cuadra, alerta en el log. */
export async function checkEventCasesSheet(id = env.OXED_EVENT_CASES_SHEET_ID) {
  if (!id) { log().error('ALERTA: OXED_EVENT_CASES_SHEET_ID vacío — los casos del evento no se copian a la hoja'); return null; }
  try {
    const meta = await withRetry(() => sheets.getSpreadsheetMetadata(id));
    const tabs = (meta.sheets || []).map((s) => s.title || s.properties?.title).filter(Boolean);
    const tab = env.OXED_EVENT_CASES_TAB || tabs[0];
    const headers = ((await withRetry(() => sheets.readRange(id, `'${tab}'!1:1`)))[0] || []).map((h) => String(h).trim());
    const missing = EVENT_CASES_HEADERS.filter((h) => !headers.includes(h));
    if (missing.length) log().error({ missing, tab }, 'ALERTA: la hoja de casos del evento no tiene todos los encabezados esperados — esas columnas no se llenan');
    else log().info({ tab, title: meta.title }, 'Hoja de casos del evento accesible y con encabezados correctos');
    state = { id, tab, headers };
    return { tab, missing };
  } catch (err) {
    log().error({ err }, 'ALERTA: no se pudo acceder a la hoja de casos del evento (¿compartida con la cuenta de servicio?) — el bot sigue');
    state = null;
    return null;
  }
}

let lastSync = null;

/** Una pasada: upsert de los casos que cambiaron desde la última. Nunca lanza. */
export async function syncEventCases(now = new Date()) {
  try {
    if (!state) await checkEventCasesSheet();
    if (!state) return { ok: false };
    const where = { programa: 'evento_edomex', ...(lastSync ? { updatedAt: { gte: new Date(lastSync.getTime() - 5000) } } : {}) };
    const cases = await prisma.supportCase.findMany({ where, orderBy: { caseNumber: 'asc' } });
    if (!cases.length) { lastSync = now; return { ok: true, updated: 0, appended: 0 }; }
    const { id, tab, headers } = state;
    const colA = headers.indexOf('Caso');
    if (colA < 0) { log().error('ALERTA: la hoja de casos no tiene columna "Caso"; no se puede hacer upsert'); return { ok: false }; }
    const col = colLetter(colA);
    const existing = await withRetry(() => sheets.readRange(id, `'${tab}'!${col}:${col}`));
    const rowOf = new Map();
    existing.forEach((r, i) => { const v = String(r?.[0] ?? '').replace(/^'/, '').trim(); if (i > 0 && v) rowOf.set(v, i + 1); });
    const counts = await prisma.caseAttachment.groupBy({ by: ['caseId'], where: { caseId: { in: cases.map((c) => c.id) } }, _count: true }).catch(() => []);
    const nAtt = new Map(counts.map((x) => [x.caseId, x._count?._all ?? x._count ?? 0]));
    const toRow = (c) => { const rec = caseToRecord(c, nAtt.get(c.id) || 0); return headers.map((h) => rec[h] ?? ''); };
    const lastCol = colLetter(headers.length - 1);
    let updated = 0;
    const fresh = [];
    for (const c of cases) {
      const r = rowOf.get(String(c.caseNumber));
      if (r) { await withRetry(() => sheets.updateRange(id, `'${tab}'!A${r}:${lastCol}${r}`, [toRow(c)])); updated++; }
      else fresh.push(toRow(c));
    }
    if (fresh.length) await withRetry(() => sheets.appendRows(id, tab, fresh));
    lastSync = now;
    if (updated || fresh.length) log().info({ updated, appended: fresh.length }, 'Casos del evento copiados a la hoja');
    return { ok: true, updated, appended: fresh.length };
  } catch (err) {
    log().error({ err }, 'No se pudieron copiar los casos del evento a la hoja (se reintenta en la siguiente pasada; el bot sigue)');
    return { ok: false };
  }
}

let timer = null;
let running = false;
/** Casos y luego la pestaña "Docentes" (todos los que escriben), una pasada a la vez. */
async function tick() {
  if (running) return;
  running = true;
  try {
    await syncEventCases();
    const { syncDocentes } = await import('./docentes-sheet.js');
    await syncDocentes();
  } finally { running = false; }
}

export function startEventCasesSheetJob() {
  if (timer) return;
  checkEventCasesSheet().then(() => tick());
  timer = setInterval(() => { tick(); }, 60 * 1000);
  log().info('Espejo de casos y docentes del evento a la hoja: cada 60 s');
}
export function stopEventCasesSheetJob() { if (timer) { clearInterval(timer); timer = null; } }
export function _resetForTests() { state = null; lastSync = null; }
