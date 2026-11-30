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
import { buildEventPrompt, TAG_ESCALAR, TAG_NO_ES_EVENTO, stripTags, TEXTO_ESCALAMIENTO, TEXTO_BIENVENIDA, EVENT_LINK } from './prompt.js';
import { createCase } from '../ws/cases.js';
import { eventConfig } from '../ws/config.js';

export const EVENT_NODE = 'evento';
export const FILTRO_OPCION_3 = '3.- Soy docente del Edomex y tengo dudas de mi examen Oxford TCC';
const WEAK_OK_NODES = new Set([null, 'filtro_previo', 'ya_inscrito_stub', 'bienvenida']);

export const isEventEnabled = () => Boolean(env.OXED_EVENT_ENABLED);

/** ¿Esta conversación está en modo evento? (lo usa el guard anti-handoff). */
export function isEventConversation(conv) {
  if (!isEventEnabled()) return false; // flag apagado: nada del evento aplica
  return Boolean(conv && (conv.flowNode === EVENT_NODE || conv.metadata?.evento?.activo));
}

/** Con el flag prendido, filtro_previo muestra la opción 3. Devuelve un grafo nuevo (no muta el caché). */
export function withEventOption(graph) {
  if (!graph || !isEventEnabled() || !graph.filtro_previo) return graph;
  const fp = graph.filtro_previo;
  if (String(fp.texto || '').includes(FILTRO_OPCION_3)) return graph;
  return { ...graph, filtro_previo: { ...fp, texto: `${fp.texto}\n${FILTRO_OPCION_3}` } };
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
  for (const c of contacts) {
    for (const n of [c.nombre, ...c.nombre.split(/\s+/).slice(0, 1)]) {
      if (n && n.length > 3) out = out.replace(new RegExp(`\\b${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'gi'), 'el equipo de soporte');
    }
  }
  out = out.replace(/https?:\/\/[^\s)]+/g, (u) => (u.startsWith(EVENT_LINK.replace('/code', '')) ? u : EVENT_LINK));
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

async function eventTurn(ctx, text, h) {
  const { conv, contact, phone, log } = ctx;
  await store.addMessage(conv.id, 'user', text);
  const history = renameLegacyPersona(await store.getHistory(conv.id), 'oxford_education').map((m) => ({ role: m.role, content: m.content }));
  const last = history[history.length - 1];
  if (last && last.role === 'user' && last.content === text) history.pop();

  const raw = await chat(buildEventPrompt(), history.slice(-16), text || '[mensaje sin texto]');

  if (TAG_NO_ES_EVENTO.test(raw || '')) {
    log.info('Evento Edomex: no es docente → sale del modo evento al flujo comercial');
    await setMode(ctx, false);
    await h.persistFlowNode(conv, h.FREEFORM);
    return { handled: false }; // contesta el LLM comercial de siempre
  }

  const cfg = eventConfig();
  const esc = TAG_ESCALAR.exec(raw || '');
  let reply = sanitizeEventReply(stripTags(raw), cfg.contacts);
  if (esc) {
    const [, caso, decide, nombre, correo, resumen] = esc.map((x) => (x || '').trim());
    try {
      const c = await createCase({
        conv, contact, phone, programa: 'evento_edomex',
        draft: { fullName: nombre || 'sin nombre', email: correo || 'sin correo', stage: caso || 'Evento Edomex', description: resumen || text },
        motivo: decide || 'Mesa de ayuda OXED',
      });
      log.info({ caseNumber: c?.caseNumber, caso }, 'Evento Edomex: caso escalado');
    } catch (err) {
      log.error({ err }, 'ALERTA: no se pudo crear el caso del evento');
    }
    if (!/20 minutos/.test(reply)) reply = TEXTO_ESCALAMIENTO;
  }
  await say(ctx, reply || 'Hola, teacher. ¿Me cuentas tu duda sobre tu examen Oxford TCC? Con gusto te ayudo.');
  return { handled: true, evento: true };
}
