/**
 * Evento Edomex — detección de intención SIN LLM.
 * Desde el 11-dic-2026 al modo evento SOLO se entra con la opción 3 de filtro_previo
 * (isFiltroOption3). isStrongEventIntent / isWeakEventIntent ya no deciden la entrada;
 * se conservan por si el cliente vuelve a pedir la entrada directa.
 */
const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim();

const STRONG = [
  /\bcodigo\b/, /assessmentq/, /welcome to oxford/, /\bteacher\b/, /\bsecti\b/, /\bspeaking\b/, /\bzoom\b/,
  /no puedo (entrar|ingresar|acceder)/, /no me (llego|ha llegado|aparece)/, /\baudios?\b/, /\bedomex\b/,
  /estado de mexico/, /\bdocente/, /\bmaestr[oa]s?\b.*\b(examen|certificacion|codigo)/, /evaluacion diagnostica/,
  /\bdiagnostic[oa]\b/, /lpnp/, /licitacion/, /\bcct\b/, /reanudar/, /are you sure/,
  /\bseb\b/, /safe exam/, /navegador seguro/, /\binstal(ar|o|e|ado|ada|acion|ando|arlo|e)\b/, /pantalla roja/, /codigo de salida/,
];
const WEAK = [/\bexamen\b/, /certificacion/, /oxford tcc/, /\botcc\b/, /\bcenni\b/];

export function isStrongEventIntent(text) {
  const t = norm(text);
  return STRONG.some((r) => r.test(t));
}

export function isWeakEventIntent(text) {
  const t = norm(text);
  return WEAK.some((r) => r.test(t));
}

/** "Menú", "regresar", "volver al inicio" (y variantes cortas) → salir del modo evento. */
export function isEventExit(text, menuKeyword = false) {
  if (menuKeyword) return true;
  const t = norm(text).replace(/[^\w ]/g, '');
  return /^(regresar|volver|volver al inicio|regresar al inicio|regresar al menu|volver al menu|ir al menu|menu principal|inicio)$/.test(t);
}

/** Opción 3 de filtro_previo (número o etiqueta). */
export function isFiltroOption3(text) {
  const t = norm(text);
  return /^3[.)-]?$/.test(t) || /soy docente/.test(t);
}

export { norm };
