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
import { buildEventPrompt, TAG_ESCALAR, TAG_NO_ES_EVENTO, TAG_PEDIR_CODIGO, stripTags, TEXTO_ESCALAMIENTO, TEXTO_BIENVENIDA, EVENT_LINK, SEB_LINKS } from './prompt.js';
import { createCase, caseHolder } from '../ws/cases.js';
import { isAdvisorWindowOpen } from '../../../services/advisor-command.service.js';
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
  out = out.replace(/https?:\/\/[^\s)*]+/g, (u) => (u.startsWith(EVENT_LINK.replace('/code', '')) || SEB_LINKS.includes(u) ? u : EVENT_LINK));
  return out;
}

/**
 * Hook del motor (antes de W&S y del flujo comercial).
 * @returns {Promise<null|{handled:boolean}>} null = no es del evento, sigue el flujo normal
 */
/** Capturas en modo evento: se guardan en el caso (o quedan para el siguiente) y le llegan a quien lo atiende. */
async function storeEventImage(ctx, content) {
  if (!content || content.type !== 'image') return;
  const { storeAttachment } = await import('../ws/mode.js');
  await storeAttachment(ctx, content);
}

export async function handleEventTurn({ text, ctx, graph, currentFlowNode, menuKeyword, h, content = null }) {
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
    await storeEventImage(ctx, content);
    return await eventTurn(ctx, text, h, content);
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
  await storeEventImage(ctx, content);
  return await eventTurn(ctx, text, h, content);
}

async function setEvento(ctx, patch) {
  const evento = { ...(ctx.conv.metadata?.evento || {}), activo: true, ...patch };
  ctx.conv.metadata = await conversationService.mergeMetadata(ctx.conv.id, { evento });
}

const hhmmCdmx = (d) => new Intl.DateTimeFormat('es-MX', { timeZone: 'America/Mexico_City', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(d);
export const TEXTO_SEGUIMIENTO = 'Gracias, teacher. Agregué esta información a tu caso, que ya está con el equipo de soporte. Te responderemos por este medio o por correo.';

/**
 * Si la conversación ya tiene un caso del evento abierto, NO se abre otro (casos 7 y 8,
 * 12 y 13…): se agrega como seguimiento y, si quien lo atiende tiene su ventana abierta,
 * se le avisa. Devuelve el caso o null.
 */
async function appendToOpenCase(ctx, { caso, nombre, correo, resumen }) {
  const open = await prisma.supportCase.findFirst({ where: { conversationId: ctx.conv.id, programa: 'evento_edomex', status: { notIn: ['resuelto', 'duplicado'] } }, orderBy: { createdAt: 'desc' } }).catch(() => null);
  if (!open) return null;
  const nota = `Seguimiento ${hhmmCdmx(new Date())}${caso && caso !== open.stage ? ` [${caso}]` : ''}: ${resumen || '—'}`;
  await prisma.supportCase.update({
    where: { id: open.id },
    data: {
      description: `${open.description}\n\n${nota}`.slice(0, 5000),
      ...(nombre && (!open.fullName || open.fullName === 'sin nombre') ? { fullName: nombre } : {}),
      ...(correo && (!open.email || open.email === 'sin correo') ? { email: correo } : {}),
    },
  });
  ctx.log.info({ caseNumber: open.caseNumber }, 'Evento Edomex: seguimiento agregado al caso abierto (no se duplica)');
  try {
    const holder = ['asignado', 'atendiendo'].includes(open.status) ? caseHolder(open, eventConfig().contacts) : null;
    if (holder && await isAdvisorWindowOpen({ unit: 'oxford_education', advisorPhone: holder.phone })) {
      await sendTextMessage(holder.phone, `Caso #${open.caseNumber} (evento Edomex): el docente agregó información.\n${nota}`);
    }
  } catch (err) { ctx.log.warn({ err }, 'No se pudo avisar el seguimiento a quien atiende el caso'); }
  return { ...open, seguimiento: true };
}

async function createEventCase(ctx, { caso, decide, nombre, correo, resumen }) {
  const prev = await appendToOpenCase(ctx, { caso, nombre, correo, resumen });
  if (prev) return prev;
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

const LIMPIO = { paso: null, nombre: null, intentos: null, ids: null, exams: null, escalar: null, examPedido: null };

/**
 * Entrega el código: el texto real va a WhatsApp; en la DB y el historial queda enmascarado.
 * Antes lo liga a este número; si ya lo recibió OTRO número, no se entrega y se piden datos para escalar.
 */
async function deliverCode(ctx, row, nombre) {
  const { phone, conv } = ctx;
  if (!(await codes.bindPhone(row.id, phone))) {
    await codes.logRequest({ phone, conversationId: conv.id, fullName: nombre, outcome: 'otro_numero', participantId: row.id, exam: row.exam || null });
    ctx.log.warn({ participantId: row.id, exam: row.exam }, 'Evento Edomex: código ya ligado a otro número — no se entrega');
    return askForCaseData(ctx, codes.TXT_PEDIR_DATOS_REVISION, {
      caso: 'Corrección / código ya entregado a otro número', decide: 'Mesa de ayuda OXED', nombre,
      resumen: `Examen: ${codes.examLabel(row.exam)} (grupo ${row.group || '—'}). Pidió por este número un código que ya se entregó a otro WhatsApp (…${String(row.boundPhone || '').slice(-4) || '????'}). No se entregó. Nombre que dio: ${nombre}.`,
    });
  }
  await codes.logRequest({ phone, conversationId: conv.id, fullName: nombre, outcome: 'entregado', participantId: row.id, exam: row.exam || null });
  const text = codes.codeMessage(row);
  await sendTextMessage(phone, text);
  const masked = text.replace(row.code, '[código enviado]');
  await messageService.createOutbound(conv.id, masked);
  await store.addMessage(conv.id, 'assistant', masked);
  await setEvento(ctx, LIMPIO);
  ctx.log.info({ participantId: row.id, exam: row.exam }, 'Evento Edomex: código entregado');
  return { handled: true, evento: true };
}

/** Pide correo + CCT/escuela + municipio; el caso se crea con su siguiente mensaje. */
/** Pidió el código de un examen en cuya lista no está (p. ej. Certificación, y solo aparece en Diagnóstico) → escala. */
async function notInExamList(ctx, exam, nombre, otros = []) {
  await codes.logRequest({ phone: ctx.phone, conversationId: ctx.conv.id, fullName: nombre, outcome: 'no_en_examen', exam, detail: otros.join(',') || null });
  return askForCaseData(ctx, codes.txtNoEnLista(exam), { caso: `No aparezco en lista (${codes.examLabel(exam)})`, decide: 'Coordinación SECTI', nombre,
    resumen: `Pidió el código de ${codes.examLabel(exam)} y no aparece en esa lista${otros.length ? `; sí aparece en: ${otros.map(codes.examLabel).join(', ')}` : ''}. Nombre: ${nombre}.` });
}

async function askForCaseData(ctx, texto, escalar) {
  await setEvento(ctx, { ...LIMPIO, paso: 'datos_caso', escalar });
  await say(ctx, texto);
  return { handled: true, evento: true };
}

async function escalateNow(ctx, escalar, datos) {
  const correo = datos ? codes.parseNameEmail(datos).email : null;
  const c = await createEventCase(ctx, { ...escalar, correo, resumen: `${escalar.resumen}${datos ? ` Datos que dio (correo, CCT/escuela, municipio): ${datos}` : ' Sin datos de CCT/municipio.'}` });
  await setEvento(ctx, LIMPIO);
  await say(ctx, c?.seguimiento ? TEXTO_SEGUIMIENTO : TEXTO_ESCALAMIENTO);
  return { handled: true, evento: true };
}

/** Consulta de código determinística (solo nombre completo). null = no es de código, sigue el LLM del evento. */
async function codeTurn(ctx, text) {
  const meta = ctx.conv.metadata?.evento || {};
  const { phone, conv } = ctx;

  // Su respuesta a "compárteme tu correo, CCT y municipio" → se crea el caso.
  if (meta.paso === 'datos_caso' && meta.escalar) return escalateNow(ctx, meta.escalar, String(text || '').slice(0, 500));

  if (meta.paso === 'codigo_examen') {
    const choice = codes.examChoice(text, meta.exams || []);
    if (choice) {
      const rows = await prisma.eventParticipant.findMany({ where: { id: { in: meta.ids || [] } } });
      const row = rows.find((r) => r.exam === choice);
      if (row) return deliverCode(ctx, row, meta.nombre);
      return notInExamList(ctx, choice, meta.nombre, [...new Set(rows.map((r) => r.exam))]);
    }
    await setEvento(ctx, { paso: null });
    return null;
  }

  const expecting = meta.paso === 'codigo';
  const pedido = codes.mentionedExam(text) || meta.examPedido || null;
  let trigger = codes.wantsCode(text);
  const parsed = codes.parseNameEmail(text, expecting || trigger);
  // Nombre completo cuando el último mensaje del bot (p. ej. el LLM por su cuenta) se lo pidió:
  // se busca aquí, nunca lo "busca" el LLM.
  if (!trigger && !expecting && parsed.name) {
    const hist = await store.getHistory(conv.id).catch(() => []);
    const lastBot = [...hist].reverse().find((m) => m.role === 'assistant')?.content || '';
    if (/nombre completo|welcome to oxford/i.test(lastBot) && codes.parseNameEmail(text, true).name) trigger = true;
  }
  if (!expecting && !trigger) return null;
  const nombre = parsed.name;
  if (expecting && !nombre) { await setEvento(ctx, { paso: null }); return null; }
  if (!nombre) {
    await setEvento(ctx, { paso: 'codigo', intentos: meta.intentos || 0, examPedido: pedido });
    await say(ctx, await codes.askNameText(text));
    return { handled: true, evento: true };
  }

  const fails = await codes.recentFailures(phone);
  if (fails >= codes.MAX_FALLIDOS_HORA) {
    await codes.logRequest({ phone, conversationId: conv.id, fullName: nombre, outcome: 'limite' });
    return askForCaseData(ctx, codes.TXT_PEDIR_DATOS_CASO, { caso: 'No aparezco en lista', decide: 'Coordinación SECTI', nombre,
      resumen: `${codes.MAX_FALLIDOS_HORA} intentos fallidos de consulta de código en 1 hora. Último nombre que dio: ${nombre}.` });
  }

  if (!(await codes.listLoaded())) {
    await codes.logRequest({ phone, conversationId: conv.id, fullName: nombre, outcome: 'pendiente_lista' });
    await setEvento(ctx, LIMPIO);
    await say(ctx, codes.TXT_PENDIENTE);
    return { handled: true, evento: true };
  }

  const res = await codes.lookup(nombre);
  if (res.kind === 'match') {
    const ok = res.rows.filter((r) => !r.ambiguous);
    if (!ok.length) {
      await codes.logRequest({ phone, conversationId: conv.id, fullName: nombre, outcome: 'homonimo' });
      return askForCaseData(ctx, codes.TXT_PEDIR_DATOS_REVISION.replace('Por seguridad no puedo enviar ese código por este medio', 'Necesito confirmar tus datos antes de enviarte el código'),
        { caso: 'Corrección / homónimo en la lista', decide: 'Mesa de ayuda OXED', nombre,
          resumen: `Examen: ${[...new Set(res.rows.map((r) => codes.examLabel(r.exam)))].join(', ')}. Hay ${res.rows.length} registros con el mismo nombre completo; no se entregó código. Nombre: ${nombre}.` });
    }
    let exams = [...new Set(ok.map((r) => r.exam).filter(Boolean))];
    // Pide un examen en cuya lista no está → no se le da el otro código: escala.
    if (pedido && !exams.includes(pedido)) return notInExamList(ctx, pedido, nombre, exams);
    // Solo está en el Diagnóstico y no dijo cuál: se pregunta igual (casi todos buscan ya la Certificación).
    if (!pedido && exams.length === 1 && exams[0] === 'DIAGNOSTIC' && (await codes.examLoaded('CERTIFICATION'))) exams = ['DIAGNOSTIC', 'CERTIFICATION'];
    if (exams.length > 1) {
      await codes.logRequest({ phone, conversationId: conv.id, fullName: nombre, outcome: 'multiple_examen' });
      await setEvento(ctx, { paso: 'codigo_examen', nombre, ids: ok.map((r) => r.id), exams });
      await say(ctx, codes.examQuestion(exams));
      return { handled: true, evento: true };
    }
    return deliverCode(ctx, ok[0], nombre);
  }

  // Parcial o sin coincidencia: MISMA respuesta (no revela si está en la lista).
  const intentos = (meta.intentos || 0) + 1;
  await codes.logRequest({ phone, conversationId: conv.id, fullName: nombre, outcome: 'fallido', detail: res.kind });
  if (intentos >= codes.MAX_INTENTOS_NOMBRE) {
    const previos = [meta.nombre, nombre].filter(Boolean).join(' / ');
    return askForCaseData(ctx, codes.TXT_PEDIR_DATOS_CASO, { caso: 'No aparezco en lista', decide: 'Coordinación SECTI', nombre,
      resumen: `No aparece en la lista tras ${intentos} intentos (${res.kind === 'parcial' ? `coincidencia parcial con ${res.candidatos} registro(s)` : 'sin coincidencia'}). Nombres que dio: ${previos}.` });
  }
  await setEvento(ctx, { paso: 'codigo', nombre, intentos, examPedido: pedido });
  await say(ctx, codes.TXT_NOMBRE_COMPLETO);
  return { handled: true, evento: true };
}

const mentionsCode = (t) => { const n = String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase(); return !/salida|\bseb\b|pantalla roja/.test(n) && /(codig|acceso|clave|contrasen|password|no me lleg|correo|entrar|ingresar|welcome|mi nombre|me llamo)/.test(n); };

const PROBLEMA_RE = /(no (puedo|me deja|carga|abre|avanza|funciona|entra|sirve|aparece)|error|incidencia|problema|falla|se (queda|qued[oó]|traba|trab[oó]|congel|cierra|cerr[oó])|congelad|pantalla (roja|en blanco|blanca)|cargando|bloquead|no logro|sigue igual|no se puede)/i;
const MIN_ESPERA = 10;

/**
 * ¿Escalar sin esperar a que el docente diga que los pasos no funcionaron?
 *   - manda captura (sola o con texto de problema): casi siempre es un error en pantalla;
 *   - o dice que lleva MIN_ESPERA+ minutos atorado ("lleva más de 15 min cargando").
 * @returns {string|null} motivo
 */
export function autoEscalateReason(text, content) {
  const t = String(text || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const isImage = content?.type === 'image';
  const bare = !t.trim() || t.trim() === '[imagen]';
  if (isImage && (bare || PROBLEMA_RE.test(t))) return 'mandó captura de un problema';
  const mins = [...t.matchAll(/(\d{1,3})\s*(min|minutos?|mins)\b/g)].map((m) => Number(m[1]));
  const horas = /\b(\d+|una|media)\s*horas?\b/.test(t);
  if ((horas || mins.some((m) => m >= MIN_ESPERA)) && PROBLEMA_RE.test(t)) return `lleva ${horas ? 'horas' : `${Math.max(...mins)}+ min`} con el problema`;
  return null;
}
export const TEXTO_YA_ESCALADO = 'Además, ya pasé tu caso al equipo de soporte para que te ayude; te responderemos por este medio en un máximo de 20 minutos. Si con estos pasos se resuelve, avísame.';

async function eventTurn(ctx, text, h, content = null) {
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
    // Si aun así solo devuelve la etiqueta (vacío), sí habla de su código: se piden sus datos.
    raw = stripTags(raw) ? String(raw || '').replace(TAG_PEDIR_CODIGO, '').trim() : '[PEDIR_CODIGO]';
  }

  if (TAG_NO_ES_EVENTO.test(raw || '')) {
    log.info('Evento Edomex: no es docente → sale del modo evento al flujo comercial');
    await setMode(ctx, false);
    await h.persistFlowNode(conv, h.FREEFORM);
    return { handled: false }; // contesta el LLM comercial de siempre
  }

  if (TAG_PEDIR_CODIGO.test(raw || '')) {
    await setEvento(ctx, { paso: 'codigo', examPedido: codes.mentionedExam(text) || ctx.conv.metadata?.evento?.examPedido || null });
    await say(ctx, await codes.askNameText(text));
    return { handled: true, evento: true };
  }
  const cfg = eventConfig();
  const esc = TAG_ESCALAR.exec(raw || '');
  let reply = sanitizeEventReply(stripTags(raw), cfg.contacts);
  if (esc) {
    const [, caso, decide, nombre, correo, resumen] = esc.map((x) => (x || '').trim());
    const c = await createEventCase(ctx, { caso, decide, nombre, correo, resumen: resumen || text });
    if (c?.seguimiento) reply = TEXTO_SEGUIMIENTO;
    else if (!/20 minutos/.test(reply)) reply = TEXTO_ESCALAMIENTO;
  } else {
    // Captura de un error o mucho tiempo atorado: da los pasos Y escala a la vez.
    const motivo = autoEscalateReason(text, content);
    if (motivo) {
      const c = await createEventCase(ctx, { caso: 'Problema técnico (escalado automático)', decide: 'Mesa de ayuda OXED', nombre: null, correo: null,
        resumen: `Escalado automático: ${motivo}. Mensaje: "${String(text || '').slice(0, 400)}". Ox le dio los pasos de la base.` });
      if (c) reply = `${reply || 'Hola, teacher. Gracias por la captura.'}\n\n${c.seguimiento ? 'Agregué esto a tu caso, que ya está con el equipo de soporte.' : TEXTO_YA_ESCALADO}`;
      log.info({ motivo, caseNumber: c?.caseNumber }, 'Evento Edomex: escalado automático');
    }
  }
  await say(ctx, reply || 'Hola, teacher. ¿Me cuentas tu duda sobre tu examen Oxford TCC? Con gusto te ayudo.');
  return { handled: true, evento: true };
}
