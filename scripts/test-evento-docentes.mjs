// Pestaña "Docentes": una fila por docente en modo evento, upsert en lote, sin códigos, fallo silencioso.
// node --experimental-test-module-mocks scripts/test-evento-docentes.mjs
// Datos 100 % ficticios.
import assert from 'node:assert';
import { mock } from 'node:test';
const noop = () => {}; const LOGS = [];
const logger = { info: (o, m) => LOGS.push(['info', m || o]), warn: noop, error: (o, m) => LOGS.push(['error', m || o]), debug: noop }; logger.child = () => logger;
const TABS = ['Untitled']; const SHEET = []; let FAIL = 0; const CALLS = [];
let CONVS = []; let REQS = []; let CASES = []; let MSGS = [];
mock.module('../src/utils/logger.js', { defaultExport: logger });
mock.module('../src/config/env.js', { namedExports: { env: { OXED_EVENT_CASES_SHEET_ID: 'sheet1' } } });
mock.module('../src/core/database/client.js', { defaultExport: {
  $queryRaw: async (_strings, ...vals) => CONVS.filter((c) => c.metadata?.evento && (!vals[0] || c.lastMessageAt >= vals[0])).map((c) => ({ id: c.id })),
  conversation: { findMany: async ({ where }) => CONVS.filter((c) => where.id.in.includes(c.id)).map((c) => ({ ...c })) },
  eventCodeRequest: { findMany: async ({ where }) => REQS.filter((r) => where.conversationId.in.includes(r.conversationId)) },
  supportCase: { findMany: async ({ where }) => CASES.filter((c) => (where.conversationId ? where.conversationId.in.includes(c.conversationId) : c.updatedAt >= where.updatedAt.gte)) },
  oxfordLead: { findMany: async () => [{ contactId: 'k1', ticketNumber: 41 }] },
  eventParticipant: { findMany: async ({ where }) => [{ id: 'p1', group: '2', exam: 'DIAGNOSTIC' }].filter((p) => where.id.in.includes(p.id)) },
  message: {
    groupBy: async ({ where }) => where.conversationId.in.map((cid) => { const m = MSGS.filter((x) => x.conversationId === cid); return { conversationId: cid, _count: { _all: m.length }, _min: { createdAt: m[0]?.createdAt }, _max: { createdAt: m.at(-1)?.createdAt } }; }),
    findFirst: async ({ where }) => MSGS.filter((x) => x.conversationId === where.conversationId).at(-1) || null,
  },
} });
const maybeFail = () => { if (FAIL > 0) { FAIL--; throw new Error('Sheets caído'); } };
mock.module('../src/core/sheets/client.js', { namedExports: {
  getSpreadsheetMetadata: async () => { maybeFail(); return { title: 'Casos Evento OTCC Edomex', sheets: TABS.map((title) => ({ title })) }; },
  createSheet: async (_id, t) => { maybeFail(); CALLS.push(['create', t]); TABS.push(t); },
  readRange: async (_id, range) => { maybeFail(); if (/!1:1$/.test(range)) return SHEET.length ? [SHEET[0]] : []; return SHEET.map((r) => [r[0]]); },
  updateRange: async (_id, range, values) => { maybeFail(); CALLS.push(['update', range]); SHEET[0] = values[0]; },
  batchUpdateRanges: async (_id, data) => { maybeFail(); CALLS.push(['batch', data.length]); for (const d of data) SHEET[Number(/A(\d+):/.exec(d.range)[1]) - 1] = d.values[0]; },
  appendRows: async (_id, tab, rows) => { maybeFail(); CALLS.push(['append', tab, rows.length]); SHEET.push(...rows); },
} });
const m = await import('../src/units/oxford-education/evento/docentes-sheet.js');
let pass = 0; const ok = (n) => { console.log('  ✓ ' + n); pass++; };
const H = m.DOCENTES_HEADERS; const rowOf = (i) => Object.fromEntries(H.map((h, j) => [h, SHEET[i][j]]));
const t = (min) => new Date(Date.UTC(2026, 11, 1, 3, min));
const FAKE = 'QWE-456-RTY';

CONVS = [
  { id: 'aaaaaaaa-1', contactId: 'k1', metadata: { evento: { activo: true } }, flowNode: 'evento', startedAt: t(0), lastMessageAt: t(5), contact: { phone: '+5215500001111' } },
  { id: 'bbbbbbbb-2', metadata: { evento: { activo: false } }, flowNode: 'menu_principal', startedAt: t(1), lastMessageAt: t(6), contact: { phone: '+5215500002222' } },
  { id: 'cccccccc-3', metadata: {}, flowNode: 'filtro_previo', startedAt: t(2), lastMessageAt: t(6), contact: { phone: '+5215500003333' } }, // comercial: no va
];
MSGS = [
  { conversationId: 'aaaaaaaa-1', createdAt: t(1), content: '3' },
  { conversationId: 'aaaaaaaa-1', createdAt: t(4), content: `Ya entré con ${FAKE} gracias` },
  { conversationId: 'bbbbbbbb-2', createdAt: t(2), content: '¿Qué evalúa el examen?' },
];
REQS = [{ conversationId: 'aaaaaaaa-1', outcome: 'entregado', fullName: 'DOCENTE FICTICIA UNO', exam: 'DIAGNOSTIC', participantId: 'p1', createdAt: t(3) }];
CASES = [{ conversationId: 'bbbbbbbb-2', caseNumber: 7, stage: 'Quejas', fullName: 'Docente Ficticio Dos', programa: 'evento_edomex', updatedAt: t(6), status: 'asignado', assignedName: 'Asesora Dos',
  attempts: [{ nombre: 'Asesora Uno', assignedAt: t(2), result: 'no_confirmo' }, { nombre: 'Asesora Dos', assignedAt: t(5), result: 'esperando' }] }];

let r = await m.syncDocentes(t(10));
assert.deepStrictEqual(CALLS.slice(0, 2).map((c) => c[0]), ['create', 'update']); assert.deepStrictEqual(SHEET[0], H);
ok('crea la pestaña "Docentes" con sus encabezados si no existe');
assert.strictEqual(r.appended, 2); assert.strictEqual(SHEET.length, 3);
ok('una fila por docente en modo evento (escalado o no); la conversación comercial no entra');
const a = rowOf(1);
assert.strictEqual(a.ID, 'aaaaaaaa'); assert.strictEqual(a['Teléfono (últimos 4)'], "'…1111"); assert.strictEqual(a['Nombre que dio'], "'DOCENTE FICTICIA UNO");
assert.strictEqual(a['Código'], "'Entregado"); assert.strictEqual(a.Examen, "'Diagnóstico"); assert.strictEqual(a.Grupo, "'2");
assert.strictEqual(a['Mensajes del docente'], '2'); assert.strictEqual(a['Primer mensaje (CDMX)'], "'2026-11-30 21:01");
assert.ok(!JSON.stringify(SHEET).includes(FAKE) && a['Último mensaje del docente'].includes('[código]'));
assert.strictEqual(a['Conversación completa'], "'https://grupo-work-study-production.up.railway.app/panel/lead/ox/41"); assert.strictEqual(rowOf(2)['Conversación completa'], '');
ok('fila con link a la conversación completa en el panel, nombre, estado del código, examen y grupo — nunca el código (se enmascara en el texto del docente)');
const b = rowOf(2);
assert.strictEqual(b['Casos escalados'], "'#7 Quejas"); assert.strictEqual(b['Nombre que dio'], "'Docente Ficticio Dos"); assert.strictEqual(b.Estado, "'Salió al menú"); assert.strictEqual(b['Código'], '');
ok('docente sin consulta de código: casos escalados y estado');

CALLS.length = 0;
CONVS[0].lastMessageAt = t(20); MSGS.push({ conversationId: 'aaaaaaaa-1', createdAt: t(19), content: 'otra duda' });
r = await m.syncDocentes(t(21));
assert.strictEqual(r.updated, 1); assert.strictEqual(r.appended, 0); assert.strictEqual(SHEET.length, 3);
assert.deepStrictEqual(CALLS, [['batch', 1]]); assert.strictEqual(rowOf(1)['Mensajes del docente'], '3');
ok('upsert por ID en UNA llamada de escritura; sin duplicar filas');

const b2 = rowOf(2);
assert.strictEqual(b2['Asesores avisados'], "'1 · Asesora 21:02 ✗ → Asesora 21:05 ⏳"); assert.strictEqual(b2['Atendió'], "'— · esperando ATIENDO");
ok('escalado: cadena de asesores avisados y quién atendió');
// ATIENDO + LISTO sin que el docente escriba de nuevo → la fila se actualiza igual
Object.assign(CASES[0], { updatedAt: t(40), status: 'resuelto', confirmedBy: 'Asesora Dos', confirmedAt: t(36), resolvedAt: t(39), attempts: [CASES[0].attempts[0], { ...CASES[0].attempts[1], result: 'confirmo' }] });
r = await m.syncDocentes(t(41));
assert.strictEqual(r.updated, 1);
assert.strictEqual(rowOf(2)['Atendió'], "'Asesora Dos 21:36 · resuelto 21:39"); assert.ok(rowOf(2)['Asesores avisados'].endsWith('✓'));
ok('ATIENDO/LISTO del asesor actualizan la fila aunque el docente no vuelva a escribir');

m._resetDocentesForTests(); FAIL = 99;
r = await m.syncDocentes(t(30));
assert.strictEqual(r.ok, false); assert.ok(LOGS.some(([lv]) => lv === 'error'));
FAIL = 0; r = await m.syncDocentes(t(31));
assert.strictEqual(r.ok, true);
ok('si Sheets falla, no lanza (el bot sigue) y en la siguiente pasada se recupera');

assert.strictEqual(m.scrub(`mi código ${FAKE} y el CCT 15EPR0001X`), 'mi código [código] y el CCT 15EPR0001X');
ok('enmascara códigos ABC-123-XYZ sin tocar CCT');
// pestaña existente con los 14 encabezados viejos → agrega las 2 columnas nuevas al final
m._resetDocentesForTests(); SHEET[0] = H.slice(0, 14); CALLS.length = 0;
await m.syncDocentes(t(50));
assert.deepStrictEqual(SHEET[0], H); assert.ok(CALLS.some((c) => c[0] === 'update' && /A1:Q1/.test(c[1])));
ok('pestaña ya creada: agrega las columnas nuevas al final sin mover las existentes');
const dupRec = m.docenteToRecord({ conv: { id: 'dddddddd-4', metadata: { evento: { activo: true } }, flowNode: 'evento' }, cases: [
  { caseNumber: 7, stage: 'No aparezco en lista', status: 'resuelto', confirmedBy: 'Asesora Uno', confirmedAt: t(1), resolvedAt: t(9), attempts: [] },
  { caseNumber: 8, stage: 'No aparezco en lista', status: 'duplicado', duplicateOf: 7, attempts: [] }] });
assert.ok(dupRec['Casos escalados'].includes('#8 No aparezco en lista (duplicado de #7)') && dupRec['Atendió'].includes('#8 — · duplicado de #7'), JSON.stringify(dupRec));
ok('docente con caso duplicado: se marca "duplicado de #N"');
const conLlave = m.docenteToRecord({ conv: { id: '33333333-3333-3333-3333-333333333333', metadata: { evento: {} } }, ticket: 41, linkSecret: 'llave' });
assert.match(conLlave['Conversación completa'], /^'https:\/\/grupo-work-study-production\.up\.railway\.app\/panel\/c\/33333333-3333-3333-3333-333333333333\/[A-Za-z0-9_-]{43}$/);
ok('con PANEL_LINK_SECRET: link firmado sin login a esa conversación');
console.log(`\nTODAS las verificaciones de la pestaña Docentes pasaron ✅ (${pass})`);
