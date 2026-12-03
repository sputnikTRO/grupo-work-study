/**
 * Evento Edomex — lectura y validación de la lista de participantes (.xlsx/.csv).
 * Sin efectos: lo usan load-event-list.mjs y sus pruebas.
 */
import fs from 'node:fs';
import { normName, normEmail, nameKey } from '../../src/units/oxford-education/evento/codes.js';

const key = (h) => String(h || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

// Encabezado normalizado → campo. Se mapea por nombre, no por posición.
const ALIASES = {
  fullName: ['nombre completo', 'nombre del docente', 'docente', 'participante', 'nombre completo del docente', 'name', 'full name'],
  nombre: ['nombre', 'nombres', 'nombre s', 'first name', 'first names', 'firstname'],
  paterno: ['apellido paterno', 'primer apellido', 'paterno'],
  materno: ['apellido materno', 'segundo apellido', 'materno'],
  apellidos: ['apellidos', 'last name', 'last names', 'lastname', 'surname', 'surnames'],
  email: ['correo', 'correo electronico', 'email', 'e mail', 'mail', 'correo registrado'],
  code: ['codigo', 'code', 'codigo de acceso', 'clave', 'codigo examen', 'sign in code', 'signin code', 'sign in codes'],
  exam: ['examen', 'evaluacion', 'tipo de examen', 'fase', 'tipo', 'prueba'],
  cct: ['cct', 'clave cct', 'escuela', 'cct o escuela', 'centro de trabajo'],
  municipio: ['municipio'],
  group: ['grupo', 'group'],
  schedule: ['horario', 'hora', 'time', 'schedule', 'hora del examen'],
};

export function mapHeaders(headers) {
  const map = {};
  headers.forEach((h, i) => {
    const k = key(h);
    for (const [field, names] of Object.entries(ALIASES)) if (names.includes(k) && map[field] === undefined) map[field] = i;
  });
  return map;
}

function parseCsv(text) {
  const rows = []; let row = []; let cell = ''; let q = false;
  const sep = (text.split('\n')[0].match(/;/g) || []).length > (text.split('\n')[0].match(/,/g) || []).length ? ';' : ',';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (ch === '"') q = false; else cell += ch; continue; }
    if (ch === '"') q = true;
    else if (ch === sep) { row.push(cell); cell = ''; }
    else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (ch !== '\r') cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((c) => String(c).trim()));
}

/** Examen y grupo desde el nombre del archivo ("… - GRUPO 1 - DIAGNOSTIC_Sign-in codes.xlsm"). */
export function examGroupFromName(file) {
  const base = String(file).split('/').pop().toUpperCase();
  const exam = /CERTIFICA/.test(base) ? 'CERTIFICATION' : /DIAGNOS/.test(base) ? 'DIAGNOSTIC' : null;
  const g = /GRUPO\s*[-_ ]?\s*(\d+)/.exec(base) || /GROUP\s*[-_ ]?\s*(\d+)/.exec(base);
  return { exam, group: g ? g[1] : null };
}

/** Texto de una celda. Una hora sola de Excel (fecha 1899-12-30) → "HH:MM"; una fecha con hora → "AAAA-MM-DD HH:MM". */
export function cellText(v) {
  if (v instanceof Date) {
    const hm = `${String(v.getUTCHours()).padStart(2, '0')}:${String(v.getUTCMinutes()).padStart(2, '0')}`;
    return v.getUTCFullYear() < 1901 ? hm : `${v.toISOString().slice(0, 10)} ${hm}`;
  }
  if (v && typeof v === 'object') return String(v.text ?? v.result ?? (v.richText ? v.richText.map((t) => t.text).join('') : ''));
  return String(v ?? '');
}

export async function readTable(file) {
  if (/\.csv$/i.test(file)) return parseCsv(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  const ExcelJS = (await import('exceljs')).default;
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(file); // .xlsx y .xlsm (las macros se ignoran)
  const ws = wb.worksheets.find((w) => key(w.name) === 'sign in codes') || wb.worksheets[0];
  const rows = [];
  ws.eachRow({ includeEmpty: false }, (r) => {
    rows.push(r.values.slice(1).map(cellText));
  });
  return rows;
}

const CODE_RE = /^[A-Z0-9]{9}$/;
export const codeChars = (c) => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

/**
 * Filas → participantes + problemas. Nunca imprime códigos.
 * @param {{exam?:string, group?:string}} [opts] examen/grupo para todo el archivo (si no trae columna de examen).
 */
export function buildParticipants(table, opts = {}) {
  const [headers, ...data] = table;
  const m = mapHeaders(headers);
  const missing = [];
  if (m.code === undefined) missing.push('código');
  if (m.fullName === undefined && m.nombre === undefined) missing.push('nombre');
  if (m.fullName === undefined && m.nombre !== undefined && m.apellidos === undefined && m.paterno === undefined) missing.push('apellidos');
  const out = [];
  const problems = { sinCodigo: [], codigoFormato: [], sinNombre: [], nombreCorto: [], nombreDuplicado: [], codigoDuplicado: [] };
  const seenName = new Map(); const seenCode = new Map();
  data.forEach((r, i) => {
    const line = i + 2;
    const get = (f) => (m[f] === undefined ? '' : String(r[m[f]] ?? '').trim());
    const fullName = (get('fullName') || [get('nombre'), get('paterno'), get('materno'), get('apellidos')].filter(Boolean).join(' ')).replace(/\s+/g, ' ').trim();
    const email = get('email'); const code = get('code').toUpperCase().trim();
    const exam = (opts.exam || get('exam') || '').toUpperCase();
    if (!fullName) problems.sinNombre.push(line);
    else if (nameKey(fullName).split(' ').length < 2) problems.nombreCorto.push(line);
    if (!code) problems.sinCodigo.push(line);
    else if (!CODE_RE.test(codeChars(code))) problems.codigoFormato.push(line);
    const nk = `${nameKey(fullName)}|${exam}`;
    if (fullName && seenName.has(nk)) problems.nombreDuplicado.push(`${seenName.get(nk)} y ${line}`); else seenName.set(nk, line);
    if (code && seenCode.has(codeChars(code))) problems.codigoDuplicado.push(`${seenCode.get(codeChars(code))} y ${line}`); else seenCode.set(codeChars(code), line);
    if (fullName && code) {
      const rowGroup = (/(\d+)/.exec(get('group')) || [])[1] || get('group');
      out.push({ fullName, nameNorm: nameKey(fullName), email: email || null, emailNorm: email ? normEmail(email) : null, exam, group: rowGroup || opts.group || '', code,
        cct: get('cct') || null, municipio: get('municipio') || null, schedule: get('schedule') || null, _line: line });
    }
  });
  // Mismo nombre completo en el mismo examen dentro del archivo → ambiguos (no se entregan por chat).
  const count = new Map(); for (const p of out) count.set(`${p.nameNorm}|${p.exam}`, (count.get(`${p.nameNorm}|${p.exam}`) || 0) + 1);
  for (const p of out) p.ambiguous = count.get(`${p.nameNorm}|${p.exam}`) > 1;
  return { headers, map: m, missing, participants: out, problems, total: data.length, normName };
}
