// Uso: EV_ON=1 EQ_FLOW=<dump de Flujo Ori .json> EQ_FAQ=<dump de FAQ Oxford .json> node --experimental-test-module-mocks scripts/test-evento-flow.mjs
import assert from 'node:assert';
import { mock } from 'node:test';

// ── Estado fake compartido (reseteable entre escenarios) ───────────────────
const SENT = [];           // { to, text }
const TEMPLATES_SENT = []; // { to, name, lang, params }
let DB_CONV;
let DB_LEAD;
let officeHoursOverride = true;
let EXTRACT_RESULT = {};
let DB_TRAVEL_LEAD;              // lead de la unidad Travel (handoff cruzado)
const TRAVEL_TEMPLATES = [];     // plantillas enviadas a la asesora de viajes    // lo que "extrae" el LLM en el próximo turno de solicitud_datos/ya_inscrito_stub
let CHAT_REPLY = 'Claro, con gusto te cuento más sobre eso 😊'; // respuesta conversacional del respaldo LLM
let ON_CHAT = null; // efecto opcional DURANTE la llamada al LLM (simula otro paso que escribe en el turno)

function resetState() {
  SENT.length = 0;
  TEMPLATES_SENT.length = 0;
  DB_CONV = { id: 'conv1', status: 'active', flowNode: null };
  DB_LEAD = {
    id: 'lead1', contactId: 'c1', temperature: 'nuevo', status: 'nuevo',
    tags: [], notes: null, assignedAdvisor: null, zoneKey: undefined,
    state: null, municipality: null, fullName: null, institutionName: null,
    primaryProduct: null, primaryProductLabel: null, leadType: null, role: null,
  };
  officeHoursOverride = true;
  EXTRACT_RESULT = {};
  DB_TRAVEL_LEAD = {
    id: 'tlead1', contactId: 'c1', status: 'nuevo', ticketNumber: 77,
    parentName: null, schoolCode: null, programInterest: null, destination: null,
    leadType: null, assignedAdvisor: null, notes: null, travelerName: null, travelerAge: null,
  };
  TRAVEL_TEMPLATES.length = 0;
  CHAT_REPLY = 'Claro, con gusto te cuento más sobre eso 😊';
  ON_CHAT = null;
}
resetState();


const LLM = [];
const CASES = [];
const HIST = []; const ATTS = [];
const PARTS = [];
const REQS = [];
const PERSISTED = [];
let WINDOW_OPEN = true;
const NOTIFS = [];
import fs from 'node:fs';
const FLOW_ROWS = JSON.parse(fs.readFileSync(process.env.EQ_FLOW,'utf8'));
const FAQ_ROWS = JSON.parse(fs.readFileSync(process.env.EQ_FAQ,'utf8'));
mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-25T17:00:00Z') });
// ── Mocks de infraestructura ─────────────────────────────────────────────────
const noop = () => {};
const logger = { info: noop, warn: noop, error: noop, debug: noop, fatal: noop, trace: noop };
logger.child = () => logger;

mock.module('../src/utils/logger.js', { defaultExport: logger });
mock.module('../src/utils/phone.js', { namedExports: { normalizePhone: (p) => (String(p).startsWith('+') ? p : `+521${p}`) } });
mock.module('../src/core/whatsapp/parser.js', {
  namedExports: { extractMessageContent: (m) => (m.type === 'image' ? { text: '[Imagen]', type: 'image', mediaUrl: m.image.id } : { text: m.text?.body ?? '', type: 'text', mediaUrl: null }) },
});
mock.module('../src/core/ai/claude.js', {
  namedExports: {
    // Un solo mock cubre los DOS usos del LLM: el extractor estructurado
    // (solicitud_datos/ya_inscrito_stub, systemPrompt distintivo) y el respaldo
    // conversacional (processWithAI, prompt normal de Ori).
    chat: async (systemPrompt, history, userMessage) => {
      LLM.push({ kind: systemPrompt.includes('extractor de datos') ? 'extractor' : 'chat', systemPrompt, history, userMessage });
      if (systemPrompt.includes('extractor de datos')) return JSON.stringify(EXTRACT_RESULT);
      if (ON_CHAT) ON_CHAT();
      return CHAT_REPLY;
    },
  },
});
mock.module('../src/config/env.js', {
  namedExports: {
    env: {
      OXED_FOREIGN_LEAD_FALLBACK: 'meeting_link', OXED_EVENT_ENABLED: process.env.EV_ON === '1', OXED_EVENT_CONTACTS: 'Karen Méndez|5500000001; María José Rendón|5500000002; Jorge Gil|5500000003; Alberto Romero|5500000004; Iván Vázquez|5500000005; Julio Gerner|5500000006', OXED_EVENT_SLA_MINUTES: 3, OXED_EVENT_SLA_HOURS: '24/7', OXED_EVENT_TEMPLATE: 'caso_ws_ox',
      OXED_ADVISOR_TEMPLATE_NAME: 'nuevo_lead_oxford',
      OXED_ADVISOR_TEMPLATE_LANG: 'es_MX',
      // Credenciales de TRAVEL: el handoff cruzado notifica a la asesora de
      // viajes con el número y la plantilla de esa unidad, no con los de Ori.
      WA_PHONE_NUMBER_ID_TRAVEL: 'pnid-travel',
      TRAVEL_ADVISOR_TEMPLATE_NAME: 'nuevo_lead_travel',
      TRAVEL_ADVISOR_TEMPLATE_LANG: 'es_MX',
    },
  },
});
mock.module('../src/core/database/client.js', {
  // travelLead lo consulta pickAdvisor de Miri en el handoff cruzado.
  defaultExport: {
    oxfordLead: { groupBy: async () => [] },   // round-robin → primer asesor de la zona
    supportCase: {
      create: async ({ data }) => { const c = { id: 'case' + (CASES.length + 1), caseNumber: CASES.length + 1, triedKeys: [], attempts: [], ...data }; CASES.push(c); return { ...c }; },
      update: async ({ where, data }) => { const c = CASES.find((x) => x.id === where.id); Object.assign(c, data); return { ...c }; },
      findUnique: async ({ where }) => { const c = CASES.find((x) => x.id === where.id || x.caseNumber === where.caseNumber); return c ? { ...c } : null; },
      findFirst: async ({ where }) => { const c = CASES.filter((x) => x.conversationId === where.conversationId && (!where.programa || x.programa === where.programa) && (!where.status?.notIn || !where.status.notIn.includes(x.status))).at(-1); return c ? { ...c } : null; },
      findMany: async ({ where }) => CASES.filter((c) => (!where.programa || c.programa === where.programa) && (typeof where.status === 'string' ? c.status === where.status : where.status?.in ? where.status.in.includes(c.status) : true) && (!where.slaDueAt || c.slaDueAt <= where.slaDueAt.lte) && (!where.notifyAt || c.notifyAt <= where.notifyAt.lte)).map((c) => ({ ...c })),
      updateMany: async ({ where, data }) => { const c = CASES.find((x) => x.id === where.id && (!where.status || (where.status.in ? where.status.in.includes(x.status) : x.status === where.status)) && (!where.assignedKey || x.assignedKey === where.assignedKey)); if (!c) return { count: 0 }; Object.assign(c, data); return { count: 1 }; },
    },
    eventParticipant: {
      count: async (a) => PARTS.filter((r) => !a?.where?.exam || r.exam === a.where.exam).length,
      findMany: async ({ where }) => PARTS.filter((r) => (typeof where.nameNorm === 'string' ? r.nameNorm === where.nameNorm : true)
        && (where.AND ? where.AND.every((c) => r.nameNorm.includes(c.nameNorm.contains)) : true)
        && (where.id?.in ? where.id.in.includes(r.id) : true)).map((r) => ({ ...r })),
      updateMany: async ({ where, data }) => { const r = PARTS.find((x) => x.id === where.id && (!x.boundPhone || x.boundPhone === where.OR[1].boundPhone)); if (!r) return { count: 0 }; Object.assign(r, data); return { count: 1 }; },
    },
    eventCodeRequest: {
      create: async ({ data }) => { REQS.push({ ...data, createdAt: new Date() }); return data; },
      count: async ({ where }) => REQS.filter((r) => r.phone === where.phone && r.outcome === where.outcome).length,
    },
    caseAttachment: { findMany: async () => [], updateMany: async () => ({ count: 0 }), count: async () => 0, create: async ({ data }) => { ATTS.push(data); return { id: 'att' + ATTS.length, ...data }; }, update: async () => ({}) },
    travelLead: { groupBy: async () => [] },   // carrusel de viajes → primera del track
  },
});
mock.module('../src/services/contact.service.js', {
  namedExports: { findOrCreate: async () => ({ id: 'c1', name: null, phone: '+5215500000000' }) },
});
mock.module('../src/services/conversation.service.js', {
  namedExports: {
    findActiveOrCreate: async () => ({ ...DB_CONV }),
    mergeMetadata: async (_id, patch) => { DB_CONV.metadata = { ...(DB_CONV.metadata || {}), ...patch }; return { ...DB_CONV.metadata }; },
    update: async (_id, data) => { Object.assign(DB_CONV, data); return { ...DB_CONV }; },
  },
});
mock.module('../src/services/message.service.js', {
  namedExports: { createInbound: async () => ({}), createOutbound: async (_id, t) => { PERSISTED.push(t); return {}; } },
});
mock.module('../src/units/oxford-education/lead.service.js', {
  namedExports: {
    findOrCreateOxfordLead: async () => ({ ...DB_LEAD }),
    updateOxfordLead: async (_id, data) => { Object.assign(DB_LEAD, data); return { ...DB_LEAD }; },
    getOxfordLeadById: async () => ({ ...DB_LEAD }),
  },
});
mock.module('../src/units/oxford-education/store.js', {
  namedExports: {
    acquireContactLock: async () => true,
    releaseContactLock: async () => {},
    getHistory: async () => HIST.slice(),
    formatForClaude: (h) => h,
    addMessage: async (_id, role, content) => { HIST.push({ role, content }); },
  },
});
mock.module('../src/units/oxford-education/whatsapp.js', {
  namedExports: {
    sendTextMessage: async (to, text) => { SENT.push({ to, text }); },
    sendTemplateMessage: async (to, name, lang, params) => { TEMPLATES_SENT.push({ to, name, lang, params }); },
    sendImageMessage: async () => {}, sendTemplateWithImage: async () => {}, uploadMedia: async () => 'm', downloadMedia: async () => ({ buffer: Buffer.from('img'), mimeType: 'image/jpeg' }),
    markMessageAsRead: async () => {},
  },
});
mock.module('../src/units/oxford-education/sheets-sync.js', {
  namedExports: { syncOxfordLeadToSheet: async () => {}, deriveTemperature: () => 'warm' },
});
mock.module('../src/units/oxford-education/office-hours.js', {
  namedExports: {
    isWithinOfficeHours: () => officeHoursOverride,
    OUT_OF_HOURS_NOTICE: 'las asesoras atienden de lunes a viernes de 9:00 a 18:00 (CDMX) y te contactarán en ese horario',
  },
});

let flowRowsOverride = FLOW_ROWS;
// ── Lado TRAVEL: el handoff cruzado crea el lead allá y notifica con SU
// plantilla y SU phone_number_id (por eso el cliente de core, no el de Ori).
mock.module('../src/services/lead.service.js', {
  namedExports: {
    findOrCreateTravelLead: async () => ({ ...DB_TRAVEL_LEAD }),
    updateTravelLead: async (_id, d) => { Object.assign(DB_TRAVEL_LEAD, d); return { ...DB_TRAVEL_LEAD }; },
    updateTravelLeadStatus: async (_id, st) => { DB_TRAVEL_LEAD.status = st; return { ...DB_TRAVEL_LEAD }; },
    getTravelLeadById: async () => ({ ...DB_TRAVEL_LEAD }),
    addMaterialSent: async () => {},
  },
});
mock.module('../src/core/whatsapp/client.js', {
  namedExports: {
    sendTextMessage: async () => {},
    sendTemplateMessage: async (to, name, lang, components, pnid) =>
      { TRAVEL_TEMPLATES.push({ to, name, pnid, params: (components?.[0]?.parameters || []).map((x) => x.text) }); },
    sendMediaMessage: async () => {},
    sendMediaMessageByUrl: async () => {},
  },
});
mock.module('../src/core/sheets/leads-sync.js', { namedExports: { syncLeadToSheet: async () => {} } });
// buildTicketFields (travel/actions.js) busca el nombre canónico del colegio en
// la hoja VIVA de precios; sin mock haría una llamada real a Google y la
// notificación se perdería en silencio (sendAdvisorNotification traga su error).
mock.module('../src/units/travel/prices.js', {
  namedExports: {
    findSchoolPrices: async () => null,
    isQuotable: () => false, isSinglePrice: () => false,
    isAllInclusiveHotel: () => false, isWinterBreakRow: () => false,
  },
});

mock.module('../src/core/sheets/cache.js', {
  namedExports: {
    getOxfordFlowRows: async () => flowRowsOverride,
    getOxfordFAQ: async () => FAQ_ROWS,
    getWsOtccFAQ: async () => [],
    // getSchool lo usa buildTicketFields de travel/actions.js en el handoff
    // cruzado. Sin él, la notificación reventaba y se perdía en silencio: su
    // catch traga el error para no tumbar el handoff.
    getSchool: async () => null,
  },
});


mock.module('../src/services/advisor-command.service.js', { namedExports: { isAdvisorWindowOpen: async () => WINDOW_OPEN, recordAdvisorCommand: async () => {} } });
mock.module('../src/services/advisor-notification.service.js', { namedExports: { recordAdvisorNotification: async (n) => { NOTIFS.push(n); }, applyStatusUpdates: async () => {} } });

const { handleMessage } = await import('../src/units/oxford-education/handler.js');
const { executeHandoffToAdvisor } = await import('../src/units/oxford-education/actions.js');
const { processWsCases } = await import('../src/units/oxford-education/ws/cases.js');
const { eventConfig } = await import('../src/units/oxford-education/ws/config.js');
const { handleWsSupportCommand } = await import('../src/units/oxford-education/ws/commands.js');
const { sanitizeEventReply } = await import('../src/units/oxford-education/evento/flow.js');
const msg = (text, from = '5215500000000') => ({ from, id: 'wamid.x', type: 'text', text: { body: text } });
let pass = 0; const ok = (n) => { console.log('  ✓ ' + n); pass++; };
const FLOW = FLOW_ROWS;
const reset = () => { HIST.length = 0; resetState(); flowRowsOverride = FLOW; CASES.length = 0; NOTIFS.length = 0; LLM.length = 0; WINDOW_OPEN = true; };
const lastChat = () => LLM.filter((c) => c.kind === 'chat').at(-1);

// 1. Pregunta de examen en conversación nueva → NO entra directo: bienvenida + filtro con la opción 3 (pedido del cliente, 11-dic)
reset(); CHAT_REPLY = 'respuesta comercial';
await handleMessage(msg('Hola, quiero información de la certificación Oxford TCC, no me llegó el código'), 'pnid');
assert.notStrictEqual(DB_CONV.flowNode, 'evento', 'no entra directo al modo evento');
assert.ok(!DB_CONV.metadata?.evento?.activo);
assert.ok(SENT.some((m) => m.text.includes('Gracias por escribir a Oxford Education')), 'bienvenida normal');
assert.ok(SENT.some((m) => m.text.includes('3.- Soy docente del Edomex')), 'pregunta primero con la opción 3');
ok('pregunta de examen/código en conversación nueva → primero bienvenida y filtro, no entra directo');

// 1b. Opción 3 → modo evento con prompt aislado (sin FAQ comercial ni fila roja)
SENT.length = 0;
await handleMessage(msg('3'), 'pnid');
assert.strictEqual(DB_CONV.flowNode, 'evento');
CHAT_REPLY = 'Hola, teacher. Los códigos se enviaron por correo con el título Welcome to Oxford TCC. ¿Me ayudas a revisar en spam?';
await handleMessage(msg('Buenas tardes, los audios del examen no cargan'), 'pnid');
assert.ok(lastChat().systemPrompt.includes('BASE DE CONOCIMIENTO') && lastChat().systemPrompt.includes('assessmentq.com/code'), 'prompt aislado del evento');
assert.ok(!lastChat().systemPrompt.includes('FAQ Oxford') && !lastChat().systemPrompt.includes('INFORMACIÓN DE PRODUCTOS') && !/Alphable|English Life/.test(lastChat().systemPrompt), 'sin FAQ ni catálogo comercial');
assert.ok(!lastChat().systemPrompt.includes('Tutorial College') && !lastChat().systemPrompt.includes('reconocido por la SEP'), 'sin la fila roja');
assert.ok(DB_CONV.metadata?.evento?.activo);
ok('opción 3 → modo evento con prompt aislado (sin FAQ comercial ni fila roja)');

// 1c. En filtro_previo, contestar con texto (no la opción 3) sigue el flujo normal
reset(); await handleMessage(msg('Hola'), 'pnid');
await handleMessage(msg('quiero certificarme de forma individual'), 'pnid');
assert.notStrictEqual(DB_CONV.flowNode, 'evento');
ok('en filtro_previo, texto que no es la opción 3 no entra al modo evento');

// 2. filtro_previo muestra opción 3 y la opción 3 entra al evento
reset();
await handleMessage(msg('Hola'), 'pnid');
assert.ok(SENT[1].text.includes('3.- Soy docente del Edomex'), 'opción 3 visible');
assert.strictEqual(SENT[0].text, '¡Hola! Gracias por escribir a Oxford Education. ¿En qué puedo apoyarte hoy?', 'bienvenida sin horario con el flag');
SENT.length = 0;
await handleMessage(msg('3'), 'pnid');
assert.strictEqual(DB_CONV.flowNode, 'evento'); assert.ok(SENT[0].text.startsWith('Hola, teacher'));
ok('filtro_previo con flag → opción 3 → modo evento');

// 3. Escalamiento: caso del evento, aviso a Karen (texto, ventana abierta), plantilla Escalamiento al docente, sin handoff comercial
SENT.length = 0; TEMPLATES_SENT.length = 0;
CHAT_REPLY = 'Gracias, teacher, ya registré tu caso. [ESCALAR|No aparezco en lista|Coordinación SECTI|Ana María López Pérez|ana@ejemplo.mx|CCT 15EPR0001X, municipio Toluca]';
await handleMessage(msg('Ana María López Pérez, ana@ejemplo.mx, CCT 15EPR0001X, Toluca'), 'pnid');
assert.strictEqual(CASES.length, 1); const c1 = CASES[0];
assert.strictEqual(c1.programa, 'evento_edomex'); assert.strictEqual(c1.assignedKey, 'ev1'); assert.strictEqual(c1.status, 'asignado');
assert.ok(SENT.some((m) => m.to.endsWith('5500000001') && m.text.includes('Quién decide: Coordinación SECTI')), 'aviso a Karen con Quién decide');
assert.ok(SENT.some((m) => m.text.includes('máximo de 20 minutos')), 'plantilla Escalamiento al docente');
assert.ok(!SENT.some((m) => /\[ESCALAR/.test(m.text)), 'no se filtra la etiqueta');
assert.strictEqual(TEMPLATES_SENT.length, 0, 'ninguna plantilla comercial'); assert.ok(!DB_LEAD.assignedAdvisor);
ok('escalamiento → caso evento, aviso a Karen por texto con "Quién decide", docente recibe Escalamiento');

// 3b. Fuera de horario (domingo 3:00 CDMX) el caso del evento avisa de inmediato
{
  const { createCase } = await import('../src/units/oxford-education/ws/cases.js');
  const n0 = CASES.length; SENT.length = 0;
  const c = await createCase({ conv: { id: 'convX' }, contact: { id: 'c1' }, phone: '5215500000000', programa: 'evento_edomex', now: new Date('2026-11-29T09:00:00Z'),
    draft: { fullName: 'Prueba Madrugada', email: 'x@x.mx', stage: 'Quejas', description: 'prueba' }, motivo: 'Mesa de ayuda OXED' });
  assert.strictEqual(c.status, 'asignado'); assert.ok(SENT.some((m) => m.to.endsWith('5500000001')));
  CASES.splice(n0);
  ok('fuera de horario (domingo 3:00) el caso del evento avisa de inmediato a la primera persona');
}

// 3c. Con el flag prendido, la derivación comercial fuera de horario NO menciona horario y SÍ avisa a la asesora
resetState(); flowRowsOverride = FLOW; LLM.length = 0; officeHoursOverride = false;
for (const [t, ex] of [['Hola'], ['2'], ['datos', { full_name: 'Ana López', role: 'Coordinadora', institution_name: 'Colegio Test', lead_type: 'institucion', state: 'Jalisco', municipality: 'Guadalajara' }], ['1'], ['1']]) { EXTRACT_RESULT = ex || {}; await handleMessage(msg(t), 'pnid'); officeHoursOverride = false; }
SENT.length = 0; TEMPLATES_SENT.length = 0;
const { isWithinOfficeHours: _w } = await import('../src/units/oxford-education/office-hours.js');
assert.strictEqual(_w(), false, 'simula fuera de horario');
await handleMessage(msg('Sí, me interesa'), 'pnid');
assert.ok(SENT.some((m) => m.text.includes('Te conecto con')), 'deriva');
assert.ok(!SENT.some((m) => /Una nota|lunes a viernes|horario/i.test(m.text)), 'sin aviso de horario: ' + JSON.stringify(SENT.map((m) => m.text)));
assert.strictEqual(TEMPLATES_SENT.length, 1, 'la asesora recibe el aviso');
ok('flag prendido: derivación comercial fuera de horario sin mencionar horario, y la asesora sí se avisa');

// 4. Cadena de 6 a 3 minutos, 24/7, luego queda pendiente
const t0 = new Date(c1.slaDueAt).getTime() - 3 * 60000;
const order = [];
for (let i = 1; i <= 6; i++) { order.push(CASES[0].assignedKey); await processWsCases(new Date(t0 + i * 3 * 60000 + 1000), eventConfig()); }
assert.deepStrictEqual(order, ['ev1', 'ev2', 'ev3', 'ev4', 'ev5', 'ev6']);
assert.strictEqual(CASES[0].status, 'sin_confirmar');
ok('cadena recorre a los 6 cada 3 minutos y queda sin_confirmar');

// 5. Cualquiera de los 6 lo toma con ATIENDO tardío; LISTO lo cierra
SENT.length = 0;
await handleWsSupportCommand(msg('ATIENDO 1', '5215500000006'));
assert.strictEqual(CASES[0].status, 'atendiendo'); assert.strictEqual(CASES[0].confirmedBy, 'Julio Gerner');
await handleWsSupportCommand(msg('LISTO 1', '5215500000006'));
assert.strictEqual(CASES[0].status, 'resuelto');
ok('ATIENDO tardío y LISTO desde un contacto del evento');

// 6. Ventana cerrada → plantilla caso_ws_ox de respaldo
reset(); DB_CONV.flowNode = 'evento'; DB_CONV.metadata = { evento: { activo: true } }; WINDOW_OPEN = false;
CHAT_REPLY = 'ok [ESCALAR|Código no funciona|Mesa de ayuda OXED|Luis Pérez Gómez|luis@ejemplo.mx|probó todos los pasos]';
await handleMessage(msg('ya probé todo y no funciona'), 'pnid');
assert.ok(TEMPLATES_SENT.some((t) => t.name === 'caso_ws_ox' && t.to.endsWith('5500000001') && t.params[5].startsWith('[EVENTO EDOMEX') && t.params[5].includes('Quién decide')), 'plantilla de respaldo a Karen');
ok('ventana cerrada → aviso con caso_ws_ox');

// 7. GUARD: en modo evento nunca hay handoff comercial ni ruteo por zona
reset(); DB_CONV.flowNode = 'evento'; DB_CONV.metadata = { evento: { activo: true } };
DB_LEAD.state = 'México'; DB_LEAD.municipality = 'Toluca';
const r = await executeHandoffToAdvisor({ ...DB_LEAD }, { ...DB_CONV }, { id: 'c1' }, 'prueba');
assert.strictEqual(r.handedOff, false); assert.strictEqual(r.blockedByEvent, true);
assert.strictEqual(TEMPLATES_SENT.length, 0); assert.ok(!DB_LEAD.assignedAdvisor && !DB_LEAD.zoneKey);
CHAT_REPLY = 'Hola, teacher. [DERIVAR_ASESOR] ¿Algo más?';
await handleMessage(msg('Sí, quiero hablar con un asesor'), 'pnid');
assert.strictEqual(TEMPLATES_SENT.length, 0); assert.ok(!DB_LEAD.assignedAdvisor);
ok('guard: docente del Edomex no genera handoff comercial (función y turno)');

// 8. "Menú" y "regresar" salen del modo evento
reset(); DB_CONV.flowNode = 'evento'; DB_CONV.metadata = { evento: { activo: true } };
await handleMessage(msg('Menú'), 'pnid');
assert.strictEqual(DB_CONV.flowNode, 'menu_principal'); assert.strictEqual(DB_CONV.metadata.evento.activo, false);
reset(); DB_CONV.flowNode = 'evento'; DB_CONV.metadata = { evento: { activo: true } };
await handleMessage(msg('volver al inicio'), 'pnid');
assert.strictEqual(DB_CONV.flowNode, 'menu_principal');
ok('"Menú" / "volver al inicio" sacan del modo evento');

// 9. A media navegación comercial ni palabra débil ni fuerte entran al evento
reset(); DB_CONV.flowNode = 'menu_principal'; CHAT_REPLY = 'respuesta comercial';
await handleMessage(msg('me interesa la certificación para mi colegio'), 'pnid');
assert.strictEqual(DB_CONV.flowNode, 'menu_principal');
DB_CONV.flowNode = 'llm_freeform';
await handleMessage(msg('no puedo entrar a la plataforma assessmentq'), 'pnid');
assert.notStrictEqual(DB_CONV.flowNode, 'evento');
ok('a media navegación comercial no se entra al evento sin la opción 3');

// 10. Guardarraíl: sin teléfonos ni nombres del equipo ni links ajenos
const s = sanitizeEventReply('Escríbele a Karen Méndez al 55 0000 0001 o entra a https://otro.com/x', eventConfig().contacts);
assert.ok(!/Karen|0000 0001|otro\.com/.test(s)); assert.ok(s.includes('assessmentq.com/code'));
ok('guardarraíl: quita nombres/teléfonos del equipo y links no oficiales');

// 12-17. Consulta de código determinística (solo nombre completo, sin correo)
const { nameKey } = await import('../src/units/oxford-education/evento/codes.js');
const P = (first, last, exam, code, extra = {}) => ({ id: 'p' + (PARTS.length + 1), fullName: `${first} ${last}`, nameNorm: nameKey(`${first} ${last}`), exam, group: '1', code, ambiguous: false, boundPhone: null, ...extra });
const enEvento = () => { reset(); REQS.length = 0; PERSISTED.length = 0; DB_CONV.flowNode = 'evento'; DB_CONV.metadata = { evento: { activo: true } }; };
// sin lista → pendiente de verificar
enEvento(); PARTS.length = 0;
await handleMessage(msg('No me llegó mi código'), 'pnid');
assert.ok(SENT.at(-1).text.includes('después tus dos apellidos') && !SENT.at(-1).text.includes('correo con el que'), SENT.at(-1).text);
await handleMessage(msg('Ana María López Pérez'), 'pnid');
assert.strictEqual(REQS.at(-1).outcome, 'pendiente_lista'); assert.ok(SENT.at(-1).text.includes('en cuanto lo confirme'));
ok('sin lista cargada → guarda el nombre como pendiente de verificar (sin pedir correo)');
PARTS.push(P('ANA MARÍA', 'LÓPEZ PEÑA', 'DIAGNOSTIC', 'QWE-456-RTY'));
PARTS.push(P('LUIS', 'GÓMEZ RUIZ', 'DIAGNOSTIC', 'LUI-111-AAA'));
PARTS.push(P('LUIS', 'GÓMEZ RUIZ', 'CERTIFICATION', 'LUI-222-BBB', { schedule: '08:05' }));
// nombre completo (acentos, ñ, mayúsculas, puntos, espacios dobles, apellidos primero) → código
enEvento();
await handleMessage(msg('Necesito mi código del diagnóstico, soy lopez  pena, ana. maria'), 'pnid');
assert.ok(SENT.at(-1).text.includes('QWE-456-RTY') && SENT.at(-1).text.includes('assessmentq.com/code') && SENT.at(-1).text.includes('Diagnóstico'), SENT.at(-1).text);
assert.ok(!PERSISTED.some((t) => t.includes('QWE-456-RTY')), 'el código no se guarda en la DB: ' + JSON.stringify(PERSISTED));
assert.ok(!JSON.stringify(REQS).includes('QWE-456-RTY'), 'ni en la bitácora');
assert.strictEqual(REQS.at(-1).outcome, 'entregado'); const MY_PHONE = REQS.at(-1).phone; assert.strictEqual(PARTS[0].boundPhone, MY_PHONE);
ok('nombre completo en cualquier orden, sin acentos/ñ/puntos → código y queda ligado al número');
// mismo número lo vuelve a pedir → sí
enEvento();
await handleMessage(msg('No me llegó mi código del diagnóstico'), 'pnid');
await handleMessage(msg('Mi nombre es Ana María López Peña'), 'pnid');
assert.ok(SENT.at(-1).text.includes('QWE-456-RTY'), SENT.at(-1).text);
ok('"Mi nombre es …" mientras lo esperamos → mismo número lo vuelve a recibir');
// otro número → no se entrega; pide datos y escala
PARTS[0].boundPhone = '+5215599990000';
enEvento();
await handleMessage(msg('necesito mi código del diagnóstico: Ana María López Peña'), 'pnid');
assert.ok(!SENT.some((m) => m.text.includes('QWE-456-RTY')) && SENT.at(-1).text.includes('Por seguridad'), SENT.at(-1).text);
assert.strictEqual(REQS.at(-1).outcome, 'otro_numero'); assert.strictEqual(DB_CONV.metadata.evento.paso, 'datos_caso');
await handleMessage(msg('ana@ejemplo.mx, CCT 15EPR0001X, Toluca'), 'pnid');
assert.strictEqual(CASES.at(-1).stage, 'Corrección / código ya entregado a otro número'); assert.strictEqual(CASES.at(-1).email, 'ana@ejemplo.mx');
assert.ok(CASES.at(-1).description.includes('15EPR0001X') && !CASES.at(-1).description.includes('QWE-456-RTY'));
assert.ok(SENT.at(-1).text.includes('20 minutos'));
ok('código ya ligado a OTRO número → no se entrega, pide correo/CCT/municipio y escala');
PARTS[0].boundPhone = null;
// parcial (falta un apellido) → NO da código ni revela; misma respuesta que "no existe"
enEvento();
await handleMessage(msg('Dame mi código: Ana María López'), 'pnid');
const txtParcial = SENT.at(-1).text;
assert.ok(!txtParcial.includes('QWE-456-RTY') && txtParcial.includes('después tus dos apellidos'));
assert.strictEqual(REQS.at(-1).detail, 'parcial');
enEvento();
await handleMessage(msg('Dame mi código: Pedro Sánchez Mora'), 'pnid');
assert.strictEqual(SENT.at(-1).text, txtParcial, 'parcial y sin coincidencia contestan igual');
ok('coincidencia parcial → no da código ni revela que existe (misma respuesta que sin coincidencia)');
// 2 intentos sin coincidencia → pide CCT/municipio y escala No aparezco en lista
await handleMessage(msg('Pedro Sánchez Mora Robles'), 'pnid');
assert.ok(SENT.at(-1).text.includes('CCT') && SENT.at(-1).text.includes('municipio'));
await handleMessage(msg('pedro@x.mx Primaria Benito Juárez, Ecatepec'), 'pnid');
assert.strictEqual(CASES.at(-1).stage, 'No aparezco en lista');
assert.ok(CASES.at(-1).description.includes('PEDRO SANCHEZ MORA / PEDRO SANCHEZ MORA ROBLES') && CASES.at(-1).description.includes('Ecatepec'), CASES.at(-1).description);
ok('2 intentos sin coincidencia → pide correo, CCT y municipio y escala No aparezco en lista');
// varios exámenes → pregunta cuál
enEvento(); REQS.length = 0;
await handleMessage(msg('no me llegó mi código'), 'pnid');
await handleMessage(msg('Luis Gómez Ruiz'), 'pnid');
assert.ok(SENT.at(-1).text.includes('1.- Diagnóstico') && SENT.at(-1).text.includes('2.- Certificación') && !/LUI-/.test(SENT.at(-1).text), SENT.at(-1).text);
await handleMessage(msg('certificación'), 'pnid');
assert.ok(SENT.at(-1).text.includes('LUI-222-BBB') && !SENT.at(-1).text.includes('LUI-111-AAA'));
assert.ok(SENT.at(-1).text.includes('🕐 Hora: 08:05 h') && SENT.at(-1).text.includes('Mozilla Firefox') && SENT.at(-1).text.includes('oxedlit.zoom.us/j/81817359957'), SENT.at(-1).text);
ok('varios exámenes → pregunta cuál y da solo ese, con su horario si la lista lo trae');
// homónimos en el mismo examen → no se entrega, escala
PARTS.push(P('MARTA', 'RUIZ SOL', 'DIAGNOSTIC', 'HOM-111-AAA', { ambiguous: true }), P('MARTA', 'RUIZ SOL', 'DIAGNOSTIC', 'HOM-222-BBB', { ambiguous: true }));
enEvento();
await handleMessage(msg('necesito mi código Marta Ruiz Sol'), 'pnid');
assert.ok(!/HOM-/.test(SENT.at(-1).text) && DB_CONV.metadata.evento.paso === 'datos_caso');
await handleMessage(msg('marta@x.mx 15EPR1, Toluca'), 'pnid');
assert.strictEqual(CASES.at(-1).stage, 'Corrección / homónimo en la lista');
ok('homónimos en el mismo examen → no se entrega y escala');
// 3 fallidos en 1 hora → ya no consulta
enEvento(); REQS.length = 0;
for (let i = 0; i < 3; i++) REQS.push({ phone: MY_PHONE, outcome: 'fallido', createdAt: new Date() });
await handleMessage(msg('necesito mi código Ana María López Peña'), 'pnid');
assert.ok(!SENT.at(-1).text.includes('QWE-456-RTY'), 'con el límite alcanzado ya no consulta'); assert.strictEqual(REQS.at(-1).outcome, 'limite');
ok('3 intentos fallidos en 1 hora → deja de consultar y pide datos para escalar');
// el LLM detecta que pide su código → flujo determinístico
enEvento(); CHAT_REPLY = '[PEDIR_CODIGO]';
await handleMessage(msg('oiga y lo de mi acceso?'), 'pnid');
assert.ok(SENT.at(-1).text.includes('nombre completo') && DB_CONV.metadata.evento.paso === 'codigo');
ok('[PEDIR_CODIGO] del LLM → pide nombre completo (sin LLM para el código)');

// 18. Una pregunta mientras espera nombre y correo NO se toma como nombre
enEvento(); DB_CONV.metadata = { evento: { activo: true, paso: 'codigo' } }; CHAT_REPLY = 'Hola, teacher. Evalúa Reading, Writing, Listening, Speaking y Use of English. ¿Te ayudo con algo más?';
await handleMessage(msg('Que va evaluar el examen?'), 'pnid');
assert.ok(SENT.at(-1).text.includes('Reading'), 'contesta la pregunta: ' + SENT.at(-1).text);
assert.ok(!DB_CONV.metadata.evento.nombre && !DB_CONV.metadata.evento.paso, 'no guarda la pregunta como nombre');
ok('pregunta mientras espera datos → la contesta el LLM, no se guarda como nombre');

// 19. [PEDIR_CODIGO] para una pregunta que no es de código → se reintenta y contesta
enEvento(); CHAT_REPLY = '[PEDIR_CODIGO]'; ON_CHAT = () => { CHAT_REPLY = LLM.filter((c) => c.kind === 'chat').length >= 2 ? 'Hola, teacher. Evalúa Reading, Writing, Listening, Speaking y Use of English.' : '[PEDIR_CODIGO]'; };
await handleMessage(msg('Que va evaluar el examen?'), 'pnid');
assert.ok(SENT.at(-1).text.includes('Reading') && !SENT.some((m) => m.text.includes('Welcome to Oxford TCC')), 'contesta la pregunta');
assert.strictEqual(LLM.filter((c) => c.kind === 'chat').length, 2);
ON_CHAT = null;
ok('[PEDIR_CODIGO] fuera de lugar → se reintenta y contesta la pregunta');

// 20. Nombre con 4 nombres + 2 apellidos (6 palabras) mientras lo esperamos sí cuenta
enEvento(); PARTS.push(P('MARÍA DE LOS ÁNGELES', 'ÁLVAREZ IBÁÑEZ', 'DIAGNOSTIC', 'MDA-123-XYZ')); DB_CONV.metadata = { evento: { activo: true, paso: 'codigo', examPedido: 'DIAGNOSTIC' } };
await handleMessage(msg('María de los Ángeles Álvarez Ibáñez'), 'pnid');
assert.ok(SENT.at(-1).text.includes('MDA-123-XYZ'), SENT.at(-1).text);
ok('nombre largo (6 palabras, con "de los") → código');

// 21. Guardarraíl: el nombre de pila del docente NO se toca (solo nombres completos del equipo) y ** → *
assert.strictEqual(sanitizeEventReply('¡Gracias, Karen! Revisa **Welcome to Oxford TCC**', eventConfig().contacts), '¡Gracias, Karen! Revisa *Welcome to Oxford TCC*');
assert.ok(!/Karen Méndez/.test(sanitizeEventReply('Te atiende Karen Méndez', eventConfig().contacts)));
ok('guardarraíl: respeta el nombre del docente, quita nombres completos del equipo y corrige **negritas**');

// 22. El LLM pidió el nombre completo por su cuenta → el siguiente mensaje con el nombre se busca sin LLM
enEvento(); PARTS.length = 0; CHAT_REPLY = 'Si no lo encuentras, compárteme tu nombre completo y con eso te ayudo.';
await handleMessage(msg('No'), 'pnid');
LLM.length = 0; CHAT_REPLY = '¡Gracias! Déjame buscarte el código con esos datos.';
await handleMessage(msg('Karen Stephany Miranda Ponce'), 'pnid');
assert.strictEqual(LLM.filter((c) => c.kind === 'chat').length, 0, 'no pasa por el LLM');
assert.strictEqual(REQS.at(-1).outcome, 'pendiente_lista'); assert.strictEqual(REQS.at(-1).fullName, 'KAREN STEPHANY MIRANDA PONCE');
ok('nombre completo tras una petición del LLM → consulta determinística (sin "déjame buscarte")');

// 23. SEB: "código de salida" no dispara la consulta de código; el link de instalación de SEB no se reemplaza
enEvento(); CHAT_REPLY = 'Hola, teacher. El código de salida es el que viene en las indicaciones. Instálalo desde https://drive.google.com/drive/folders/1XFklDEbg2wvtBm-5j4pDEjzbifL_K0lZ y no desde https://mega.nz/folder/zDYQxayZ#ojCHvgTAlqEuEJzAlXn5bA';
await handleMessage(msg('¿Cuál es el código de salida de la pantalla roja de SEB?'), 'pnid');
assert.ok(!SENT.at(-1).text.includes('nombre completo'), 'no pide nombre y correo');
assert.ok(SENT.at(-1).text.includes('drive.google.com/drive/folders/1XFklDEbg2wvtBm-5j4pDEjzbifL_K0lZ'), 'conserva el link de SEB');
assert.ok(lastChat().systemPrompt.includes('Safe Exam Browser') && lastChat().systemPrompt.includes('horario asignado para tu cita'), 'base con SEB y Speaking nuevo');
assert.ok(!lastChat().systemPrompt.includes('No se usa navegador'), 'sin la línea vieja de que no se usa SEB');
ok('SEB: código de salida no es consulta de código, link de instalación permitido, base actualizada');

// 24. Recursos de SEB (aplica a Diagnóstico y Certificación)
const SEB3 = ['https://drive.google.com/file/d/18-LKEMMcmA9r5gZ2bbokpLZlMtTtKXEP/view', 'https://youtu.be/f3gS_sAXkj4', 'https://drive.google.com/file/d/1AxB511bK-a0XOVGDgdoKRSv_H0bLaQFg/view'];
reset(); DB_CONV.flowNode = 'evento'; DB_CONV.metadata = { evento: { activo: true } };
CHAT_REPLY = `Hola, teacher. Manual: ${SEB3[0]} · Video de instalación: ${SEB3[1]} · ¿Cómo funciona SEB?: ${SEB3[2]} · otro: https://drive.google.com/file/d/INVENTADO/view`;
await handleMessage(msg('¿Dónde está el manual para instalar el navegador seguro?'), 'pnid');
assert.strictEqual(DB_CONV.flowNode, 'evento');
for (const u of SEB3) assert.ok(SENT.at(-1).text.includes(u), 'conserva ' + u);
assert.ok(!SENT.at(-1).text.includes('INVENTADO'), 'reemplaza links de Drive no permitidos');
const sp = lastChat().systemPrompt;
for (const u of SEB3) assert.ok(sp.includes(u), 'prompt con ' + u);
const spSinRegla = sp.replace('Nunca digas que no se usa SEB ni que basta con Google Chrome.', '');
assert.ok(/DOS exámenes/.test(sp) && !/no se usa (navegador seguro|safe exam|seb)/i.test(spSinRegla) && !/basta con (google )?chrome/i.test(spSinRegla), 'nunca "no se usa SEB"');
assert.ok(!/Chromebook +No\./.test(sp) && !/Tableta +Sí/.test(sp), 'sin afirmar compatibilidad de tableta/Chromebook');
ok('SEB en modo evento: se conservan los 3 links, prompt sin "no se usa SEB"');
const { codeMessage } = await import('../src/units/oxford-education/evento/codes.js');
const cm = codeMessage({ code: 'ZZZ-999-ZZZ', exam: 'DIAGNOSTIC' });
assert.ok(cm.indexOf('Safe Exam Browser') < cm.indexOf('assessmentq.com/code') && cm.includes(SEB3[0]) && cm.includes(SEB3[1]), cm);
ok('mensaje del código: paso de instalar SEB con manual y video antes de entrar');

// 25. Casos de la prueba de Steph (1-dic): "contraseña" y nombre después de "No está, mi nombre es …"
enEvento(); PARTS.length = 0; PARTS.push(P('ROSA ELIA', 'PRUEBA CERON', 'DIAGNOSTIC', 'RRR-111-EEE'));
CHAT_REPLY = '[PEDIR_CODIGO]';
await handleMessage(msg('Necesito mi contraseña'), 'pnid');
assert.ok(SENT.at(-1).text.includes('después tus dos apellidos'), 'contraseña = código → pide el nombre: ' + SENT.at(-1).text);
enEvento(); CHAT_REPLY = '[PEDIR_CODIGO]';
await handleMessage(msg('Mi contraseña o código de acceso'), 'pnid');
assert.ok(SENT.at(-1).text.includes('después tus dos apellidos') && !REQS.length, 'no toma "contraseña o de" como nombre');
enEvento(); HIST.push({ role: 'assistant', content: 'Si no aparece, dime tu nombre completo (todos tus nombres y tus dos apellidos).' });
LLM.length = 0;
await handleMessage(msg('No está mi nombre es Rosa Elia Prueba Ceron'), 'pnid');
assert.ok(SENT.at(-1).text.includes('RRR-111-EEE'), 'busca el nombre: ' + SENT.at(-1).text);
assert.strictEqual(LLM.filter((c) => c.kind === 'chat').length, 0);
HIST.length = 0;
// el LLM insiste con [PEDIR_CODIGO] para algo que no menciona código → nunca la respuesta genérica vacía
enEvento(); CHAT_REPLY = '[PEDIR_CODIGO]';
await handleMessage(msg('ayúdeme por favor'), 'pnid');
assert.ok(!SENT.at(-1).text.startsWith('Hola, teacher. ¿Me cuentas tu duda'), SENT.at(-1).text);
ok('"contraseña" pide el código, "No está, mi nombre es …" se busca, y nunca queda la respuesta genérica vacía');

// 26. Mismo docente con un caso abierto → NO se duplica: se agrega como seguimiento (casos 7 y 8)
enEvento(); const antes = CASES.length;
CHAT_REPLY = 'Gracias, teacher. [ESCALAR|No aparezco en lista|Coordinación SECTI|Docente Ficticia Tres|df3@ejemplo.mx|Examen: Diagnóstico; CCT: 15EPR0003X; Municipio: Toluca]';
await handleMessage(msg('no aparezco en la lista'), 'pnid');
assert.strictEqual(CASES.length, antes + 1, 'primer caso sí se crea');
const abierto = CASES.at(-1); abierto.status = 'atendiendo'; abierto.confirmedBy = 'Karen Méndez'; abierto.assignedKey = 'ev1'; WINDOW_OPEN = true; SENT.length = 0;
CHAT_REPLY = 'Ya quedó. [ESCALAR|No aparezco en lista o no me llegó ningún correo|Coordinación SECTI|Docente Ficticia Tres|df3@ejemplo.mx|Mandó otra vez sus datos y una captura]';
await handleMessage(msg('ya le mandé mis datos otra vez'), 'pnid');
assert.strictEqual(CASES.length, antes + 1, 'no se abre un segundo caso');
assert.ok(abierto.description.includes('Seguimiento') && abierto.description.includes('Mandó otra vez sus datos'), abierto.description);
assert.ok(SENT.some((m) => m.text.includes('Agregué esta información a tu caso')), 'el docente sabe que se agregó a su caso');
assert.ok(SENT.some((m) => m.text.startsWith(`Caso #${abierto.caseNumber}`) && m.text.includes('agregó información')), 'avisa a quien lo atiende');
abierto.status = 'resuelto'; WINDOW_OPEN = false;
CHAT_REPLY = 'Gracias. [ESCALAR|Problema técnico|Mesa de ayuda OXED|Docente Ficticia Tres|df3@ejemplo.mx|SEB no abre]';
await handleMessage(msg('ahora SEB no abre'), 'pnid');
assert.strictEqual(CASES.length, antes + 2, 'con el caso anterior resuelto, un problema nuevo sí abre caso');
ok('caso abierto del mismo docente → seguimiento (no se duplica) y aviso a quien lo atiende; resuelto → caso nuevo');

// 27. Capturas en modo evento se guardan (antes se perdían)
enEvento(); ATTS.length = 0; CHAT_REPLY = 'Gracias por la captura, teacher.';
await handleMessage({ from: '5215500000000', id: 'wamid.img', type: 'image', image: { id: 'media123' } }, 'pnid');
assert.strictEqual(ATTS.length, 1); assert.strictEqual(ATTS[0].waMediaId, 'media123');
ok('captura del docente en modo evento → se guarda para su caso');

// 28. Captura de un error o mucho tiempo atorado → da los pasos Y escala a la vez
const { autoEscalateReason } = await import('../src/units/oxford-education/evento/flow.js');
assert.ok(autoEscalateReason('Buenas tardes tengo esta incidencia con el exámen, lleva más  de 15  min cargado la página y no puedo acceder', { type: 'image' }));
assert.ok(autoEscalateReason('[Imagen]', { type: 'image' }), 'captura sola');
assert.ok(autoEscalateReason('llevo 20 minutos y la página no carga', { type: 'text' }));
assert.ok(autoEscalateReason('ya llevo una hora y se queda cargando', { type: 'text' }));
assert.strictEqual(autoEscalateReason('no carga la página', { type: 'text' }), null, 'sin tiempo ni captura: primero los pasos');
assert.strictEqual(autoEscalateReason('el examen dura 120 minutos?', { type: 'text' }), null, 'pregunta con minutos, sin problema');
assert.strictEqual(autoEscalateReason('aquí está mi constancia', { type: 'image' }), null, 'captura sin problema');
enEvento(); CHAT_REPLY = 'Hola, teacher. 1. Refresca con F5. 2. Cierra Chrome y vuelve a entrar. 3. Prueba otra red.';
const nCasos = CASES.length;
await handleMessage({ from: '5215500000000', id: 'wamid.img2', type: 'image', image: { id: 'media999', caption: 'no puedo acceder, lleva 15 min cargando' } }, 'pnid');
assert.strictEqual(CASES.length, nCasos + 1); assert.strictEqual(CASES.at(-1).stage, 'Problema técnico (escalado automático)');
assert.ok(SENT.at(-1).text.includes('Refresca con F5') && SENT.at(-1).text.includes('ya pasé tu caso al equipo de soporte'), SENT.at(-1).text);
enEvento(); CHAT_REPLY = 'Hola, teacher. Prueba refrescar.';
await handleMessage(msg('no carga la página'), 'pnid');
assert.strictEqual(CASES.length, 0, 'sin captura ni tiempo: no escala todavía');
ok('captura de un error o 10+ min atorado → pasos + escala a la vez; sin eso, primero los pasos');

// Diagnóstico cerrado: la lista ya solo tiene Certificación → lo aclara y pide el nombre
enEvento(); PARTS.length = 0; PARTS.push(P('Docente', 'Ficticia Cert', 'CERTIFICATION', 'QWE-456-RTY'));
await handleMessage(msg('No me llegó mi código del diagnóstico'), 'pnid');
assert.ok(SENT.at(-1).text.includes('Diagnóstico ya cerró') && SENT.at(-1).text.includes('después tus dos apellidos'), SENT.at(-1).text);
enEvento(); PARTS.push(P('Docente', 'Ficticia Diag', 'DIAGNOSTIC', 'ZXC-789-VBN'));
await handleMessage(msg('No me llegó mi código del diagnóstico'), 'pnid');
assert.ok(!SENT.at(-1).text.includes('ya cerró'), 'con filas de Diagnóstico cargadas no dice que cerró');
enEvento(); PARTS.length = 0; PARTS.push(P('Docente', 'Ficticia Cert', 'CERTIFICATION', 'QWE-456-RTY'));
await handleMessage(msg('No me llegó mi código'), 'pnid');
assert.ok(!SENT.at(-1).text.includes('ya cerró'), 'sin mencionar el Diagnóstico no lo menciona');
ok('Diagnóstico ya sin códigos cargados: si lo piden, aclara que cerró y pide el nombre para Certificación');

// Pide Certificación y solo está en la lista del Diagnóstico → NO recibe el código del Diagnóstico; escala
enEvento(); PARTS.length = 0; REQS.length = 0;
PARTS.push(P('SOLO', 'DIAG FICTICIA', 'DIAGNOSTIC', 'DIA-111-AAA')); PARTS.push(P('OTRA', 'CERT FICTICIA', 'CERTIFICATION', 'CER-222-BBB', { schedule: '09:10' })); // ids distintos
await handleMessage(msg('No me llegó mi código de la certificación'), 'pnid');
await handleMessage(msg('Solo Diag Ficticia'), 'pnid');
assert.ok(!SENT.some((m) => m.text.includes('DIA-111-AAA')) && SENT.at(-1).text.includes('lista del examen de Certificación'), SENT.at(-1).text);
assert.strictEqual(REQS.at(-1).outcome, 'no_en_examen'); assert.strictEqual(DB_CONV.metadata.evento.paso, 'datos_caso');
await handleMessage(msg('solo@ejemplo.mx, CCT 15ETV0001X, Toluca'), 'pnid');
assert.ok(CASES.at(-1).stage.includes('No aparezco en lista (Certificación)') && CASES.at(-1).description.includes('sí aparece en: Diagnóstico'), CASES.at(-1).stage);
ok('pide Certificación y solo está en Diagnóstico → no le da el del Diagnóstico y escala "No aparezco en lista (Certificación)"');
// Solo en Diagnóstico y no dice cuál → pregunta; "1" → Diagnóstico, "2" → escala
enEvento();
await handleMessage(msg('no me llegó mi código'), 'pnid');
await handleMessage(msg('Solo Diag Ficticia'), 'pnid');
assert.ok(SENT.at(-1).text.includes('1.- Diagnóstico') && SENT.at(-1).text.includes('2.- Certificación') && !/DIA-111/.test(SENT.at(-1).text), SENT.at(-1).text);
await handleMessage(msg('2'), 'pnid');
assert.ok(!SENT.some((m) => m.text.includes('DIA-111-AAA')) && SENT.at(-1).text.includes('lista del examen de Certificación'), SENT.at(-1).text);
enEvento();
await handleMessage(msg('no me llegó mi código'), 'pnid');
await handleMessage(msg('Solo Diag Ficticia'), 'pnid');
await handleMessage(msg('1'), 'pnid');
assert.ok(SENT.at(-1).text.includes('DIA-111-AAA'), SENT.at(-1).text);
ok('solo en Diagnóstico sin decir cuál → pregunta: Diagnóstico entrega, Certificación escala');
// Pide Certificación y sí está → directo con su horario (aunque escriba "de la certificación")
enEvento();
await handleMessage(msg('Necesito mi código de la certificación, soy Otra Cert Ficticia'), 'pnid');
assert.ok(SENT.at(-1).text.includes('CER-222-BBB') && SENT.at(-1).text.includes('La hora de las 09:10 h corresponde exclusivamente'), SENT.at(-1).text);
ok('pide Certificación y solo está en esa lista → código con día y hora');

// 11. Al APAGAR el flag: la conversación en modo evento sale limpia al flujo normal en su siguiente mensaje
const { env: ENV } = await import('../src/config/env.js');
ENV.OXED_EVENT_ENABLED = false;
reset(); DB_CONV.flowNode = 'evento'; DB_CONV.metadata = { evento: { activo: true } };
await handleMessage(msg('Hola, sigo con mi duda'), 'pnid');
assert.strictEqual(DB_CONV.flowNode, 'filtro_previo', 'entra al flujo normal como conversación nueva');
assert.ok(SENT[0].text.includes('Gracias por escribir a Oxford Education'), 'bienvenida normal');
assert.ok(!SENT[1].text.includes('3.- Soy docente'), 'sin opción 3 con el flag apagado');
assert.ok(SENT[0].text.includes('9:00 a 18:00') && SENT[0].text.includes('horario'), 'bienvenida original con el flag apagado');
assert.strictEqual(DB_CONV.metadata.evento.activo, false);
const r2 = await executeHandoffToAdvisor({ ...DB_LEAD, state: 'Jalisco', municipality: 'Guadalajara' }, { ...DB_CONV, metadata: { evento: { activo: true } } }, { id: 'c1' }, 'prueba');
assert.notStrictEqual(r2.blockedByEvent, true, 'con el flag apagado el guard no aplica');
ok('flag apagado: la conversación del evento sale limpia (bienvenida + filtro sin opción 3) y el guard no aplica');

console.log(`\nTODAS las verificaciones del evento pasaron ✅ (${pass})`);
process.exit(0);
