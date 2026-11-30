import logger from '../../utils/logger.js';
import { isEventConversation } from './evento/flow.js';
import prisma from '../../core/database/client.js';
import { env } from '../../config/env.js';
import * as oxfordLeadService from './lead.service.js';
import * as messageService from '../../services/message.service.js';
import * as store from './store.js';
import { sendTextMessage } from './whatsapp.js';
import { HANDOFF_MEETING_URL } from './prompts.js';
import { resolveZona, zonaAdvisors, CDMX_SENTINEL, CDMX_ZONAS } from './advisor-zones.js';
import { handoffToTravel, isTravelProduct } from './travel-handoff.js';
import { notifyAdvisor, PRODUCT_LABELS } from './advisor-notify.js';
import { buildAssignmentFields, buildTeamAssignmentFields } from './advisor-sla.js';

/**
 * Oxford Education action tags
 *
 * The model embeds tags in its reply; we parse them, run side effects, and strip
 * them from the text the prospect sees.
 *   [DERIVAR_ASESOR:motivo]        → WARM handoff: resolve zona → advisor
 *                                    (round-robin), assign + notify the advisor by
 *                                    WhatsApp with a ticket, but DO NOT silence Ori
 *                                    — the conversation stays ACTIVE for general
 *                                    questions. Re-derivation is guarded (no
 *                                    duplicate ticket/notify once assigned).
 *   [CAPTURAR_DATO:campo:valor]    → persist a captured field on the OxfordLead
 */

const ACTION_PATTERNS = {
  DERIVAR_ASESOR: /\[DERIVAR_ASESOR:([^\]]+)\]/g,
  CAPTURAR_DATO: /\[CAPTURAR_DATO:([^:\]]+):([^\]]+)\]/g,
};

// Lead columns the model is allowed to write, mapped from snake_case tag fields.
const CAPTURE_FIELD_MAP = {
  full_name: 'fullName',
  role: 'role',
  lead_type: 'leadType',
  primary_product: 'primaryProduct',
  // Nombre libre del producto de interés. El enum solo cubre 7 de los ~16 del
  // menú, así que sin esto un prospecto que pregunta por AINARA o Smile and
  // Learn en texto libre se deriva con el apartado "Producto" VACÍO.
  product_label: 'primaryProductLabel',
  institution_name: 'institutionName',
  institution_type: 'institutionType',
  estimated_students: 'estimatedStudents',
  school_cycle: 'schoolCycle',
  state: 'state',                 // Estado de la república (ruteo de asesor)
  municipality: 'municipality',   // Alcaldía/municipio (si CDMX o Edo. México)
};

const VALID_LEAD_TYPES = ['b2b_institutional', 'b2c_individual'];
const VALID_PRODUCTS = [
  'oxford_tcc',
  'oxford_tcc_kids',
  'english_teaching_certificate',
  'alphable',
  'oxford_life',
  'rising_stars',
  'work_study_spain',
];

/**
 * Parses action tags from the model response.
 * @param {string} response - Raw Claude response
 * @returns {Array<Object>} Parsed actions
 */
export function parseActions(response) {
  const actions = [];

  for (const match of response.matchAll(ACTION_PATTERNS.DERIVAR_ASESOR)) {
    actions.push({ type: 'DERIVAR_ASESOR', reason: match[1].trim() });
  }

  for (const match of response.matchAll(ACTION_PATTERNS.CAPTURAR_DATO)) {
    actions.push({ type: 'CAPTURAR_DATO', field: match[1].trim(), value: match[2].trim() });
  }

  return actions;
}

/**
 * Removes all action tags from the response so they never reach the prospect.
 * @param {string} response - Raw Claude response
 * @returns {string} Clean text
 */
export function cleanResponse(response) {
  return response
    .replace(ACTION_PATTERNS.DERIVAR_ASESOR, '')
    .replace(ACTION_PATTERNS.CAPTURAR_DATO, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Maps a captured tag field/value to a validated Prisma update fragment.
 *
 * Exported (además de usarse internamente en executeActions) para que
 * flow-engine.js aplique EXACTAMENTE la misma validación/mapeo cuando el paso
 * `solicitud_datos` del flujo determinístico extrae state/municipality — así el
 * ruteo geográfico (advisor-zones.js) recibe datos con la misma forma sin
 * importar si los capturó el LLM vía [CAPTURAR_DATO] o el flujo determinístico.
 *
 * @returns {Object|null} e.g. { primaryProduct: 'oxford_tcc' } or null if invalid
 */
export function buildLeadUpdate(field, value) {
  const column = CAPTURE_FIELD_MAP[field];
  if (!column) return null;

  if (column === 'leadType') {
    return VALID_LEAD_TYPES.includes(value) ? { leadType: value } : null;
  }
  if (column === 'primaryProduct') {
    if (!VALID_PRODUCTS.includes(value)) return null;
    // Mirror into products_interest so the array stays useful for reporting.
    // También la etiqueta legible, para que el ticket se vea igual venga del
    // menú determinístico o de [CAPTURAR_DATO] del LLM.
    return { primaryProduct: value, productsInterest: [value], primaryProductLabel: PRODUCT_LABELS[value] || value };
  }
  if (column === 'primaryProductLabel') {
    // Texto libre a propósito (el catálogo vive en el Sheet), pero acotado:
    // es un NOMBRE de producto, no una frase.
    const label = String(value || '').replace(/\s+/g, ' ').trim().slice(0, 60);
    return label ? { primaryProductLabel: label } : null;
  }
  if (column === 'estimatedStudents') {
    const n = parseInt(value.replace(/\D/g, ''), 10);
    return Number.isFinite(n) ? { estimatedStudents: n } : null;
  }
  return { [column]: value };
}

/**
 * Executes parsed actions: captures data and runs the ACTIVE handoff.
 *
 * On [DERIVAR_ASESOR] the handoff resolves the prospect's zona → advisor,
 * sends the prospect a warm "te conecto" message and notifies the advisor by
 * WhatsApp with a ticket, but keeps the conversation ACTIVE (no waiting_human).
 * When a fresh handoff runs, that message is the reply for the turn, so the
 * handler must NOT send Ori's own text. Returns handoffOccurred=false when the
 * lead was already handed off (guard), so Ori replies normally (defers to advisor).
 *
 * @param {Array<Object>} actions - From parseActions
 * @param {Object} lead - OxfordLead
 * @param {Object} conv - Conversation row
 * @param {Object} contact - Contact row (for the prospect phone)
 * @returns {Promise<{handoffOccurred: boolean}>}
 */
export async function executeActions(actions, lead, conv, contact) {
  let handoffOccurred = false;

  // IMPORTANTE: aplicar TODAS las capturas ANTES de cualquier derivación. Si el
  // modelo captura y deriva en el MISMO mensaje (p.ej. [CAPTURAR_DATO:municipality:
  // Xochimilco] + [DERIVAR_ASESOR:...]), el handoff debe ver el lead ya actualizado
  // para resolver la zona; de lo contrario resolveZona no encuentra el estado y
  // cae al fallback pasivo (link de agenda) en vez del handoff tibio de zona.
  const captures = actions.filter((a) => a.type === 'CAPTURAR_DATO');
  const handoffs = actions.filter((a) => a.type === 'DERIVAR_ASESOR');

  for (const action of captures) {
    try {
      const update = buildLeadUpdate(action.field, action.value);
      if (update) {
        await oxfordLeadService.updateOxfordLead(lead.id, update);
        Object.assign(lead, update);
        logger.info({ unit: 'oxford_education', leadId: lead.id, update }, 'Oxford lead data captured');
      } else {
        logger.warn({ unit: 'oxford_education', field: action.field, value: action.value }, 'Ignored invalid CAPTURAR_DATO');
      }
    } catch (error) {
      logger.error({ err: error, unit: 'oxford_education', action }, 'Error executing Oxford CAPTURAR_DATO');
    }
  }

  for (const action of handoffs) {
    try {
      const { handedOff } = await executeHandoffToAdvisor(lead, conv, contact, action.reason);
      // Solo cuenta como handoff (y silencia el reply normal de Ori este turno)
      // cuando REALMENTE se derivó. Si el lead ya tenía asesor, handedOff=false
      // y Ori responde con su texto (difiriendo el precio al asesor).
      if (handedOff) handoffOccurred = true;
    } catch (error) {
      logger.error({ err: error, unit: 'oxford_education', action }, 'Error executing Oxford DERIVAR_ASESOR');
    }
  }

  return { handoffOccurred };
}

/**
 * Round-robin dentro de una zona: elige al asesor con menos leads asignados.
 * Espeja el "carrusel" de Travel (assignFamilyCarousel) pero sobre oxford_leads.
 *
 * Funciona con zonas de CUALQUIER tamaño: NORTE tiene 4 asesores y CENTRO/SUR
 * tienen 2. Antes asumía parejas y con un equipo de 4 habría devuelto siempre
 * al primero.
 *
 * @param {'NORTE'|'CENTRO'|'SUR'} zonaKey
 * @returns {Promise<Object|null>} advisor object o null si la zona es inválida
 */
// Cuántos leads recientes de la zona se miran para repartir.
const ROUND_ROBIN_WINDOW = 200;

async function pickAdvisorRoundRobin(zonaKey) {
  const advisors = zonaAdvisors(zonaKey);
  if (advisors.length <= 1) return advisors[0] || null;

  try {
    // Reparto por PRIMERA asignación (advisorAttempts[0]), no por quién tiene el
    // lead hoy. Antes se contaba assignedAdvisor, que la cadena del SLA
    // sobreescribe: todos los leads terminaban en la última asesora, las del
    // equipo quedaban empatadas en 0 y SIEMPRE ganaba la primera de la lista
    // (auditoría nov-2026: Rosaura 6 de 6 en CENTRO, Enrique 3 de 3 en NORTE).
    const recientes = await prisma.oxfordLead.findMany({
      where: { zoneKey: zonaKey, assignedAt: { not: null } },
      select: { advisorAttempts: true, assignedAdvisor: true, createdAt: true },
      orderBy: { createdAt: 'desc' },
      take: ROUND_ROBIN_WINDOW,
    });
    const keys = advisors.map((a) => a.key);
    const count = Object.fromEntries(keys.map((k) => [k, 0]));
    const lastAt = Object.fromEntries(keys.map((k) => [k, 0]));
    for (const l of recientes) {
      const first = Array.isArray(l.advisorAttempts) ? l.advisorAttempts[0] : null;
      const key = first?.advisorKey || advisors.find((a) => a.nombre === (first?.advisor || l.assignedAdvisor))?.key;
      if (!(key in count)) continue;
      count[key] += 1;
      lastAt[key] = Math.max(lastAt[key], new Date(first?.assignedAt || l.createdAt).getTime() || 0);
    }
    // Menos primeras asignaciones; a igualdad, a quien le tocó hace más tiempo;
    // si sigue el empate, el orden de la zona (estable).
    return advisors.reduce((mejor, a) => {
      if (count[a.key] !== count[mejor.key]) return count[a.key] < count[mejor.key] ? a : mejor;
      return lastAt[a.key] < lastAt[mejor.key] ? a : mejor;
    }, advisors[0]);
  } catch (error) {
    logger.error({ err: error, unit: 'oxford_education', zonaKey }, 'Round-robin failed, defaulting to first advisor');
    return advisors[0];
  }
}

/**
 * CDMX no es de un solo equipo: el organigrama la reparte entre NORTE (11
 * colegios) y CENTRO-OCCIDENTE (14). Se alterna por CARGA — gana el equipo con
 * menos leads de CDMX — en vez de preguntar la alcaldía, que ya no decide zona.
 *
 * @returns {Promise<'NORTE'|'CENTRO'>}
 */
async function pickCdmxZona() {
  try {
    const counts = await prisma.oxfordLead.groupBy({
      by: ['zoneKey'],
      where: { zoneKey: { in: CDMX_ZONAS }, state: { in: ['CDMX', 'cdmx', 'Ciudad de México'] } },
      _count: { zoneKey: true },
    });
    const countFor = (z) => counts.find((r) => r.zoneKey === z)?._count.zoneKey ?? 0;
    return countFor(CDMX_ZONAS[0]) <= countFor(CDMX_ZONAS[1]) ? CDMX_ZONAS[0] : CDMX_ZONAS[1];
  } catch (error) {
    logger.error({ err: error, unit: 'oxford_education' }, 'CDMX alternation failed, defaulting to first zone');
    return CDMX_ZONAS[0];
  }
}

/**
 * [DERIVAR_ASESOR] — Handoff ACTIVO con ruteo geográfico.
 *
 * Orden:
 *  1. Resuelve zona desde (state/país, municipality). CDMX se alterna.
 *  2. Si no hay zona (lead internacional o sin ubicación) → fallback provisional
 *     controlado por OXED_FOREIGN_LEAD_FALLBACK (ver handleForeignFallback). TODO cliente.
 *  3. Elige asesor por round-robin dentro de la zona.
 *  4. Persiste asesor/zona en el lead, avisa al prospecto (mensaje tibio),
 *     notifica al asesor por WhatsApp con ticket y DEJA la conversación ACTIVA.
 *
 * Exportada (antes privada) para que el CTA "¿hablar con un asesor?" del flujo
 * determinístico (flow-engine.js) dispare el MISMO handoff tibio + ruteo
 * geográfico, sin reimplementar ni un guard, en vez de duplicar esta lógica.
 * El comportamiento de la función NO cambió — solo se agregó `export`.
 */
export async function executeHandoffToAdvisor(lead, conv, contact, reason) {
  const log = logger.child({ unit: 'oxford_education', leadId: lead.id, fn: 'oxford.handoff' });

  // Guard Evento Edomex: una conversación en modo evento NUNCA deriva a las
  // asesoras comerciales ni pasa por el ruteo por zona.
  if (isEventConversation(conv)) {
    log.warn({ flowNode: conv?.flowNode }, 'Guard evento: handoff comercial BLOQUEADO (conversación en modo evento)');
    return { handedOff: false, blockedByEvent: true };
  }

  // Guard anti-redisparo: si el lead YA tiene asesor asignado, no re-derivamos,
  // no re-notificamos ni creamos otro ticket. Ori responde dentro de sus
  // guardrails (difiere precio/cierre al asesor ya asignado; ver prompts.js).
  if (lead.assignedAdvisor) {
    log.info({ assignedAdvisor: lead.assignedAdvisor }, 'Lead already handed off — skip re-notify (Ori defers to advisor)');
    return { handedOff: false };
  }

  // Producto de viajes → lo atiende el equipo de Travel, no el de Oxford. Se
  // reconoce por la etiqueta que quedó capturada (del menú o de product_label).
  if (isTravelProduct(lead.primaryProductLabel)) {
    const viajes = await handoffToTravel({
      lead, conv, contact, productLabel: lead.primaryProductLabel, reason, log,
    });
    if (viajes.handedOff) return { handedOff: true };
    if (viajes.yaDerivado) return { handedOff: false };
  }

  const resuelta = resolveZona(lead.state, lead.municipality);
  if (!resuelta) {
    return handleForeignFallback(lead, conv, contact, reason, log);
  }
  // CDMX se reparte entre NORTE y CENTRO; el resto ya viene resuelto.
  const zonaKey = resuelta === CDMX_SENTINEL ? await pickCdmxZona() : resuelta;

  const advisor = await pickAdvisorRoundRobin(zonaKey);
  if (!advisor) {
    log.warn({ zonaKey }, 'No advisor resolved for zona, using foreign fallback');
    return handleForeignFallback(lead, conv, contact, reason, log);
  }

  const equipo = zonaAdvisors(zonaKey);
  const teamMode = String(env.OXED_ADVISOR_DISPATCH_MODE || 'chain').toLowerCase() === 'team' && equipo.length > 1;

  // Persistir asignación en el lead. Handoff "TIBIO": NO se marca waiting_human;
  // la conversación sigue ACTIVA y Ori sigue atendiendo dudas generales.
  // feature/ori-advisor-sla: buildAssignmentFields agrega assignedAt/slaDueAt/
  // currentAttempt/triedAdvisorKeys/advisorAttempts (intento #1) — el mismo
  // shape que usa advisor-sla.js al reasignar, así el job de SLA los recoge
  // igual sin importar si fue la asignación inicial o una reasignación.
  const leadUpdate = {
    status: 'derivado_asesor',
    assignedAdvisor: advisor.nombre,
    zoneKey: zonaKey,
    notes: reason ? `Derivación (${zonaKey}/${advisor.nombre}): ${reason}` : `Derivado a ${advisor.nombre} (${zonaKey})`,
    // OXED_ADVISOR_DISPATCH_MODE=team → se avisa a TODO el equipo de la zona a la
    // vez y lo toma la primera que responda ATIENDO (advisor-commands.js). El
    // default (chain) avisa a una y reasigna en cadena al vencer el SLA.
    ...(teamMode ? buildTeamAssignmentFields(lead, equipo) : buildAssignmentFields(lead, advisor)),
  };
  if (teamMode) leadUpdate.notes += ` [aviso simultáneo al equipo ${zonaKey}: ${equipo.map((a) => a.nombre).join(', ')}]`;
  await oxfordLeadService.updateOxfordLead(lead.id, leadUpdate);
  Object.assign(lead, leadUpdate);

  // Mensaje cálido: se le conecta con el asesor, pero Ori sigue disponible.
  const connect = teamMode
    ? `¡Perfecto! 😊 Te conecto con nuestro equipo de asesores de Oxford Education. ` +
      `Uno de ellos te escribe en breve por WhatsApp para ver precio y los siguientes pasos.\n\n` +
      `Mientras tanto, aquí sigo para cualquier otra duda. 🌎`
    : `¡Perfecto! 😊 Te conecto con ${advisor.nombre}, asesor/a de Oxford Education. ` +
      `Te escribe en breve por WhatsApp para ver precio y los siguientes pasos.\n\n` +
      `Mientras tanto, aquí sigo para cualquier otra duda. 🌎`;
  await sendTextMessage(contact.phone, connect);
  await messageService.createOutbound(conv.id, connect);
  await store.addMessage(conv.id, 'assistant', connect);

  // La conversación PERMANECE activa (sin waiting_human). Notificar al asesor
  // (o, en modo team, a todo el equipo: cada aviso es independiente y un fallo
  // en uno no impide los demás — notifyAdvisor nunca lanza).
  for (const destinatario of teamMode ? equipo : [advisor]) {
    await notifyAdvisor(
      destinatario, lead, conv, contact,
      teamMode ? `${reason || 'Solicita asesor'} · Aviso simultáneo al equipo ${zonaKey}: lo atiende la primera que responda ATIENDO.` : reason,
      zonaKey, log,
    );
  }

  log.info({ zonaKey, advisor: advisor.nombre }, 'Oxford warm handoff completed (conversation stays active)');
  return { handedOff: true };
}

/**
 * Fallback provisional para leads SIN zona resoluble (internacionales o sin
 * ubicación capturada). TODO(cliente): definir el manejo definitivo de leads
 * fuera de México — Ori recibe prospectos internacionales por diseño.
 *
 * OXED_FOREIGN_LEAD_FALLBACK:
 *   - 'NORTE'|'CENTRO'|'SUR' → deriva a esa zona default (handoff activo).
 *   - cualquier otro / no seteada (default 'meeting_link') → comparte el link de
 *     agenda y MANTIENE la conversación activa (comportamiento previo, pasivo).
 */
async function handleForeignFallback(lead, conv, contact, reason, log) {
  const raw = (env.OXED_FOREIGN_LEAD_FALLBACK || 'meeting_link').trim();
  const asZona = raw.toUpperCase();

  // Opción configurada: derivar a una zona default (handoff tibio, sin silenciar).
  if (['NORTE', 'CENTRO', 'SUR'].includes(asZona)) {
    const advisor = await pickAdvisorRoundRobin(asZona);
    if (advisor) {
      log.info({ fallback: asZona, advisor: advisor.nombre }, 'Foreign fallback → default zona (warm handoff)');
      const leadUpdate = {
        status: 'derivado_asesor',
        assignedAdvisor: advisor.nombre,
        zoneKey: asZona,
        notes: reason ? `Derivación FALLBACK ${asZona}/${advisor.nombre}: ${reason}` : `Fallback → ${advisor.nombre} (${asZona})`,
        ...buildAssignmentFields(lead, advisor), // feature/ori-advisor-sla — mismo init que el camino normal
      };
      await oxfordLeadService.updateOxfordLead(lead.id, leadUpdate);
      Object.assign(lead, leadUpdate);

      const connect =
        `¡Perfecto! 😊 Te conecto con ${advisor.nombre}, asesor/a de Oxford Education. ` +
        `Te escribe en breve para ver precio y siguientes pasos.\n\nMientras tanto, aquí sigo para cualquier otra duda. 🌎`;
      await sendTextMessage(contact.phone, connect);
      await messageService.createOutbound(conv.id, connect);
      await store.addMessage(conv.id, 'assistant', connect);
      // Sin waiting_human: Ori sigue viva. Notificar al asesor.
      await notifyAdvisor(advisor, lead, conv, contact, reason, asZona, log);
      return { handedOff: true };
    }
  }

  // Default provisional: link de agenda, conversación SIGUE activa (pasivo).
  // TODO(cliente): reemplazar por ruteo internacional definitivo.
  log.warn({ fallback: 'meeting_link', state: lead.state, municipality: lead.municipality },
    'Foreign/unknown zone → passive meeting-link fallback (TODO: international routing)');
  const leadUpdate = {
    status: 'interesado',
    notes: reason ? `Sin zona (fallback link): ${reason}` : 'Sin zona — compartió agenda',
  };
  await oxfordLeadService.updateOxfordLead(lead.id, leadUpdate);
  Object.assign(lead, leadUpdate);

  const msg = `Con gusto 😊 Una asesora puede darte una cotización personalizada y resolver todas tus dudas.\n\nAgenda aquí 👉 ${HANDOFF_MEETING_URL}\n\nMientras tanto, aquí sigo para lo que necesites.`;
  await sendTextMessage(contact.phone, msg);
  await messageService.createOutbound(conv.id, msg);
  await store.addMessage(conv.id, 'assistant', msg);
  // NOTA: no se marca waiting_human — Ori sigue atendiendo.
  return { handedOff: true };
}

// notifyAdvisor (+ PRODUCT_LABELS/formatPhoneReadable) vivía aquí — se movió a
// ./advisor-notify.js (feature/ori-advisor-sla) para romper un ciclo de imports
// con advisor-sla.js. Mismo código, mismo comportamiento, ver el import arriba.
