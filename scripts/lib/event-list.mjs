/**
 * Evento Edomex — lectura y validación de la lista de participantes (.xlsx/.csv).
 * Sin efectos: lo usan load-event-list.mjs y sus pruebas.
 */
import fs from 'node:fs';
import { normName, normEmail } from '../../src/units/oxford-education/evento/codes.js';

const key = (h) => String(h || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

// Encabezado normalizado → campo. Se mapea por nombre, no por posición.
const ALIASES = {
  fullName: ['nombre completo', 'nombre del docente', 'docente', 'participante', 'nombre completo del docente'],
  nombre: ['nombre', 'nombres', 'nombre s'],
  paterno: ['apellido paterno', 'primer apellido', 'paterno'],
  materno: ['apellido materno', 'segundo apellido', 'materno'],
  apellidos: ['apellidos'],
  email: ['correo', 'correo electronico', 'email', 'e mail', 'mail', 'correo registrado'],
  code: ['codigo', 'code', 'codigo de acceso', 'clave', 'codigo examen'],
  exam: ['examen', 'evaluacion', 'tipo de examen', 'fase', 'tipo', 'prueba'],
  cct: ['cct', 'clave cct', 'escuela', 'cct o escuela', 'centro de trabajo'],
  municipio: ['municipio'],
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

export async function readTable(file) {
  if (/\.csv$/i.test(file)) return parseCsv(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  const ExcelJS = (await import('exceljs')).default;
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(file);
  const ws = wb.worksheets[0];
  const rows = [];
  ws.eachRow({ includeEmpty: false }, (r) => {
    rows.push(r.values.slice(1).map((v) => (v && typeof v === 'object' ? (v.text ?? v.result ?? (v.richText ? v.richText.map((t) => t.text).join('') : '')) : v ?? '')).map(String));
  });
  return rows;
}

const CODE_RE = /^[A-Z0-9]{9}$/;
export const codeChars = (c) => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

/** Filas → participantes + problemas. Nunca imprime códigos. */
export function buildParticipants(table) {
  const [headers, ...data] = table;
  const m = mapHeaders(headers);
  const missing = [];
  if (m.email === undefined) missing.push('correo');
  if (m.code === undefined) missing.push('código');
  if (m.fullName === undefined && m.nombre === undefined) missing.push('nombre');
  const out = []; const problems = { sinCodigo: [], codigoFormato: [], sinCorreo: [], sinNombre: [], duplicados: [] };
  const seen = new Map();
  data.forEach((r, i) => {
    const line = i + 2;
    const get = (f) => (m[f] === undefined ? '' : String(r[m[f]] ?? '').trim());
    const fullName = (get('fullName') || [get('nombre'), get('paterno'), get('materno'), get('apellidos')].filter(Boolean).join(' ')).replace(/\s+/g, ' ').trim();
    const email = get('email'); const code = get('code').toUpperCase().trim(); const exam = get('exam');
    if (!fullName) problems.sinNombre.push(line);
    if (!email) problems.sinCorreo.push(line);
    if (!code) problems.sinCodigo.push(line);
    else if (!CODE_RE.test(codeChars(code))) problems.codigoFormato.push(line);
    const dupKey = `${normEmail(email)}|${key(exam)}`;
    if (email && seen.has(dupKey)) problems.duplicados.push(`${seen.get(dupKey)} y ${line}`); else seen.set(dupKey, line);
    if (fullName && email && code) {
      out.push({ fullName, nameNorm: normName(fullName), email, emailNorm: normEmail(email), exam, code, cct: get('cct') || null, municipio: get('municipio') || null });
    }
  });
  return { headers, map: m, missing, participants: out, problems, total: data.length };
}
