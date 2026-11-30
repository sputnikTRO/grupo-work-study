// Arnés de equivalencia (lo usa scripts/test-evento-equivalencia.sh). Corre handleMessage real con
// infraestructura simulada y escribe la traza (textos, nodos, derivaciones, prompt del LLM) en EQ_OUT.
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
  namedExports: { extractMessageContent: (m) => ({ text: m.text?.body ?? '', type: 'text', mediaUrl: null }) },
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
      OXED_FOREIGN_LEAD_FALLBACK: 'meeting_link',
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
  namedExports: { createInbound: async () => ({}), createOutbound: async () => ({}) },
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
    getHistory: async () => [],
    formatForClaude: (h) => h,
    addMessage: async () => {},
  },
});
mock.module('../src/units/oxford-education/whatsapp.js', {
  namedExports: {
    sendTextMessage: async (to, text) => { SENT.push({ to, text }); },
    sendTemplateMessage: async (to, name, lang, params) => { TEMPLATES_SENT.push({ to, name, lang, params }); },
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


const { handleMessage } = await import('../src/units/oxford-education/handler.js');
const msg = (text) => ({ from: '5215500000000', id: 'wamid.fixed', type: 'text', text: { body: text } });
const clone = (o) => JSON.parse(JSON.stringify(o ?? null));
function delta(a, b) { const d = {}; for (const k of new Set([...Object.keys(a || {}), ...Object.keys(b || {})])) if (JSON.stringify(a?.[k]) !== JSON.stringify(b?.[k])) d[k] = b?.[k]; return d; }

const DATOS = {
  JAL: { full_name: 'Ana López', role: 'Coordinadora académica', institution_name: 'Colegio Test', lead_type: 'institucion', state: 'Jalisco', municipality: 'Guadalajara' },
  CDMX: { full_name: 'Luis Pérez', role: 'Director', institution_name: 'Colegio Centro', lead_type: 'institucion', state: 'Ciudad de México', municipality: 'Coyoacán' },
  NL: { full_name: 'Marta Ruiz', role: 'Directora', institution_name: 'Colegio Norte', lead_type: 'institucion', state: 'Nuevo León', municipality: 'Monterrey' },
  YUC: { full_name: 'Jorge Can', role: 'Coordinador', institution_name: 'Colegio Sur', lead_type: 'institucion', state: 'Yucatán', municipality: 'Mérida' },
  SIN_ESTADO: { full_name: 'Pedro Gil', role: 'Padre de familia', institution_name: 'Colegio X', lead_type: 'padre' },
  COL: { full_name: 'Sofía Díaz', role: 'Rectora', institution_name: 'Colegio Bogotá', lead_type: 'institucion', state: 'Cundinamarca', municipality: 'Bogotá' },
};
const T = (text, extra = {}) => ({ text, ...extra });
const graph = Object.fromEntries(FLOW_ROWS.map((r) => [r.ID, r]));
const dests = (id) => [1, 2, 3, 4, 5].map((i) => graph[id]?.[`Destino opción ${i}`]).filter(Boolean);
const toMenu = (d = DATOS.JAL) => [T('Hola'), T('2'), T('Soy de un colegio, les comparto mis datos', { extract: d })];

const SCEN = {};
// Todas las hojas de producto: cat → hoja → "sí" (derivación)
dests('menu_principal').forEach((cat, ci) => dests(cat).forEach((leaf, li) => {
  SCEN[`hoja_${leaf}_si`] = [...toMenu(), T(String(ci + 1)), T(String(li + 1)), T('Sí, me interesa')];
}));
// Zonas con la hoja Oxford TCC (n_1_2, donde W&S intercepta cuando está prendido)
for (const z of ['CDMX', 'NL', 'YUC', 'SIN_ESTADO', 'COL']) SCEN[`zona_${z}_n_1_2_si`] = [...toMenu(DATOS[z]), T('1'), T('2'), T('Sí, por favor')];
SCEN.cta_no = [...toMenu(), T('1'), T('2'), T('No, gracias')];
SCEN.cta_ambiguo = [...toMenu(), T('1'), T('2'), T('¿y cuánto cuesta?')];
SCEN.fuera_de_horario = [...toMenu(), T('1'), T('1'), T('Sí', { office: false })];
SCEN.ya_inscrito_numero = [T('Hola'), T('1'), T('Soy Ana López del Colegio Test', { extract: { full_name: 'Ana López', institution_name: 'Colegio Test' } }), T('¿Cuándo me contactan?')];
SCEN.ya_inscrito_etiqueta = [T('Hola'), T('Ya estoy inscrito'), T('Ana, Colegio Test', { extract: { full_name: 'Ana', institution_name: 'Colegio Test' } })];
SCEN.ya_inscrito_etiqueta_ws = [T('Hola'), T('Ya formo parte de un programa')];
SCEN.ya_inscrito_pregunta_ws = [T('Hola'), T('1'), T('Tengo una duda de mi certificación OTCC de Work and Study en España', { extract: {} })];
SCEN.quiero_info_etiqueta = [T('Hola'), T('Quiero información')];
SCEN.numero_invalido = [...toMenu(), T('9'), T('1'), T('7')];
SCEN.texto_libre_en_menu = [...toMenu(), T('me interesa el Oxford TCC para mis alumnos'), T('1')];
SCEN.texto_libre_otcc_ws_en_menu = [...toMenu(), T('Estoy en Work and Study en España y no me llega mi OTCC')];
SCEN.menu_desde_categoria = [...toMenu(), T('1'), T('Menú'), T('5'), T('1'), T('MENU')];
SCEN.menu_desde_libre = [...toMenu(), T('1'), T('1'), T('Sí'), T('Gracias'), T('Menú'), T('regresar al menú')];
SCEN.libre_pregunta_ws = [...toMenu(), T('1'), T('1'), T('Sí'), T('Otra cosa: mi hija está en W&S España, ¿cómo saca su OTCC?')];
SCEN.primer_msg_otcc = [T('Hola, quiero información del Oxford TCC'), T('Hola?')];
SCEN.primer_msg_ws = [T('Hola, soy participante de Work and Study y tengo un problema con mi OTCC'), T('1')];
SCEN.solicitud_datos_incompleta = [T('Hola'), T('2'), T('Soy Ana', { extract: { full_name: 'Ana' } }), T('Colegio Test en Jalisco', { extract: { institution_name: 'Colegio Test', state: 'Jalisco' } })];
SCEN.travel_handoff = [...toMenu(), T('4'), T('1'), T('Sí, me interesa'), T('¿Cuándo es el viaje?')];

const OUT = {};
for (const [name, turns] of Object.entries(SCEN)) {
  resetState();
  if (name === 'sheet_no_disponible') flowRowsOverride = null; else flowRowsOverride = FLOW_ROWS;
  const trace = [];
  for (const t of turns) {
    SENT.length = 0; TEMPLATES_SENT.length = 0; TRAVEL_TEMPLATES.length = 0; LLM.length = 0;
    EXTRACT_RESULT = t.extract || {};
    officeHoursOverride = t.office ?? true;
    const before = { lead: clone(DB_LEAD), conv: clone(DB_CONV), tl: clone(DB_TRAVEL_LEAD) };
    let error = null;
    try { await handleMessage(msg(t.text), 'pnid'); } catch (e) { error = String(e?.stack || e); }
    trace.push({
      in: t.text, error,
      sent: SENT.map((m) => m.text),
      advisorTemplates: clone(TEMPLATES_SENT), travelTemplates: clone(TRAVEL_TEMPLATES),
      flowNode: DB_CONV.flowNode, convStatus: DB_CONV.status,
      convDelta: delta(before.conv, DB_CONV), leadDelta: delta(before.lead, DB_LEAD), travelLeadDelta: delta(before.tl, DB_TRAVEL_LEAD),
      llm: clone(LLM),
    });
  }
  OUT[name] = trace;
}
// Sheet no disponible: el motor cede al LLM
resetState(); flowRowsOverride = null; LLM.length = 0; SENT.length = 0;
await handleMessage(msg('Hola'), 'pnid');
OUT.sheet_no_disponible = [{ in: 'Hola', sent: SENT.map((m) => m.text), flowNode: DB_CONV.flowNode, llm: clone(LLM) }];

fs.writeFileSync(process.env.EQ_OUT, JSON.stringify(OUT, null, 1));
console.log('escenarios', Object.keys(OUT).length, 'turnos', Object.values(OUT).reduce((a, s) => a + s.length, 0));
process.exit(0);
