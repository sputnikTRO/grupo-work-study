/**
 * Evento Edomex — consulta de código DETERMINÍSTICA (sin LLM).
 * Regla del cliente: nombre idéntico = TODOS los nombres y AMBOS apellidos
 * (First name + Last name de la lista "Sign-in codes"); el orden puede ser
 * nombre+apellidos o apellidos+nombre. Sin correo. Coincidencia parcial no
 * da el código ni revela que existe. El primer WhatsApp que recibe un código
 * queda ligado a ese docente+examen.
 * Nunca escribe el código en logs ni en la bitácora (event_code_requests).
 */
import prisma from '../../../core/database/client.js';
import { SEB_MANUAL, SEB_VIDEO_INSTALACION, ZOOM_SPEAKING, ZOOM_SPEAKING_ID } from './prompt.js';

export const MAX_FALLIDOS_HORA = 3;
export const MAX_INTENTOS_NOMBRE = 2;
export const EVENT_LINK = 'https://oxfordeducation.assessmentq.com/code';

/** Mayúsculas, sin acentos, ñ→N, sin puntos ni signos, espacios simples. */
export function normName(s) {
  return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase()
    .replace(/[^A-Z ]/g, ' ').replace(/\s+/g, ' ').trim();
}
export const normEmail = (s) => String(s || '').toLowerCase().replace(/\s+/g, '');
const FILLER = new Set(['MI', 'NOMBRE', 'COMPLETO', 'ES', 'SOY', 'CORREO', 'ELECTRONICO', 'REGISTRADO', 'EMAIL', 'MAIL', 'Y', 'HOLA',
  'TEACHER', 'BUENAS', 'BUENOS', 'TARDES', 'DIAS', 'NOCHES', 'ME', 'LLAMO', 'CON', 'EL', 'QUE', 'REGISTRARON', 'MAESTRA', 'MAESTRO',
  'PROFESORA', 'PROFESOR', 'GRACIAS', 'AQUI', 'ESTA', 'ESTE', 'SON', 'MIS', 'DATOS', 'PERO', 'NO', 'LLEGO', 'CODIGO', 'POR', 'FAVOR',
  'NECESITO', 'QUIERO', 'DAME', 'PASAME', 'MANDAME', 'ENVIAME', 'AYUDA', 'AYUDAS', 'PUEDES', 'PODRIAS', 'BUSCAR', 'BUSCA', 'REENVIAR', 'OLVIDE',
  'PERDI', 'TENGO', 'ENCUENTRO', 'ACCESO', 'EXAMEN', 'DIAGNOSTICO', 'CERTIFICACION', 'PARA', 'YA', 'HA', 'OTRA', 'VEZ', 'OIGA', 'OK', 'SI', 'MIO',
  'CUAL', 'ES', 'REGISTRE', 'USE', 'PROFE', 'MISS', 'GMAIL', 'HOTMAIL', 'OUTLOOK', 'COM', 'MX',
  'CONTRASENA', 'PASSWORD', 'CLAVE', 'USUARIO', 'O', 'ESTA', 'APARECE', 'APAREZCO', 'LISTA', 'ENTRAR']);

const nameTokens = (n) => normName(n).split(' ').filter((w) => w && !FILLER.has(w));
/** Llave de búsqueda: tokens ordenados (mismo cálculo para la lista y para lo que escribe el docente). */
export const nameKey = (n) => nameTokens(n).sort().join(' ');

/** Todos los tokens de nombres y apellidos deben coincidir (sin importar orden, acentos, ñ, puntos ni mayúsculas). */
export function nameMatches(input, stored) {
  const a = nameKey(input);
  return a.length > 0 && a === nameKey(stored);
}

/** ¿Lo que escribió es parte del nombre registrado (le falta un nombre o un apellido)? */
export function partialMatch(input, stored) {
  const a = nameTokens(input); const b = nameTokens(stored);
  if (a.length < 2 || a.length >= b.length) return false;
  const pool = [...b];
  for (const t of a) { const i = pool.indexOf(t); if (i < 0) return false; pool.splice(i, 1); }
  return true;
}

/** Saca correo y nombre de un mensaje libre ("Soy Ana López Pérez, ana@x.com"). */
const INTERROGATIVAS = /^(que|qu[eé]|como|c[oó]mo|cuando|cu[aá]ndo|donde|d[oó]nde|cual|cu[aá]l|cuales|cu[aá]les|cuanto|cu[aá]nto|cuantos|por que|porque|para que|quien|qui[eé]n|puedo|puedes|hay|se puede|tengo que|debo|es|son|me|mi|el|la|los|las|si|no|ya|hola|oye|oiga|y)\b/i;

const INTERROGATIVAS_FUERTES = /^(que|qu[eé]|como|c[oó]mo|cuando|cu[aá]ndo|donde|d[oó]nde|cual|cu[aá]l|cuanto|cu[aá]nto|por qu[eé]|porque|para qu[eé]|puedo|puedes|hay|se puede|tengo que|debo|ya|no|si|s[ií])\b/i;

/** ¿El mensaje parece una pregunta o una frase, no un dato? (sin correo) */
export function looksLikeQuestion(text) {
  const raw = String(text || '').trim();
  const t = raw.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  if (/[?¿]/.test(raw)) return true;
  if (INTERROGATIVAS.test(t)) return true;
  return t.split(/\s+/).filter(Boolean).length > 7;
}

const INTRO = /^\s*(hola|buen[oa]s? (dias|tardes|noches)|teacher|,|\.|\s)*\s*(mi nombre( completo)? es|me llamo|soy|nombre completo:?|nombre:?)\s*/i;

/**
 * @param {boolean} [expecting] — ya le pedimos su nombre: "Mi nombre es …" o un nombre largo
 *   (4 nombres + 2 apellidos) cuentan como nombre; una pregunta sigue sin contar.
 */
export function parseNameEmail(text, expecting = false) {
  const t = String(text || '').replace(/\s*@\s*/g, '@');
  const m = /[A-Za-z0-9._%+\-ñÑ]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/.exec(t);
  const email = m ? normEmail(m[0]) : null;
  let rest = m ? t.replace(m[0], ' ') : t;
  if (expecting) rest = rest.replace(INTRO, '');
  // "mi código del diagnóstico / de la certificación": el "del"/"de la" no es parte del nombre (sin tocar "María del Carmen").
  rest = rest.replace(/\b(?:del|de la|de|para el|para la)\s+(?:examen\s+(?:de\s+)?)?(?:diagn[oó]stico|certificaci[oó]n)\b/gi, ' ');
  // "No está, mi nombre es Rosa …": lo que sigue a "mi nombre es / me llamo" es el nombre, esté donde esté.
  const dicho = /\b(?:mi nombre(?: completo)? es|me llamo)\b[\s:,]*(.+)$/i.exec(rest);
  if (dicho) rest = dicho[1];
  const tokens = normName(rest).split(' ').filter((w) => w && !FILLER.has(w));
  // Una pregunta o frase NO es un nombre ("¿Qué va a evaluar el examen?").
  const question = dicho ? /[?¿]/.test(rest) : expecting ? /[?¿]/.test(rest) || INTERROGATIVAS_FUERTES.test(rest.trim()) : looksLikeQuestion(rest);
  const name = tokens.length >= 2 && tokens.length <= 10 && (email || !question) ? tokens.join(' ') : null;
  return { name, email };
}

/** ¿Pide su código? (sin LLM) */
export function wantsCode(text) {
  const t = normName(text).toLowerCase();
  // El "código de salida" / contraseña para salir de SEB (pantalla roja) no es el código de examen.
  if (/salida|salir|\bseb\b|pantalla roja|safe exam|desbloque/.test(t)) return false;
  // Muchos docentes le dicen "contraseña", "clave" o "password" al código.
  const palabra = /\b(codigo|contrasena|password|clave)\b/.test(t);
  return palabra && /(no me llego|no me ha llegado|perdi|reenv|cual es|dame|necesito|no tengo|olvide|no encuentro|recuper|pasame|mandame|enviame|envien|mi codigo|mi contrasena|mi clave|mi password|buscar|consult)/.test(t);
}

/** "1", "diagnóstico", "2", "certificación" → etiqueta de examen, o null. */
export function examChoice(text, exams) {
  const t = normName(text).toLowerCase();
  const n = /^\s*(\d)\s*[.)-]?\s*$/.exec(String(text || ''));
  if (n) return exams[Number(n[1]) - 1] || null;
  return exams.find((e) => t.includes(normName(examLabel(e)).toLowerCase().slice(0, 6)) || t.includes(normName(e).toLowerCase().slice(0, 6))) || null;
}

/** Examen que el docente nombra en su mensaje ("mi código de certificación"); null si ninguno o los dos. */
export function mentionedExam(text) {
  const n = String(text || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const c = /certific/.test(n); const d = /diagnost/.test(n);
  return c && !d ? 'CERTIFICATION' : d && !c ? 'DIAGNOSTIC' : null;
}

/** ¿Hay códigos cargados de ese examen? */
export async function examLoaded(exam) {
  return (await prisma.eventParticipant.count({ where: { exam } }).catch(() => 0)) > 0;
}

export const txtNoEnLista = (exam) => `No te encuentro en la lista del examen de ${examLabel(exam)}, teacher. Para pasar tu caso a la coordinación, compárteme en un solo mensaje: tu correo, tu CCT o el nombre de tu escuela y tu municipio.`;

/** ¿Ese examen ya no tiene códigos cargados, pero hay lista de otro? (p. ej. Diagnóstico tras el cambio a Certificación) */
export async function examClosed(exam) {
  if (!(await listLoaded())) return false;
  return (await prisma.eventParticipant.count({ where: { exam } }).catch(() => 1)) === 0;
}

/** Texto para pedir el nombre; si el docente menciona el Diagnóstico y ya cerró, lo aclara primero. */
export async function askNameText(text) {
  const n = String(text || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  if (/diagnost/.test(n) && (await examClosed('DIAGNOSTIC'))) {
    return TXT_DIAGNOSTICO_CERRADO + TXT_PEDIR_DATOS.replace(/^Hola, teacher\. /, '');
  }
  return TXT_PEDIR_DATOS;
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
 * Busca por nombre completo (sin correo).
 * @returns {{kind:'match', rows}|{kind:'parcial', candidatos:number}|{kind:'ninguno'}}
 *   'match' puede traer filas de varios exámenes y filas ambiguous (homónimos).
 */
export async function lookup(name) {
  const key = nameKey(name);
  if (!key) return { kind: 'ninguno' };
  const rows = await prisma.eventParticipant.findMany({ where: { nameNorm: key } });
  if (rows.length) return { kind: 'match', rows };
  const toks = key.split(' ');
  const cands = (await prisma.eventParticipant.findMany({ where: { AND: toks.map((t) => ({ nameNorm: { contains: t } })) }, take: 50 }))
    .filter((r) => partialMatch(name, r.fullName));
  return cands.length ? { kind: 'parcial', candidatos: cands.length } : { kind: 'ninguno' };
}

/**
 * Liga el código al primer número que lo recibe. true = se puede entregar a este número.
 * Atómico: dos números a la vez → solo uno gana.
 */
export async function bindPhone(rowId, phone, now = new Date()) {
  const r = await prisma.eventParticipant.updateMany({
    where: { id: rowId, OR: [{ boundPhone: null }, { boundPhone: phone }] },
    data: { boundPhone: phone, boundAt: now },
  });
  return r.count === 1;
}

const EXAM_LABEL = { DIAGNOSTIC: 'Diagnóstico', CERTIFICATION: 'Certificación' };
export const examLabel = (e) => EXAM_LABEL[String(e || '').toUpperCase()] || e || '';

// Día del examen cuando la lista trae solo la hora (la de Certificación: "08:05").
const EXAM_DAY = { CERTIFICATION: 'jueves 3 de diciembre' };

/** Mensaje del código de Certificación: texto del cliente (2-dic); personalizado solo con el código y la hora del Speaking. */
export function certMessage(row) {
  const hora = row.schedule && /^\d{1,2}:\d{2}$/.test(row.schedule) ? `${row.schedule} h` : null;
  return '¡Hola, teacher! 👋\n\n'
    + 'Para completar tu proceso de certificación The Oxford TCC, es necesario que realices DOS PARTES DEL EXAMEN. Ambas son obligatorias para obtener tu certificado de dominio del idioma.\n\n'
    + '1. EXAMEN EN PLATAFORMA\n\n'
    + `Tu código de acceso es: ${row.code}\n\n`
    + '📅 Fecha: jueves 3 de diciembre\n🕐 Horario disponible: de 12:01 a. m. a 7:00 p. m.\n\n'
    + 'Para realizarlo, sigue estos pasos:\n\n'
    + 'Instala Safe Exam Browser (SEB) siguiendo el manual o video de instalación:\n\n'
    + `Manual (PDF): ${SEB_MANUAL}\n\nVideo: ${SEB_VIDEO_INSTALACION}\n\n`
    + 'Abre el navegador Mozilla Firefox.\n\n'
    + `Ingresa a: ${EVENT_LINK}\n\n`
    + 'Introduce tu código de acceso y da clic en «Continuar».\n\n'
    + 'Sigue las instrucciones que aparecen en pantalla para completar tu examen. Recuerda que en este proceso también es indispensable contar con el Navegador Seguro (SEB) que usaste durante tu diagnóstico.\n\n'
    + '2. EVALUACIÓN ORAL | SPEAKING POR ZOOM\n\n'
    + 'Además del examen en plataforma, deberás presentar tu evaluación oral (Speaking) mediante Zoom.\n\n'
    + `📅 Fecha: jueves 3 de diciembre\n🕐 Hora: ${hora || 'la que viene en tu correo'}\n\n`
    + `🔗 Enlace para conectarte:\n${ZOOM_SPEAKING}\n\nID de reunión: ${ZOOM_SPEAKING_ID}\n\n`
    + '⚠️ ¡MUY IMPORTANTE!\n\n'
    + 'El examen en plataforma estará disponible únicamente el 3 de diciembre, de 12:01 a. m. a 7:00 p. m.\n\n'
    + `${hora ? `La hora de las ${hora}` : 'La hora de tu cita'} corresponde exclusivamente a tu evaluación oral (Speaking) por Zoom.\n\n`
    + 'Recuerda que debes completar ambas partes del examen: las cuatro habilidades en plataforma y la evaluación oral por Zoom. Si por alguna razón se te pasó tu horario de evaluación oral por Zoom, ¡no te preocupes! Podrás ingresar nuevamente a la misma liga de Zoom para realizar tu evaluación en otro horario, siempre y cuando sea antes de las 2:00 p. m. del jueves 3 de diciembre. 💚\n\n'
    + 'Es indispensable realizar las dos evaluaciones para concluir tu proceso de certificación y obtener tu nivel de inglés.\n\n'
    + '¡Mucho éxito, teacher! 💚';
}

export function codeMessage(row) {
  if (String(row.exam || '').toUpperCase() === 'CERTIFICATION') return certMessage(row);
  const exam = row.exam ? ` del examen ${examLabel(row.exam)}` : '';
  const dia = EXAM_DAY[String(row.exam || '').toUpperCase()];
  const horario = row.schedule ? `Tu horario asignado: *${/^\d{1,2}:\d{2}$/.test(row.schedule) && dia ? `${dia} a las ${row.schedule} h` : `${row.schedule} h`}*\n` : '';
  return `Hola, teacher. Tu código${exam} es: *${row.code}*\n${horario}\n`
    + '1. Antes de entrar, instala Safe Exam Browser (SEB) siguiendo el manual o el video de instalación:\n'
    + `   Manual (PDF): ${SEB_MANUAL}\n   Video: ${SEB_VIDEO_INSTALACION}\n`
    + `2. Abre ${EVENT_LINK} en Google Chrome.\n`
    + '3. Escribe el código tal como viene (formato ABC-123-XYZ), da clic en "Continuar" y sigue las instrucciones en pantalla.\n'
    + '4. Si aparece "¿Tiene una cuenta? Acceder", ignóralo: entras solo con tu código.\n\n'
    + 'Tips: cuida 0/O, 1/I, 5/S y 8/B; escríbelo a mano en lugar de copiar y pegar; si falla, refresca la página. '
    + 'El código solo funciona dentro de las fechas de tu correo. ¿Te ayudo con algo más?';
}

export const TXT_PEDIR_DATOS = 'Hola, teacher. Los códigos se enviaron por correo con el título "Welcome to Oxford TCC"; revisa también spam o correo no deseado. '
  + 'Si no lo encuentras, escríbeme tu nombre completo: primero tu nombre o nombres y después tus dos apellidos, y lo busco.';
// Mismo texto para coincidencia parcial y para "no existe": no revela si el docente está en la lista.
export const TXT_NOMBRE_COMPLETO = 'No encontré ese nombre, teacher. Escríbelo otra vez revisando la ortografía: primero todos tus nombres y después tus dos apellidos, con acentos si los lleva.';
// El Diagnóstico ya cerró cuando la lista cargada ya no tiene filas de ese examen (ver examClosed).
export const TXT_DIAGNOSTICO_CERRADO = 'Hola, teacher. El examen Diagnóstico ya cerró; por este medio solo entrego los códigos del examen de Certificación. ';
export const TXT_PEDIR_DATOS_CASO = 'No te encuentro con ese nombre, teacher. Para pasar tu caso a la coordinación, compárteme en un solo mensaje: tu correo, tu CCT o el nombre de tu escuela y tu municipio.';
export const TXT_PEDIR_DATOS_REVISION = 'Por seguridad no puedo enviar ese código por este medio, teacher. Para que la mesa de ayuda lo revise, compárteme en un solo mensaje: tu correo, tu CCT o el nombre de tu escuela y tu municipio.';
export const TXT_PENDIENTE = 'Gracias, teacher. Ya registré tu nombre para verificarlo; en cuanto lo confirme te escribo por aquí con tu código. Mientras tanto, revisa spam y busca "Welcome to Oxford TCC".';
export const examQuestion = (exams) => `Hola, teacher. ¿De cuál examen necesitas el código?\n${exams.map((e, i) => `${i + 1}.- ${examLabel(e)}`).join('\n')}`;
