/**
 * Evento Edomex — carga la lista de participantes a event_participants.
 *
 *   node scripts/load-event-list.mjs <lista.xlsx|.csv>              → DRY-RUN: resumen y validación, no escribe
 *   node scripts/load-event-list.mjs <lista> --confirm               → carga (agrega a lo que ya hay)
 *   node scripts/load-event-list.mjs <lista> --confirm --replace     → borra la lista anterior y carga esta
 *   node scripts/load-event-list.mjs <lista> --confirm --allow-problems  → carga aunque haya filas con problemas
 *   node scripts/load-event-list.mjs --pending [--notify]            → consultas "pendiente_lista" que ya tienen código; --notify se lo manda
 *
 * En prod: railway run --service Postgres … (ver CLAUDE.md, "Evento Edomex").
 * NO imprime códigos ni correos completos. La lista NO va al repo ni al Sheet.
 */
import { buildParticipants, readTable } from './lib/event-list.mjs';

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith('--'));
const CONFIRM = args.includes('--confirm');
const mask = (e) => String(e).replace(/^(.).*(@.*)$/, '$1***$2');

const { default: prisma } = await import('../src/core/database/client.js');

if (args.includes('--pending')) {
  const { lookup } = await import('../src/units/oxford-education/evento/codes.js');
  const pend = await prisma.eventCodeRequest.findMany({ where: { outcome: 'pendiente_lista' }, orderBy: { createdAt: 'asc' } });
  const latest = new Map(); for (const p of pend) latest.set(p.phone, p);
  let found = 0; let sent = 0;
  for (const p of latest.values()) {
    const already = await prisma.eventCodeRequest.count({ where: { phone: p.phone, outcome: 'entregado', createdAt: { gt: p.createdAt } } });
    if (already) continue;
    const res = await lookup(p.fullName, p.email);
    const ok = res.kind === 'match' && res.rows.length === 1;
    if (ok) found++;
    console.log(`…${p.phone.slice(-4)} ${mask(p.email)} → ${res.kind}${res.kind === 'match' ? ` (${res.rows.length} examen/es)` : ''}`);
    if (ok && args.includes('--notify') && Date.now() - p.createdAt.getTime() < 23 * 3600_000) {
      const wa = await import('../src/units/oxford-education/whatsapp.js');
      const { codeMessage } = await import('../src/units/oxford-education/evento/codes.js');
      await wa.sendTextMessage(p.phone, codeMessage(res.rows[0]));
      await prisma.eventCodeRequest.create({ data: { phone: p.phone, conversationId: p.conversationId, fullName: p.fullName, email: p.email, outcome: 'entregado', participantId: res.rows[0].id, exam: res.rows[0].exam || null, detail: 'pendiente notificado' } });
      sent++;
    }
  }
  console.log(`\nPendientes: ${latest.size} · con código único: ${found} · notificados: ${sent}${args.includes('--notify') ? '' : ' (agrega --notify para mandarlos; los de varios exámenes o sin coincidencia se atienden en el chat)'}`);
  process.exit(0);
}

if (!file) { console.error('Uso: node scripts/load-event-list.mjs <lista.xlsx|.csv> [--confirm] [--replace]'); process.exit(2); }
const t0 = Date.now();
const r = buildParticipants(await readTable(file));
console.log(`Archivo: ${file}\nFilas: ${r.total} · válidas para cargar: ${r.participants.length}`);
console.log(`Columnas mapeadas: ${Object.entries(r.map).map(([f, i]) => `${f}←"${r.headers[i]}"`).join(', ')}`);
if (r.missing.length) { console.error(`❌ Faltan columnas: ${r.missing.join(', ')}. Encabezados: ${r.headers.join(' | ')}`); process.exit(1); }
const P = r.problems;
const lines = (a) => (a.length ? `${a.length} (filas ${a.slice(0, 15).join(', ')}${a.length > 15 ? '…' : ''})` : '0');
console.log(`Validación:\n  sin código: ${lines(P.sinCodigo)}\n  código que no tiene 9 caracteres: ${lines(P.codigoFormato)}\n  sin correo: ${lines(P.sinCorreo)}\n  sin nombre: ${lines(P.sinNombre)}\n  correo+examen duplicado: ${lines(P.duplicados)}`);
const exams = {}; for (const p of r.participants) exams[p.exam || '(sin examen)'] = (exams[p.exam || '(sin examen)'] || 0) + 1;
console.log(`Por examen: ${JSON.stringify(exams)}`);
const before = await prisma.eventParticipant.count();
console.log(`Ya cargados en la DB: ${before}`);
const hasProblems = P.sinCodigo.length + P.codigoFormato.length + P.duplicados.length + P.sinCorreo.length + P.sinNombre.length > 0;
if (!CONFIRM) { console.log('\nDRY-RUN: no se escribió nada. Agrega --confirm para cargar.'); process.exit(0); }
if (hasProblems && !args.includes('--allow-problems')) { console.error('\n❌ Hay filas con problemas. Corrige el archivo o agrega --allow-problems (las filas sin código/correo/nombre nunca se cargan).'); process.exit(1); }
if (args.includes('--replace')) { const d = await prisma.eventParticipant.deleteMany({}); console.log(`Lista anterior borrada: ${d.count}`); }
let n = 0;
for (let i = 0; i < r.participants.length; i += 1000) n += (await prisma.eventParticipant.createMany({ data: r.participants.slice(i, i + 1000) })).count;
console.log(`✅ Cargados: ${n} en ${((Date.now() - t0) / 1000).toFixed(1)} s. Total en la DB: ${await prisma.eventParticipant.count()}`);
const pend = await prisma.eventCodeRequest.count({ where: { outcome: 'pendiente_lista' } });
if (pend) console.log(`Hay ${pend} consultas pendientes de verificar: node scripts/load-event-list.mjs --pending [--notify]`);
process.exit(0);
