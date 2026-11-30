/**
 * Evento Edomex — modo evento de Ox (OXED_EVENT_ENABLED). Apagado = no hace nada.
 *
 * Entra por intención (sin LLM) o por la opción 3 de filtro_previo. Mientras la
 * conversación está en modo evento (flowNode 'evento' + metadata.evento.activo):
 *   - contesta un LLM con prompt AISLADO (evento/prompt.js);
 *   - NUNCA hay handoff comercial ni ruteo por zona (guard también en actions.js);
 *   - "Menú" / "regresar" / "volver al inicio" sacan al menú principal.
 */
import { env } from '../../../config/env.js';
import * as conversationService from '../../../services/conversation.service.js';
import * as messageService from '../../../services/message.service.js';
import * as store from '../store.js';
import { sendTextMessage } from '../whatsapp.js';
import { chat } from '../../../core/ai/claude.js';
import { renameLegacyPersona } from '../../../core/ai/persona-name.js';
import { isStrongEventIntent, isWeakEventIntent, isEventExit, isFiltroOption3 } from './intent.js';
import { buildEventPrompt, TAG_ESCALAR, TAG_NO_ES_EVENTO, TAG_PEDIR_CODIGO, stripTags, TEXTO_ESCALAMIENTO, TEXTO_BIENVENIDA, EVENT_LINK, SEB_LINK } from './prompt.js';
import { createCase } from '../ws/cases.js';
import { eventConfig } from '../ws/config.js';
import * as codes from './codes.js';
import prisma from '../../../core/database/client.js';

export const EVENT_NODE = 'evento';
export const FILTRO_OPCION_3 = '3.- Soy docente del Edomex y tengo dudas de mi examen Oxford TCC';
const WEAK_OK_NODES = new Set([null, 'filtro_previo', 'ya_inscrito_stub', 'bienvenida']);

export const isEventEnabled = () => Boolean(env.OXED_EVENT_ENABLED);

/** ¿Esta conversación está en modo evento? (lo usa el guard anti-handoff). */
export function isEventConversation(conv) {
  if (!isEventEnabled()) return false; // flag apagado: nada del evento aplica
  return Boolean(conv && (conv.flowNode === EVENT_NODE || conv.metadata?.evento?.activo));
}

const HORARIO_RE = /Nuestro horario de atenci[oó]n es[^.]*\.\s*/i;

/**
 * Con el flag prendido (sin escribir en el Sheet; grafo nuevo, no muta el caché):
 *   - filtro_previo muestra la opción 3;
 *   - la bienvenida NO menciona horario (se quita la frase L–V 9–18).
 */
export function withEventOption(graph) {
  if (!graph || !isEventEnabled() || !graph.filtro_previo) return graph;
  const out = { ...graph };
  const fp = graph.filtro_previo;
  if (!String(fp.texto || '').includes(FILTRO_OPCION_3)) out.filtro_previo = { ...fp, texto: `${fp.texto}\n${FILTRO_OPCION_3}` };
  const bv = graph.bienvenida;
  if (bv && HORARIO_RE.test(bv.texto || '')) out.bienvenida = { ...bv, texto: bv.texto.replace(HORARIO_RE, '') };
  return out;
}

async function say(ctx, text) {
  if (!text) return;
  await sendTextMessage(ctx.phone, text);
  await messageService.createOutbound(ctx.conv.id, text);
  await store.addMessage(ctx.conv.id, 'assistant', text);
}

async function setMode(ctx, activo) {
  const meta = await conversationService.mergeMetadata(ctx.conv.id, {
    evento: { activo, [activo ? 'desde' : 'salio']: new Date().toISOString() },
  });
  ctx.conv.metadata = meta;
}

/** Quita teléfonos, nombres del equipo y links que no sean el oficial. */
export function sanitizeEventReply(text, contacts = []) {
  let out = String(text || '');
  out = out.replace(/(\+?\d[\d\s-]{8,}\d)/g, (m) => (m.replace(/\D/g, '').length >= 10 ? '[dato interno]' : m));
  // Solo nombres COMPLETOS del equipo ("Karen Méndez"): un nombre de pila suelto
  // puede ser el del docente (p. ej. "Karen Stephany").
  for (const c of contacts) {
    const n = String(c.nombre || '').trim();
    if (n.split(/\s+/).length >= 2) out = out.replace(new RegExp(n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), 'el equipo de soporte');
  }
  // WhatsApp usa *negritas* con un asterisco; **x** se vería con asteriscos.
  out = out.replace(/\*\*([^*]+)\*\*/g, '*$1*');
  out = out.replace(/https?:\/\/[^\s)*]+/g, (u) => (u.startsWith(EVENT_LINK.replace('/code', '')) || u === SEB_LINK ? u : EVENT_LINK));
  return out;
}

/**
 * Hook del motor (antes de W&S y del flujo comercial).
 * @returns {Promise<null|{handled:boolean}>} null = no es del evento, sigue el flujo normal
 */
export async function handleEventTurn({ text, ctx, graph, currentFlowNode, menuKeyword, h }) {
  if (!isEventEnabled()) {
    // Flag apagado con una conversación que quedó en modo evento: sale limpia y
    // este mismo mensaje entra al flujo normal como conversación nueva
    // (bienvenida + filtro_previo). Sin conversaciones del evento, no hace nada.
    if (currentFlowNode === EVENT_NODE) {
      await setMode(ctx, false);
      await h.persistFlowNode(ctx.conv, null);
      ctx.log.info('Evento apagado: conversación sale del modo evento al flujo normal');
      return { restart: true };
    }
    return null;
  }
  const active = currentFlowNode === EVENT_NODE;

  if (active) {
    if (isEventExit(text, menuKeyword)) {
      await setMode(ctx, false);
      await store.addMessage(ctx.conv.id, 'user', text);
      if (graph && graph.menu_principal) return await h.jumpToNode(graph, 'menu_principal', ctx);
      await h.persistFlowNode(ctx.conv, h.FREEFORM);
      return null;
    }
    return await eventTurn(ctx, text, h);
  }

  if (menuKeyword) return null;
  let enter = false;
  let viaOpcion = false;
  if (currentFlowNode === 'filtro_previo' && isFiltroOption3(text)) { enter = true; viaOpcion = true; }
  else if (isStrongEventIntent(text)) enter = true;
  else if (WEAK_OK_NODES.has(currentFlowNode ?? null) && isWeakEventIntent(text)) enter = true;
  if (!enter) return null;

  ctx.log.info({ from: currentFlowNode, viaOpcion }, 'Evento Edomex: entra a modo evento');
  await h.persistFlowNode(ctx.conv, EVENT_NODE);
  await setMode(ctx, true);
  if (viaOpcion) {
    await store.addMessage(ctx.conv.id, 'user', text);
    await say(ctx, TEXTO_BIENVENIDA);
    return { handled: true, evento: true };
  }
  return await eventTurn(ctx, text, h);
}

async function setEvento(ctx, patch) {
  const evento = { ...(ctx.conv.metadata?.evento || {}), activo: true, ...patch };
  ctx.conv.metadata = await conversationService.mergeMetadata(ctx.conv.id, { evento });
}

async function createEventCase(ctx, { caso, decide, nombre, correo, resumen }) {
  try {
    const c = await createCase({
      conv: ctx.conv, contact: ctx.contact, phone: ctx.phone, programa: 'evento_edomex',
      draft: { fullName: nombre || 'sin nombre', email: correo || 'sin correo', stage: caso || 'Evento Edomex', description: resumen || '—' },
      motivo: decide || 'Mesa de ayuda OXED',
    });
    ctx.log.info({ caseNumber: c?.caseNumber, caso }, 'Evento Edomex: caso escalado');
    return c;
  } catch (err) {
    ctx.log.error({ err }, 'ALERTA: no se pudo crear el caso del evento');
    return null;
  }
}

/** Entrega el código: el texto real va a WhatsApp; en la DB y el historial queda enmascarado. */
async function deliverCode(ctx, row, nombre, correo) {
  await codes.logRequest({ phone: ctx.phone, conversationId: ctx.conv.id, fullName: nombre, email: correo, outcome: 'entregado', participantId: row.id, exam: row.exam || null });
  const text = codes.codeMessage(row);
  await sendTextMessage(ctx.phone, text);
  const masked = text.replace(row.code, '[código enviado]');
  await messageService.createOutbound(ctx.conv.id, masked);
  await store.addMessage(ctx.conv.id, 'assistant', masked);
  await setEvento(ctx, { paso: null, nombre: null, correo: null, ids: null, exams: null });
  ctx.log.info({ participantId: row.id, exam: row.exam }, 'Evento Edomex: código entregado');
  return { handled: true, evento: true };
}

/** Consulta de código determinística. null = no es de código, sigue el LLM del evento. */
async function codeTurn(ctx, text) {
  const meta = ctx.conv.metadata?.evento || {};
  const { phone, conv } = ctx;

  if (meta.paso === 'codigo_examen') {
    const choice = codes.examChoice(text, meta.exams || []);
    if (choice) {
      const rows = await prisma.eventParticipant.findMany({ where: { id: { in: meta.ids || [] } } });
      const row = rows.find((r) => r.exam === choice);
      if (row) return deliverCode(ctx, row, meta.nombre, meta.correo);
    }
    await setEvento(ctx, { paso: null });
    return null;
  }

  const parsed = codes.parseNameEmail(text);
  let trigger = codes.wantsCode(text);
  // Nombre + correo en un mensaje cuando la plática va de su código (aunque el
  // LLM los haya pedido por su cuenta): se busca aquí, nunca lo "busca" el LLM.
  if (!trigger && meta.paso !== 'codigo' && parsed.email && parsed.name) {
    const hist = await store.getHistory(conv.id).catch(() => []);
    const lastBot = [...hist].reverse().find((m) => m.role === 'assistant')?.content || '';
    if (/c[oó]digo|welcome to oxford|correo/i.test(lastBot)) trigger = true;
  }
  if (meta.paso !== 'codigo' && !trigger) return null;
  if (meta.paso === 'codigo' && !parsed.email && !parsed.name) { await setEvento(ctx, { paso: null }); return null; }
  if (trigger && !parsed.email && !parsed.name) {
    await setEvento(ctx, { paso: 'codigo' });
    await say(ctx, codes.TXT_PEDIR_DATOS);
    return { handled: true, evento: true };
  }
  const nombre = parsed.name || meta.nombre;
  const correo = parsed.email || meta.correo;
  if (!correo) { await setEvento(ctx, { paso: 'codigo', nombre }); await say(ctx, codes.TXT_PEDIR_CORREO); return { handled: true, evento: true }; }
  if (!nombre) { await setEvento(ctx, { paso: 'codigo', correo }); await say(ctx, codes.TXT_PEDIR_NOMBRE); return { handled: true, evento: true }; }

  const fails = await codes.recentFailures(phone);
  if (fails >= codes.MAX_FALLIDOS_HORA) {
    await codes.logRequest({ phone, conversationId: conv.id, fullName: nombre, email: correo, outcome: 'limite' });
    await createEventCase(ctx, { caso: 'No aparezco en lista', decide: 'Coordinación SECTI', nombre, correo, resumen: `${codes.MAX_FALLIDOS_HORA} intentos fallidos de consulta de código en 1 hora. Último intento: ${nombre} / ${correo}` });
    await setEvento(ctx, { paso: null, nombre: null, correo: null });
    await say(ctx, TEXTO_ESCALAMIENTO);
    return { handled: true, evento: true };
  }

  if (!(await codes.listLoaded())) {
    await codes.logRequest({ phone, conversationId: conv.id, fullName: nombre, email: correo, outcome: 'pendiente_lista' });
    await setEvento(ctx, { paso: null, nombre: null, correo: null });
    await say(ctx, codes.TXT_PENDIENTE);
    return { handled: true, evento: true };
  }

  const res = await codes.lookup(nombre, correo);
  if (res.kind === 'match') {
    const exams = [...new Set(res.rows.map((r) => r.exam).filter(Boolean))];
    if (res.rows.length > 1 && exams.length > 1) {
      await codes.logRequest({ phone, conversationId: conv.id, fullName: nombre, email: correo, outcome: 'multiple_examen' });
      await setEvento(ctx, { paso: 'codigo_examen', nombre, correo, ids: res.rows.map((r) => r.id), exams });
      await say(ctx, codes.examQuestion(exams));
      return { handled: true, evento: true };
    }
    return deliverCode(ctx, res.rows[0], nombre, correo);
  }

  await codes.logRequest({ phone, conversationId: conv.id, fullName: nombre, email: correo, outcome: 'fallido', detail: res.kind });
  if (res.kind === 'solo_nombre' || res.kind === 'solo_correo') {
    await createEventCase(ctx, { caso: 'Corrección de nombre o correo', decide: 'Mesa de ayuda OXED', nombre, correo,
      resumen: `Consulta de código: coincide ${res.kind === 'solo_nombre' ? 'solo el nombre' : 'solo el correo'} con la lista. Datos que dio: ${nombre} / ${correo}` });
    await setEvento(ctx, { paso: null, nombre: null, correo: null });
    await say(ctx, `Hola, teacher. No te encuentro con esos datos. ${TEXTO_ESCALAMIENTO.replace('Gracias, teacher. ', '')}`);
    return { handled: true, evento: true };
  }
  if (fails + 1 >= codes.MAX_FALLIDOS_HORA) {
    await createEventCase(ctx, { caso: 'No aparezco en lista', decide: 'Coordinación SECTI', nombre, correo, resumen: `No aparece en la lista tras ${fails + 1} intentos. Datos: ${nombre} / ${correo}. Falta CCT y municipio.` });
    await setEvento(ctx, { paso: null, nombre: null, correo: null });
    await say(ctx, 'Gracias por tus datos, teacher. No te encuentro en las listas de este proceso; la selección la realiza la SECTI. Ya pasé tu caso a la coordinación para que lo revise; te responderemos en un máximo de 20 minutos.');
    return { handled: true, evento: true };
  }
  await setEvento(ctx, { paso: 'codigo', nombre: null, correo: null });
  await say(ctx, codes.TXT_NO_ENCONTRADO);
  return { handled: true, evento: true };
}

const mentionsCode = (t) => { const n = String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase(); return !/salida|\bseb\b|pantalla roja/.test(n) && /(codig|acceso|clave|no me lleg|correo|entrar|ingresar|welcome)/.test(n); };

async function eventTurn(ctx, text, h) {
  const { conv, contact, phone, log } = ctx;
  await store.addMessage(conv.id, 'user', text);
  const coded = await codeTurn(ctx, text);
  if (coded) return coded;
  const history = renameLegacyPersona(await store.getHistory(conv.id), 'oxford_education').map((m) => ({ role: m.role, content: m.content }));
  const last = history[history.length - 1];
  if (last && last.role === 'user' && last.content === text) history.pop();

  let raw = await chat(buildEventPrompt(), history.slice(-16), text || '[mensaje sin texto]');

  // [PEDIR_CODIGO] solo si ESTE mensaje habla de código/acceso; si pregunta otra
  // cosa (p. ej. "¿qué evalúa el examen?"), se le pide al LLM que conteste eso.
  if (TAG_PEDIR_CODIGO.test(raw || '') && !mentionsCode(text)) {
    log.warn('Evento: [PEDIR_CODIGO] para un mensaje que no pide código — se reintenta para contestar la pregunta');
    raw = await chat(`${buildEventPrompt()}\n\nIMPORTANTE: en este mensaje el docente NO está pidiendo su código. Contesta su pregunta con la base de conocimiento y NO uses [PEDIR_CODIGO].`,
      history.slice(-16), text || '[mensaje sin texto]');
    raw = String(raw || '').replace(TAG_PEDIR_CODIGO, '').trim();
  }

  if (TAG_NO_ES_EVENTO.test(raw || '')) {
    log.info('Evento Edomex: no es docente → sale del modo evento al flujo comercial');
    await setMode(ctx, false);
    await h.persistFlowNode(conv, h.FREEFORM);
    return { handled: false }; // contesta el LLM comercial de siempre
  }

  if (TAG_PEDIR_CODIGO.test(raw || '')) {
    await setEvento(ctx, { paso: 'codigo' });
    await say(ctx, codes.TXT_PEDIR_DATOS);
    return { handled: true, evento: true };
  }
  const cfg = eventConfig();
  const esc = TAG_ESCALAR.exec(raw || '');
  let reply = sanitizeEventReply(stripTags(raw), cfg.contacts);
  if (esc) {
    const [, caso, decide, nombre, correo, resumen] = esc.map((x) => (x || '').trim());
    await createEventCase(ctx, { caso, decide, nombre, correo, resumen: resumen || text });
    if (!/20 minutos/.test(reply)) reply = TEXTO_ESCALAMIENTO;
  }
  await say(ctx, reply || 'Hola, teacher. ¿Me cuentas tu duda sobre tu examen Oxford TCC? Con gusto te ayudo.');
  return { handled: true, evento: true };
}
