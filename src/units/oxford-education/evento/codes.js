/**
 * Evento Edomex — consulta de código DETERMINÍSTICA (sin LLM).
 * Da el código solo si nombre completo Y correo coinciden con la MISMA fila.
 * Nunca escribe el código en logs ni en la bitácora (event_code_requests).
 */
import prisma from '../../../core/database/client.js';

export const MAX_FALLIDOS_HORA = 3;
export const EVENT_LINK = 'https://oxfordeducation.assessmentq.com/code';

export function normName(s) {
  return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase()
    .replace(/[^A-ZÑ ]/g, ' ').replace(/\s+/g, ' ').trim();
}
export const normEmail = (s) => String(s || '').toLowerCase().replace(/\s+/g, '');
const tokensKey = (n) => normName(n).split(' ').filter(Boolean).sort().join(' ');

/** Todos los tokens de nombre y apellidos deben coincidir (sin importar orden, acentos ni mayúsculas). */
export function nameMatches(input, stored) {
  const a = tokensKey(input);
  return a.length > 0 && a === tokensKey(stored);
}

const FILLER = new Set(['MI', 'NOMBRE', 'COMPLETO', 'ES', 'SOY', 'CORREO', 'ELECTRONICO', 'REGISTRADO', 'EMAIL', 'MAIL', 'Y', 'HOLA',
  'TEACHER', 'BUENAS', 'BUENOS', 'TARDES', 'DIAS', 'NOCHES', 'ME', 'LLAMO', 'CON', 'EL', 'QUE', 'REGISTRARON', 'MAESTRA', 'MAESTRO',
  'PROFESORA', 'PROFESOR', 'GRACIAS', 'AQUI', 'ESTA', 'ESTE', 'SON', 'MIS', 'DATOS', 'PERO', 'NO', 'LLEGO', 'CODIGO', 'POR', 'FAVOR',
  'NECESITO', 'QUIERO', 'DAME', 'PASAME', 'MANDAME', 'ENVIAME', 'AYUDA', 'AYUDAS', 'PUEDES', 'PODRIAS', 'BUSCAR', 'BUSCA', 'REENVIAR', 'OLVIDE',
  'PERDI', 'TENGO', 'ENCUENTRO', 'ACCESO', 'EXAMEN', 'DIAGNOSTICO', 'CERTIFICACION', 'PARA', 'YA', 'HA', 'OTRA', 'VEZ', 'OIGA', 'OK', 'SI', 'MIO',
  'CUAL', 'ES', 'REGISTRE', 'USE', 'PROFE', 'MISS', 'GMAIL', 'HOTMAIL', 'OUTLOOK', 'COM', 'MX']);

/** Saca correo y nombre de un mensaje libre ("Soy Ana López Pérez, ana@x.com"). */
const INTERROGATIVAS = /^(que|qu[eé]|como|c[oó]mo|cuando|cu[aá]ndo|donde|d[oó]nde|cual|cu[aá]l|cuales|cu[aá]les|cuanto|cu[aá]nto|cuantos|por que|porque|para que|quien|qui[eé]n|puedo|puedes|hay|se puede|tengo que|debo|es|son|me|mi|el|la|los|las|si|no|ya|hola|oye|oiga|y)\b/i;

/** ¿El mensaje parece una pregunta o una frase, no un dato? (sin correo) */
export function looksLikeQuestion(text) {
  const raw = String(text || '').trim();
  const t = raw.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  if (/[?¿]/.test(raw)) return true;
  if (INTERROGATIVAS.test(t)) return true;
  return t.split(/\s+/).filter(Boolean).length > 7;
}

export function parseNameEmail(text) {
  const t = String(text || '').replace(/\s*@\s*/g, '@');
  const m = /[A-Za-z0-9._%+\-ñÑ]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/.exec(t);
  const email = m ? normEmail(m[0]) : null;
  const rest = m ? t.replace(m[0], ' ') : t;
  const tokens = normName(rest).split(' ').filter((w) => w && !FILLER.has(w));
  // Sin correo, una pregunta o frase larga NO es un nombre ("¿Qué va a evaluar el examen?").
  const name = tokens.length >= 2 && tokens.length <= 7 && (email || !looksLikeQuestion(rest)) ? tokens.join(' ') : null;
  return { name, email };
}

/** ¿Pide su código? (sin LLM) */
export function wantsCode(text) {
  const t = normName(text).toLowerCase();
  // El "código de salida" de SEB (pantalla roja) no es el código de examen.
  if (/salida|\bseb\b|pantalla roja|safe exam|desbloque/.test(t)) return false;
  return /\bcodigo\b/.test(t) && /(no me llego|no me ha llegado|perdi|reenv|cual es|dame|necesito|no tengo|olvide|no encuentro|recuper|pasame|mandame|enviame|envien|mi codigo|buscar|consult)/.test(t);
}

/** "1", "diagnóstico", "2", "certificación" → etiqueta de examen, o null. */
export function examChoice(text, exams) {
  const t = normName(text).toLowerCase();
  const n = /^\s*(\d)\s*[.)-]?\s*$/.exec(String(text || ''));
  if (n) return exams[Number(n[1]) - 1] || null;
  return exams.find((e) => t.includes(normName(e).toLowerCase().slice(0, 6))) || null;
}

export async function listLoaded() {
  return (await prisma.eventParticipant.count().catch(() => 0)) > 0;
}

export async function recentFailures(phone, now = new Date()) {
  return prisma.eventCodeRequest.count({
    where: { phone, outcome: 'fallido', createdAt: { gte: new Date(now.getTime() - 3600_000) } },
  }).catch(() => 0);
}

export async function logRequest(data) {
  try { await prisma.eventCodeRequest.create({ data }); } catch { /* la bitácora nunca tumba el turno */ }
}

/**
 * Busca por nombre + correo.
 * @returns {{kind:'match', rows}|{kind:'solo_nombre'|'solo_correo'|'ninguno'}}
 */
export async function lookup(name, email) {
  const byEmail = await prisma.eventParticipant.findMany({ where: { emailNorm: normEmail(email) } });
  const both = byEmail.filter((r) => nameMatches(name, r.fullName));
  if (both.length) return { kind: 'match', rows: both };
  if (byEmail.length) return { kind: 'solo_correo' };
  const key = normName(name);
  const byName = await prisma.eventParticipant.findMany({ where: { nameNorm: key } });
  const byNameTokens = byName.length ? byName : (await prisma.eventParticipant.findMany({ where: { nameNorm: { contains: key.split(' ')[0] } }, take: 200 }))
    .filter((r) => nameMatches(name, r.fullName));
  if (byNameTokens.length) return { kind: 'solo_nombre' };
  return { kind: 'ninguno' };
}

export function codeMessage(row) {
  const exam = row.exam ? ` de ${row.exam}` : '';
  return `Hola, teacher. Tu código${exam} es: *${row.code}*\n\n`
    + `1. Abre ${EVENT_LINK} en Google Chrome.\n`
    + '2. Escribe el código tal como viene (formato ABC-123-XYZ) y da clic en "Continuar".\n'
    + '3. Si aparece "¿Tiene una cuenta? Acceder", ignóralo: entras solo con tu código.\n\n'
    + 'Tips: cuida 0/O, 1/I, 5/S y 8/B; escríbelo a mano en lugar de copiar y pegar; si falla, refresca la página o prueba otro navegador. '
    + 'El código solo funciona dentro de las fechas de tu correo. ¿Te ayudo con algo más?';
}

export const TXT_PEDIR_DATOS = 'Hola, teacher. Los códigos se enviaron por correo con el título "Welcome to Oxford TCC"; revisa también spam o correo no deseado. '
  + 'Si no lo encuentras, compárteme tu nombre completo (nombre y apellidos) y el correo con el que te registraron, y lo busco.';
export const TXT_PEDIR_CORREO = 'Gracias, teacher. ¿Me compartes también el correo con el que te registraron?';
export const TXT_PEDIR_NOMBRE = 'Gracias, teacher. ¿Me compartes también tu nombre completo, con nombre y apellidos, tal como te registraron?';
export const TXT_NO_ENCONTRADO = 'Hola, teacher. No te encuentro con esos datos. Revisa que el nombre esté completo (nombre y apellidos) y que el correo sea el que registraste, y mándamelos de nuevo.';
export const TXT_PENDIENTE = 'Gracias, teacher. Ya registré tu nombre y correo para verificarlos; en cuanto lo confirme te escribo por aquí con tu código. Mientras tanto, revisa spam y busca "Welcome to Oxford TCC".';
export const examQuestion = (exams) => `Hola, teacher. Encontré más de un examen con tus datos. ¿De cuál necesitas el código?\n${exams.map((e, i) => `${i + 1}.- ${e}`).join('\n')}`;
