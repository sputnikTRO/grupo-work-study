import logger from '../../utils/logger.js';
import * as conversationService from '../../services/conversation.service.js';
import * as messageService from '../../services/message.service.js';
import * as store from './store.js';
import * as oxfordLeadService from './lead.service.js';
import { sendTextMessage } from './whatsapp.js';
import { buildLeadUpdate, executeHandoffToAdvisor } from './actions.js';
import { loadFlowGraph, getNode, isMenuNode, menuLabelFor, productLabelFor } from './flow-content.js';
import { handoffToTravel, isTravelProduct } from './travel-handoff.js';
import { isMenuKeyword, classifyCta, matchMenuChoice, standaloneNumber } from '../../core/flow/text.js';
import { extractStructuredFields } from '../../core/flow/extract.js';
import { isWithinOfficeHours, OUT_OF_HOURS_NOTICE } from './office-hours.js';
import { handleWsTurn, interceptMenuChoice } from './ws/flow.js';
import { handleEventTurn, withEventOption, isEventEnabled } from './evento/flow.js';

/**
 * Oxford Education — Motor determinístico del "Flujo Ori"
 *
 * Recorre el grafo sembrado en la pestaña "Flujo Ori" (flow-content.js) turno a
 * turno, guardando el nodo actual en `conversation.flowNode`. El LLM (Ori de
 * siempre: prompts.js + knowledge.js + actions.js) queda de RESPALDO para:
 *   - extracción estructurada de datos libres (solicitud_datos, ya_inscrito_stub),
 *   - interpretar una respuesta ambigua a un CTA "¿hablar con un asesor?",
 *   - cualquier mensaje que no sea número de menú, "Menú", ni respuesta clara a
 *     un CTA (punto 7 del spec).
 *
 * Contrato con handler.js: tryDeterministicFlow() devuelve
 *   { handled: true }                        → este turno ya se atendió, NO llamar a processWithAI
 *   { handled: false }                        → LLM normal (processWithAI), sin nudge
 *   { handled: false, midFlowFallback: true } → LLM normal, PERO el flujo seguía activo:
 *                                                después de la respuesta del LLM, handler.js
 *                                                agrega un recordatorio corto de 'Menú'.
 * El flowNode NUNCA se toca en un resultado handled:false — así "el respaldo no
 * rompe el estado del flujo" (se puede seguir exactamente donde se dejó).
 *
 * Todo lo geográfico/handoff se REUTILIZA sin cambios desde actions.js
 * (executeHandoffToAdvisor, con su guard anti-redisparo y ruteo por dupla) y
 * advisor-zones.js (indirectamente, vía executeHandoffToAdvisor). Este archivo
 * NUNCA reimplementa esa lógica.
 */

// Sentinel: el flujo determinístico ya terminó su parte (handoff hecho, stub
// completado, o el usuario declinó un CTA) y quedamos en modo libre con el LLM.
// Distinto de `null` (conversación que AÚN no entró al flujo) para no
// re-disparar bienvenida en cada mensaje una vez que el flujo ya se recorrió.
export const FREEFORM = 'llm_freeform';

const SOLICITUD_DATOS_FIELDS = [
  { key: 'full_name', label: 'nombre completo de la persona' },
  { key: 'role', label: 'puesto o cargo, solo si pertenece a una institución (p.ej. director, coordinador)' },
  { key: 'institution_name', label: 'nombre del colegio o institución' },
  // lead_type NO se deducía aquí y el lead se quedaba siempre con el default
  // b2c_individual: el ticket de la asesora decía "individual" aunque escribiera
  // un coordinador, y el handoff de viajes mandaba colegios al carrusel de
  // familias. Lo decide el LLM porque tiene la frase completa.
  //
  // OJO con el atajo obvio: "si hay colegio, es institución" es FALSO. El nodo
  // pregunta "nombre de tu colegio o institución" y un papá contesta eso igual,
  // con el colegio de su hijo. La señal fuerte es el PUESTO: un cargo solo
  // existe dentro de una institución. Ante la duda se deja vacío — el extractor
  // ya tiene instruido usar null y buildLeadUpdate descarta cualquier otro valor.
  { key: 'lead_type', label: 'b2b_institutional si escribe EN NOMBRE de un colegio o institución (menciona su puesto o cargo ahí); b2c_individual si es un papá, alumno o docente a título personal. Déjalo en null si no queda claro — NO lo deduzcas solo porque mencione un colegio' },
  { key: 'state', label: 'estado de la república mexicana' },
  { key: 'municipality', label: 'ciudad, alcaldía o municipio' },
];

const YA_INSCRITO_FIELDS = [
  { key: 'full_name', label: 'nombre completo de la persona' },
  { key: 'institution_name', label: 'nombre del colegio o institución' },
];

// ── Entry point ──────────────────────────────────────────────────────────────

/**
 * @param {Object} params
 * @param {string} params.phone - Teléfono E.164 del prospecto
 * @param {{text:string}} params.content - Contenido del mensaje entrante
 * @param {Object} params.conv - Conversation (Prisma row; se mutará conv.flowNode al persistir)
 * @param {Object} params.lead - OxfordLead (se mutará in-place al capturar datos)
 * @param {Object} params.contact - Contact row
 * @param {Object} params.log - Logger child ya scopeado (de handler.js)
 * @param {Object} [params.nudge] - Guardia de recordatorios de "Menú" del turno (core/flow/nudge.js)
 * @returns {Promise<{handled: boolean, midFlowFallback?: boolean, handoffOccurred?: boolean}>}
 */
export async function tryDeterministicFlow(params, { skipWs = false } = {}) {
  const { phone, content, conv, lead, contact, log, nudge } = params;
  const text = (content.text || '').trim();
  const ctx = { phone, conv, lead, contact, log, nudge };

  const graph = withEventOption(await loadFlowGraph());
  const currentFlowNode = conv.flowNode || null;
  const menuKeyword = isMenuKeyword(text);

  // Evento Edomex (OXED_EVENT_ENABLED): docentes SECTI → modo evento aislado,
  // sin handoff comercial. Con el flag apagado no hace nada.
  if (!skipWs) {
    const ev = await handleEventTurn({ text, ctx, graph, currentFlowNode, menuKeyword, h: wsHelpers(), content });
    if (ev?.restart) return tryDeterministicFlow({ ...params, conv }, { skipWs });
    if (ev) return ev;
  }

  // W&S OTCC: filtro por intención y modo W&S (ws/flow.js). Va ANTES de la
  // salida a modo libre: si no, una pregunta de OTCC en modo libre iría directo
  // al LLM comercial y el filtro nunca saldría. Con OXED_WS_ENABLED=false no hace nada.
  if (!skipWs) {
    const ws = await handleWsTurn({
      text, ctx, graph, currentFlowNode, menuKeyword,
      h: wsHelpers((replayText) => tryDeterministicFlow({ ...params, content: { ...content, text: replayText } }, { skipWs: true })),
    });
    if (ws) return ws;
  }

  if (!graph) return { handled: false }; // Sheet no disponible → camino LLM de siempre, intacto

  // Modo libre (flujo ya concluyó) y no piden el menú → LLM normal, sin nudge.
  if (currentFlowNode === FREEFORM && !menuKeyword) {
    return { handled: false };
  }

  // "Menú" en CUALQUIER momento (incluso modo libre o conversación nueva) → menu_principal.
  if (menuKeyword) {
    await store.addMessage(conv.id, 'user', text);
    return await jumpToNode(graph, 'menu_principal', ctx);
  }

  // Conversación nueva: nunca entró al flujo → bienvenida + filtro_previo.
  if (!currentFlowNode) {
    await store.addMessage(conv.id, 'user', text);
    return await startFlow(graph, ctx);
  }

  const node = getNode(graph, currentFlowNode);
  if (!node) {
    // El cliente editó/borró ese nodo en el Sheet — no romper: salir a modo libre.
    log.warn({ flowNode: currentFlowNode }, 'flowNode ya no existe en el grafo — saliendo a modo libre');
    await persistFlowNode(conv, FREEFORM);
    return { handled: false };
  }

  // ── Pasos especiales de extracción (no son menús numerados) ────────────────
  if (currentFlowNode === 'solicitud_datos') {
    await store.addMessage(conv.id, 'user', text);
    return await handleSolicitudDatos(graph, text, ctx);
  }

  if (currentFlowNode === 'ya_inscrito_stub') {
    await store.addMessage(conv.id, 'user', text);
    return await handleYaInscrito(text, ctx);
  }

  // ── Nodo de menú (opciones numeradas): filtro_previo, menu_principal, cat_1..5 ──
  if (isMenuNode(node)) {
    // Acepta el número O el TEXTO de la etiqueta ("Alphable"), igual que Miri:
    // un prospecto escribe el nombre del producto tanto como el número. Un
    // número SUELTO fuera de rango también entra, para re-mostrar la lista; uno
    // dentro de una frase ("tengo 30 alumnos") NO — eso es conversación.
    const intento = matchMenuChoice(text, node) || standaloneNumber(text);
    if (!intento) return { handled: false, midFlowFallback: true }; // texto libre → respaldo LLM, flowNode intacto
    await store.addMessage(conv.id, 'user', text);
    return await handleMenuChoice(graph, node, intento, ctx);
  }

  // ── Nodo hoja de producto (n_1_1..n_5_2): CTA "¿hablar con un asesor?" ──────
  const verdict = classifyCta(text);
  if (verdict === 'ambiguous') return { handled: false, midFlowFallback: true }; // respaldo LLM, flowNode intacto
  await store.addMessage(conv.id, 'user', text);
  return await handleCtaLeaf(graph, node, verdict, ctx);
}

/**
 * Muestra el menú principal desde fuera del flujo (camino LLM). Lo usa el
 * handler cuando la respuesta del LLM iba a ser SOLO repetir "escribe Menú"
 * (el prospecto preguntó cómo volver a las opciones y ya se le había dicho):
 * en vez de repetir la instrucción, se le da lo que pidió.
 * @returns {Promise<boolean>} false si el grafo no está disponible
 */
export async function showMainMenu({ phone, conv, lead, contact, log, nudge }) {
  const graph = await loadFlowGraph();
  if (!graph || !getNode(graph, 'menu_principal')) return false;
  await jumpToNode(graph, 'menu_principal', { phone, conv, lead, contact, log, nudge });
  return true;
}

// ── Helpers de envío/persistencia ───────────────────────────────────────────

/**
 * Etiqueta del menú → valor del enum OxfordProduct.
 *
 * Por qué hace falta: hasta ahora primaryProduct SOLO lo escribía la etiqueta
 * [CAPTURAR_DATO] del LLM. Un prospecto que navegaba el menú hasta un producto
 * y aceptaba el CTA se derivaba con el campo "Producto" VACÍO en el ticket de
 * la asesora, aunque el flujo supiera exactamente qué nodo estaba viendo.
 *
 * Se casa contra la ETIQUETA del menú (no contra el id del nodo) para que siga
 * funcionando si el cliente renumera los nodos en el Sheet. El orden importa:
 * "Kids" y "ETC" se evalúan antes que el "TCC" genérico, que los contiene.
 *
 * OJO: el enum OxfordProduct solo tiene 7 valores y el menú ofrece 16. Los que
 * no mapean (AINARA, Visual Camp, Checkpoint, Global Insights…) no se pueden
 * guardar en la columna — para esos, el nombre viaja en el MOTIVO del ticket.
 */
// Los patrones son ESTRECHOS a propósito. Probados contra el menú real, dos
// versiones laxas metían el producto EQUIVOCADO en el ticket, que es peor que
// dejarlo vacío:
//   · /kids/  →  "Oxford Checkpoint Kids" (un examen diagnóstico) caía en
//                oxford_tcc_kids (una certificación). Ahora exige "tcc kids".
//   · /life/  →  "English Life" (el programa de inmersión de viajes) caía en
//                oxford_life (la app). Ahora exige "oxford life".
const LABEL_TO_PRODUCT = [
  [/tcc kids/, 'oxford_tcc_kids'],
  [/\betc\b|teaching certificate/, 'english_teaching_certificate'],
  [/\btcc\b/, 'oxford_tcc'],
  [/oxford life/, 'oxford_life'],
  [/alphable/, 'alphable'],
  [/rising/, 'rising_stars'],
  [/work.*study/, 'work_study_spain'],
];

function productKeyFromLabel(label) {
  const n = (label || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  if (!n) return null;
  return LABEL_TO_PRODUCT.find(([re]) => re.test(n))?.[1] || null;
}

/**
 * Si el nodo al que se acaba de llegar es un producto del menú, registra el
 * interés en el lead. Se hace al ATERRIZAR (no solo al aceptar el CTA) para que
 * el dato ya esté puesto tanto si deriva el flujo como si deriva el LLM después.
 *
 * Guarda DOS cosas:
 *   - primaryProductLabel: la etiqueta verbatim del menú. Es la que ve la
 *     asesora, y funciona para los ~16 productos, no solo para los del enum.
 *   - primaryProduct: el valor del enum, solo cuando la etiqueta mapea a uno de
 *     los 7. Se conserva porque lo consumen la hoja de leads y el prompt.
 *
 * Refleja la elección MÁS RECIENTE: si el prospecto pasea por tres productos,
 * el primario es el último, y productsInterest acumula los que sí son enum.
 */
async function capturarProductoDelNodo(graph, node, ctx) {
  const label = productLabelFor(graph, node.id);
  if (!label || ctx.lead.primaryProductLabel === label) return;

  const producto = productKeyFromLabel(label);
  const update = { primaryProductLabel: label };
  if (producto) {
    update.primaryProduct = producto;
    update.productsInterest = Array.from(new Set([...(ctx.lead.productsInterest || []), producto]));
  }
  await oxfordLeadService.updateOxfordLead(ctx.lead.id, update);
  Object.assign(ctx.lead, update);
  ctx.log.info({ nodo: node.id, label, producto: producto || '(sin valor de enum)' },
    'Producto capturado desde el menú (para el ticket de la asesora)');
}

/**
 * Envía un texto de Ori y lo persiste igual que el camino LLM (Postgres + Redis).
 * Pasa por el guardia de recordatorios del turno: si el texto trae un "escribe
 * Menú" y ya salió otro en este turno, se quita esa oración (o el mensaje entero
 * si no traía nada más).
 */
async function sendNodeText(rawText, ctx) {
  const text = ctx.nudge ? ctx.nudge.forNode(rawText) : rawText;
  if (!text) return;
  await sendTextMessage(ctx.phone, text);
  await messageService.createOutbound(ctx.conv.id, text);
  await store.addMessage(ctx.conv.id, 'assistant', text);
}

/** Persiste el nodo actual del flujo (columna flow_node) y sincroniza el objeto en memoria. */
async function persistFlowNode(conv, nodeId) {
  await conversationService.update(conv.id, { flowNode: nodeId });
  conv.flowNode = nodeId;
}

/** Salta a un nodo, envía su texto VERBATIM y persiste flowNode. Nunca revienta si el Sheet quedó inconsistente. */
async function jumpToNode(graph, nodeId, ctx) {
  const node = getNode(graph, nodeId);
  if (!node) {
    ctx.log.error({ nodeId }, 'Nodo destino no existe en el grafo (Sheet inconsistente) — no se rompe el bot');
    await sendNodeText("Tuvimos un detalle técnico con esa opción 🙏 Escribe 'Menú' para ver las opciones disponibles.", ctx);
    return { handled: true };
  }
  await sendNodeText(node.texto, ctx);
  await persistFlowNode(ctx.conv, node.id);
  await capturarProductoDelNodo(graph, node, ctx);
  return { handled: true };
}

// ── Pasos del flujo ──────────────────────────────────────────────────────────

/** Conversación nueva: bienvenida (siempre, sin versión fuera de horario) + filtro_previo. */
async function startFlow(graph, ctx) {
  const bienvenida = getNode(graph, 'bienvenida');
  const filtro = getNode(graph, 'filtro_previo');
  await sendNodeText(bienvenida.texto, ctx);
  await sendNodeText(filtro.texto, ctx);
  await persistFlowNode(ctx.conv, 'filtro_previo');
  return { handled: true };
}

/** Nodo de menú: número válido → salta; número inválido → re-muestra las opciones. */
async function handleMenuChoice(graph, node, choiceDigit, ctx) {
  const destId = node.opciones[choiceDigit];
  if (!destId) {
    const msg = `Esa opción no es válida 🙏 Por favor responde con un número de la lista:\n\n${node.texto}`;
    await sendNodeText(msg, ctx);
    return { handled: true }; // flowNode NO cambia — seguimos en el mismo nodo
  }
  // W&S: "Ya formo parte de un programa" y el nodo Oxford TCC pasan por el filtro.
  const ws = await interceptMenuChoice({ graph, fromNode: node, destId, ctx, h: wsHelpers() });
  if (ws) return ws;
  return await jumpToNode(graph, destId, ctx);
}

/** Funciones del motor que usa ws/flow.js (inyectadas para evitar un import circular). */
function wsHelpers(replay = null) {
  return {
    getNode, sendNodeText, persistFlowNode, jumpToNode, replay, FREEFORM,
    productKeyForNode: (graph, nodeId) => productKeyFromLabel(productLabelFor(graph, nodeId)),
  };
}

/**
 * solicitud_datos: el mensaje trae nombre/puesto, colegio, ciudad y estado en
 * texto libre. Se extrae con el LLM (extractor estructurado, NO la persona de
 * Ori) y se captura con la MISMA validación que [CAPTURAR_DATO] (buildLeadUpdate
 * de actions.js), así state/municipality llegan idénticos a como los usa
 * advisor-zones.js. Si no se extrajo nada útil, se reintenta sin romper el estado.
 */
async function handleSolicitudDatos(graph, text, ctx) {
  const extracted = await extractStructuredFields(text, SOLICITUD_DATOS_FIELDS, ctx.log);
  const applied = await applyExtractedFields(ctx.lead, extracted, ctx.log);

  if (applied.length === 0) {
    const node = getNode(graph, 'solicitud_datos');
    const retry = `No logré identificar esos datos 🙏 ¿Me los compartes de nuevo, por favor?\n\n${node.texto}`;
    await sendNodeText(retry, ctx);
    return { handled: true }; // seguimos en solicitud_datos
  }

  const menu = getNode(graph, 'menu_principal');
  await sendNodeText(menu.texto, ctx);
  await persistFlowNode(ctx.conv, 'menu_principal');
  return { handled: true };
}

/**
 * ya_inscrito_stub: capta nombre + colegio, marca el lead como
 * inscrito/seguimiento-pendiente (visible para el equipo vía log + tags/notes).
 * TODO(cliente): aquí se cableará después la consulta al Sheet de "por cobrar"
 * para dar el link de pago o la etapa. NO dispara handoff geográfico (no hay
 * ciudad/estado en este camino).
 */
async function handleYaInscrito(text, ctx) {
  const extracted = await extractStructuredFields(text, YA_INSCRITO_FIELDS, ctx.log);
  await applyExtractedFields(ctx.lead, extracted, ctx.log);

  const statusUpdate = {
    status: 'primer_contacto',
    tags: Array.from(new Set([...(ctx.lead.tags || []), 'ya_inscrito', 'seguimiento_pendiente'])),
    notes: [ctx.lead.notes, `[ya_inscrito_stub] ${new Date().toISOString()} — TODO: cablear consulta al Sheet "por cobrar" (link de pago / etapa)`]
      .filter(Boolean)
      .join('\n'),
  };
  await oxfordLeadService.updateOxfordLead(ctx.lead.id, statusUpdate);
  Object.assign(ctx.lead, statusUpdate);

  ctx.log.info(
    { leadId: ctx.lead.id, fullName: ctx.lead.fullName, institutionName: ctx.lead.institutionName },
    'Lead marcado ya_inscrito/seguimiento_pendiente (ya_inscrito_stub) — visible para el equipo',
  );

  // El copy NO debe sonar a confirmación: Ori no consultó ningún sistema de
  // inscripciones ni de pagos (el cableado sigue siendo un TODO). Solo tomó datos.
  const nombre = ctx.lead.fullName ? `, ${ctx.lead.fullName}` : '';
  const institucion = ctx.lead.institutionName ? ` de ${ctx.lead.institutionName}` : '';
  const ack = `¡Gracias${nombre}! 🙌 Ya tomé tus datos${institucion}. Una asesora va a revisar tu caso y te contacta para darte el detalle de tu proceso.`;
  await sendNodeText(ack, ctx);
  await persistFlowNode(ctx.conv, FREEFORM);
  return { handled: true };
}

/**
 * Nodo hoja de producto (CTA "¿hablar con un asesor?"): acepta → handoff tibio
 * YA EXISTENTE (executeHandoffToAdvisor, guard anti-redisparo incluido) +
 * aviso de horario si aplica; declina → invita a volver al menú.
 */
async function handleCtaLeaf(graph, node, verdict, ctx) {
  if (verdict === 'decline') {
    await sendNodeText("Sin problema 😊 Escribe *Menú* cuando quieras ver las demás opciones, o cuéntame si tienes otra duda.", ctx);
    await persistFlowNode(ctx.conv, FREEFORM);
    return { handled: true };
  }

  // accept → reutiliza el handoff tibio + ruteo geográfico tal cual están en prod.
  // Los productos de viajes los atiende el equipo de Travel, no el de Oxford:
  // se deriva a su carrusel en vez de a la asesora de zona. Si falla o ya
  // estaba derivado, se sigue con el camino normal de Oxford.
  const producto = productLabelFor(graph, node.id);
  if (isTravelProduct(producto)) {
    const viajes = await handoffToTravel({
      lead: ctx.lead, conv: ctx.conv, contact: ctx.contact,
      productLabel: producto,
      reason: `Flujo Ox — aceptó hablar con asesor (${producto})`,
      log: ctx.log,
    });
    if (viajes.handedOff || viajes.yaDerivado) {
      await persistFlowNode(ctx.conv, FREEFORM);
      return { handled: true };
    }
  }

  const { handedOff } = await executeHandoffToAdvisor(
    ctx.lead,
    ctx.conv,
    ctx.contact,
    // El motivo lleva el NOMBRE del producto, no el id del nodo: es lo único
    // que ve la asesora para los productos que el enum no puede guardar.
    `Flujo Ox — aceptó hablar con asesor (${menuLabelFor(graph, node.id) || `nodo ${node.id}`})`,
  );

  if (!handedOff) {
    // Guard anti-redisparo: ya había asesor asignado. executeHandoffToAdvisor no
    // manda mensaje en este caso — Ori sí responde (igual que el camino LLM).
    const msg = ctx.lead.assignedAdvisor
      ? `Ese detalle lo puedes ver directamente con ${ctx.lead.assignedAdvisor}, tu asesor/a asignada 😊 ¿Te ayudo con algo más mientras tanto?`
      : 'Con gusto te ayudo. ¿Sobre qué programa te gustaría saber más? 😊';
    await sendNodeText(msg, ctx);
  } else if (!isWithinOfficeHours() && !isEventEnabled()) {
    // (Con el evento Edomex prendido no se menciona horario; la asesora se avisa igual.)
    // El mensaje tibio de conexión ya lo mandó executeHandoffToAdvisor; esto es
    // un mensaje APARTE — no se toca su texto (handoff tibio intacto).
    await sendNodeText(`Una nota: ${OUT_OF_HOURS_NOTICE}.`, ctx);
  }

  await persistFlowNode(ctx.conv, FREEFORM);
  return { handled: true, handoffOccurred: handedOff };
}

// ── Captura de campos extraídos (misma validación que [CAPTURAR_DATO]) ──────

/**
 * Aplica cada campo extraído vía buildLeadUpdate (actions.js) — el MISMO mapeo
 * y validación que usa el LLM cuando emite [CAPTURAR_DATO:campo:valor].
 * @returns {Promise<Array<string>>} campos realmente aplicados (para saber si se extrajo algo)
 */
async function applyExtractedFields(lead, extracted, log) {
  const applied = [];
  for (const [field, value] of Object.entries(extracted)) {
    if (!value) continue;
    const update = buildLeadUpdate(field, value);
    if (update) {
      await oxfordLeadService.updateOxfordLead(lead.id, update);
      Object.assign(lead, update);
      applied.push(field);
    } else {
      log.warn({ field, value }, 'Campo extraído inválido, ignorado (misma validación que CAPTURAR_DATO)');
    }
  }
  return applied;
}
