// Espejo de casos del evento en su hoja: mapeo por encabezado, upsert, sin códigos, fallo silencioso.
// node --experimental-test-module-mocks scripts/test-evento-hoja.mjs
import assert from 'node:assert';
import { mock } from 'node:test';
const noop = () => {}; const LOGS = [];
const logger = { info: (o, m) => LOGS.push(['info', m || o]), warn: noop, error: (o, m) => LOGS.push(['error', m || o]), debug: noop }; logger.child = () => logger;
const HEADERS = ['Caso', 'Fecha y hora (CDMX)', 'Tipo de caso', 'Quién decide', 'Nombre completo', 'Correo', 'Teléfono (últimos 4)', 'Examen / etapa', 'CCT o escuela', 'Municipio', 'Descripción', 'Capturas', 'Asesor/a asignado/a', 'Estado', 'Hora ATIENDO', 'Hora LISTO', 'Reasignaciones', 'Última actualización'];
let SHEET = [HEADERS.slice()]; let FAIL = 0; const CALLS = [];
let CASES = [];
mock.module('../src/utils/logger.js', { defaultExport: logger });
mock.module('../src/config/env.js', { namedExports: { env: { OXED_EVENT_CASES_SHEET_ID: 'sheet1', OXED_EVENT_CASES_TAB: '' } } });
mock.module('../src/core/database/client.js', { defaultExport: {
  supportCase: { findMany: async ({ where }) => CASES.filter((c) => c.programa === where.programa && (!where.updatedAt || c.updatedAt >= where.updatedAt.gte)) },
  caseAttachment: { groupBy: async () => [] },
} });
const maybeFail = () => { if (FAIL > 0) { FAIL--; throw new Error('Sheets caído'); } };
mock.module('../src/core/sheets/client.js', { namedExports: {
  getSpreadsheetMetadata: async () => { maybeFail(); return { title: 'Casos Evento OTCC Edomex', sheets: [{ title: 'Untitled' }] }; },
  readRange: async (_id, range) => { maybeFail(); CALLS.push(['read', range]); if (/!1:1$/.test(range)) return [SHEET[0]]; return SHEET.map((r) => [r[0]]); },
  updateRange: async (_id, range, values) => { maybeFail(); CALLS.push(['update', range]); const row = Number(/A(\d+):/.exec(range)[1]); SHEET[row - 1] = values[0]; },
  appendRows: async (_id, _tab, rows) => { maybeFail(); CALLS.push(['append', rows.length]); SHEET.push(...rows); },
} });
const m = await import('../src/units/oxford-education/evento/cases-sheet.js');
let pass = 0; const ok = (n) => { console.log('  ✓ ' + n); pass++; };
const caso = (n, extra = {}) => ({ id: 'c' + n, caseNumber: n, programa: 'evento_edomex', createdAt: new Date('2026-11-30T23:05:00Z'), updatedAt: new Date('2026-11-30T23:05:00Z'),
  stage: 'No aparezco en lista', motivo: 'Coordinación SECTI', fullName: 'Ana López Pérez', email: 'ana@ejemplo.mx', phone: '5215512345678',
  description: 'Examen: Diagnóstico; CCT: 15EPR0001X; Municipio: Toluca. No le llegó el correo', status: 'asignado', assignedName: 'Karen Méndez', attempts: [{}], ...extra });

assert.strictEqual(m.cdmx('2026-11-30T23:05:00Z'), '2026-11-30 17:05'); ok('fechas en CDMX con formato 2026-11-30 17:05');

const chk = await m.checkEventCasesSheet();
assert.deepStrictEqual(chk.missing, []); assert.strictEqual(chk.tab, 'Untitled'); ok('al arrancar: hoja accesible y encabezados correctos');

CASES = [caso(3), caso(4, { programa: 'ws' })];
let r = await m.syncEventCases(new Date('2026-11-30T23:06:00Z'));
assert.strictEqual(r.appended, 1); assert.strictEqual(SHEET.length, 2);
const row = Object.fromEntries(HEADERS.map((h, i) => [h, SHEET[1][i]]));
assert.strictEqual(row.Caso, '3'); assert.strictEqual(row['Fecha y hora (CDMX)'], "'2026-11-30 17:05"); assert.strictEqual(row['Teléfono (últimos 4)'], "'…5678");
assert.strictEqual(row['Examen / etapa'], "'Diagnóstico"); assert.strictEqual(row['CCT o escuela'], "'15EPR0001X"); assert.strictEqual(row.Municipio, "'Toluca");
assert.strictEqual(row['Quién decide'], "'Coordinación SECTI"); assert.strictEqual(row['Asesor/a asignado/a'], "'Karen Méndez");
assert.ok(!SHEET.flat().some((v) => /5215512345678|5512345678/.test(String(v))), 'sin teléfono completo');
ok('solo casos del evento (no W&S), columnas por nombre, teléfono con últimos 4');

CASES = [caso(3, { status: 'atendiendo', confirmedBy: 'Jorge Gil', confirmedAt: new Date('2026-11-30T23:07:00Z'), attempts: [{ nombre: 'Karen Méndez', assignedAt: '2026-11-30T23:04:00Z', result: 'no_confirmo' }, { nombre: 'Jorge Gil', assignedAt: '2026-11-30T23:06:00Z', result: 'confirmo' }], updatedAt: new Date('2026-11-30T23:07:00Z') }), caso(5, { updatedAt: new Date('2026-11-30T23:07:00Z') })];
r = await m.syncEventCases(new Date('2026-11-30T23:08:00Z'));
assert.strictEqual(r.updated, 1); assert.strictEqual(r.appended, 1); assert.strictEqual(SHEET.length, 3);
const r3 = Object.fromEntries(HEADERS.map((h, i) => [h, SHEET[1][i]]));
assert.strictEqual(r3.Estado, "'Atendiendo"); assert.strictEqual(r3['Hora ATIENDO'], "'2026-11-30 17:07"); assert.strictEqual(r3.Reasignaciones, "'1 · Karen 17:04 ✗ → Jorge 17:06 ✓", r3.Reasignaciones); assert.strictEqual(r3['Asesor/a asignado/a'], "'Jorge Gil");
ok('upsert por número de caso: actualiza la fila existente y agrega la nueva');

CASES = [caso(6, { updatedAt: new Date('2026-11-30T23:09:00Z') })]; FAIL = 99;
r = await m.syncEventCases(new Date('2026-11-30T23:10:00Z'));
assert.strictEqual(r.ok, false); assert.ok(LOGS.some(([l, msg]) => l === 'error' && /hoja/.test(String(msg))));
FAIL = 0; r = await m.syncEventCases(new Date('2026-11-30T23:11:00Z'));
assert.strictEqual(r.appended, 1, 'en la siguiente pasada se recupera el caso que no se pudo copiar');
ok('si Sheets falla: no truena, alerta en el log y se recupera en la siguiente pasada');

FAIL = 1; CASES = [caso(7, { updatedAt: new Date('2026-11-30T23:12:00Z') })];
r = await m.syncEventCases(new Date('2026-11-30T23:13:00Z'));
assert.strictEqual(r.appended, 1); ok('reintenta un fallo pasajero dentro de la misma pasada');

m._resetForTests(); SHEET = [HEADERS.filter((h) => h !== 'Municipio')];
const bad = await m.checkEventCasesSheet();
assert.deepStrictEqual(bad.missing, ['Municipio']); assert.ok(LOGS.some(([l, msg]) => l === 'error' && /encabezados/.test(String(msg))));
ok('encabezados distintos → alerta en el log sin detener el bot');

// Recorrido: sin confirmar, ATIENDO tardío fuera de la cadena y caso de prueba
assert.strictEqual(m.chainSummary({ attempts: [
  { nombre: 'Karen Méndez', assignedAt: '2026-11-30T23:04:00Z', result: 'no_confirmo' },
  { nombre: 'María José Rendón', assignedAt: '2026-11-30T23:07:00Z', result: 'no_confirmo' },
  { nombre: 'Jorge Gil', assignedAt: '2026-11-30T23:10:00Z', result: 'esperando' }] }), '2 · Karen 17:04 ✗ → María José 17:07 ✗ → Jorge 17:10 ⏳');
assert.strictEqual(m.chainSummary({ confirmedBy: 'Julio Gerner', confirmedAt: '2026-11-30T23:30:00Z', attempts: [
  { nombre: 'Karen Méndez', assignedAt: '2026-11-30T23:04:00Z', result: 'no_confirmo' },
  { nombre: 'Julio Gerner', assignedAt: '2026-11-30T23:19:00Z', result: 'no_confirmo' }] }), '1 · Karen 17:04 ✗ → Julio 17:19 ✗ → ATIENDO Julio 17:30');
assert.strictEqual(m.chainSummary({ attempts: [] }), '0');
ok('Reasignaciones con recorrido: a quién se avisó, a qué hora y quién respondió');

assert.strictEqual(m.caseToRecord(caso(8, { status: 'duplicado', duplicateOf: 7 })).Estado, "'Duplicado de #7");
ok('caso duplicado: Estado "Duplicado de #N"');
console.log(`\nTODAS las verificaciones de la hoja pasaron ✅ (${pass})`);
process.exit(0);
