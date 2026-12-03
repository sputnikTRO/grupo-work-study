/**
 * Evento Edomex — carga listas de participantes a event_participants.
 *
 * Formato del cliente: "<fecha>_<id> - GRUPO N - DIAGNOSTIC|CERTIFICATION_Sign-in codes.xlsm",
 * hoja "Sign-in codes" con "Sign-in code", "First name", "Last name" (sin correo). También .xlsx/.csv.
 *
 *   node scripts/load-event-list.mjs <archivo> [--exam DIAGNOSTIC] [--group 1]   → DRY-RUN (no escribe)
 *   node scripts/load-event-list.mjs <archivo> --confirm             → SUMA (append; no toca otros grupos)
 *   node scripts/load-event-list.mjs <archivo> --confirm --replace   → borra SOLO ese examen+grupo y carga
 *   … --allow-problems                                               → carga aunque haya filas con problemas
 *   node scripts/load-event-list.mjs --pending [--notify]            → consultas "pendiente_lista" que ya tienen código
 *
 * Examen y grupo salen del nombre del archivo o de --exam/--group.
 * Mismo nombre completo en el mismo examen (en el archivo o contra lo ya cargado) → ambiguos:
 * no se entregan por chat, se escalan.
 * En prod: railway run --service Postgres … (ver CLAUDE.md, "Evento Edomex").
 * NO imprime códigos ni nombres. La lista NO va al repo ni al Sheet.
 */
import { buildParticipants, readTable, examGroupFromName } from './lib/event-list.mjs';

const args = process.argv.slice(2);
const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const file = args.find((a, i) => !a.startsWith('--') && !['--exam', '--group'].includes(args[i - 1]));
const CONFIRM = args.includes('--confirm');
const REPLACE = args.includes('--replace');

const { default: prisma } = await import('../src/core/database/client.js');

if (args.includes('--pending')) {
  const { lookup, codeMessage, bindPhone } = await import('../src/units/oxford-education/evento/codes.js');
  const pend = await prisma.eventCodeRequest.findMany({ where: { outcome: 'pendiente_lista' }, orderBy: { createdAt: 'asc' } });
  const latest = new Map(); for (const p of pend) latest.set(p.phone, p);
  let found = 0; let sent = 0;
  for (const p of latest.values()) {
    const already = await prisma.eventCodeRequest.count({ where: { phone: p.phone, outcome: 'entregado', createdAt: { gt: p.createdAt } } });
    if (already) continue;
    const res = await lookup(p.fullName);
    const rows = res.kind === 'match' ? res.rows.filter((r) => !r.ambiguous) : [];
    const ok = rows.length === 1;
    if (ok) found++;
    console.log(`…${p.phone.slice(-4)} → ${res.kind}${res.kind === 'match' ? ` (${rows.length} examen/es utilizables)` : ''}`);
    if (ok && args.includes('--notify') && Date.now() - p.createdAt.getTime() < 23 * 3600_000 && await bindPhone(rows[0].id, p.phone)) {
      const wa = await import('../src/units/oxford-education/whatsapp.js');
      await wa.sendTextMessage(p.phone, codeMessage(rows[0]));
      await prisma.eventCodeRequest.create({ data: { phone: p.phone, conversationId: p.conversationId, fullName: p.fullName, outcome: 'entregado', participantId: rows[0].id, exam: rows[0].exam || null, detail: 'pendiente notificado' } });
      sent++;
    }
  }
  console.log(`\nPendientes: ${latest.size} · con código único: ${found} · notificados: ${sent}${args.includes('--notify') ? '' : ' (agrega --notify para mandarlos)'}`);
  process.exit(0);
}

if (!file) { console.error('Uso: node scripts/load-event-list.mjs <archivo.xlsm|.xlsx|.csv> [--exam X] [--group N] [--confirm] [--replace]'); process.exit(2); }
const fromName = examGroupFromName(file);
const exam = (opt('--exam') || fromName.exam || '').toUpperCase();
const group = String(opt('--group') || fromName.group || '');
if (!['DIAGNOSTIC', 'CERTIFICATION'].includes(exam)) { console.error(`❌ No sé qué examen es ("${exam || '?'}"). Usa --exam DIAGNOSTIC o --exam CERTIFICATION.`); process.exit(2); }
const t0 = Date.now();
const r = buildParticipants(await readTable(file), { exam, group });
// Con columna de grupo, cada fila trae el suyo; si no, uno para todo el archivo (nombre o --group).
const perRow = r.map.group !== undefined;
if (!perRow && !group) { console.error('❌ No sé qué grupo es. Usa --group N.'); process.exit(2); }
const groups = perRow ? [...new Set(r.participants.map((p) => p.group))] : [group];
console.log(`Archivo: ${file.split('/').pop()}\nExamen: ${exam} · Grupo: ${perRow ? `por fila (${groups.sort((a, b) => a - b).join(', ')})` : group}\nFilas: ${r.total} · válidas para cargar: ${r.participants.length}`);
const conHorario = r.participants.filter((p) => p.schedule).length;
if (r.map.schedule !== undefined) console.log(`Con horario: ${conHorario} (ej. formato: ${r.participants.find((p) => p.schedule)?.schedule || '—'})`);
console.log(`Columnas mapeadas: ${Object.entries(r.map).map(([f, i]) => `${f}←"${r.headers[i]}"`).join(', ')}`);
if (r.missing.length) { console.error(`❌ Faltan columnas: ${r.missing.join(', ')}. Encabezados: ${r.headers.join(' | ')}`); process.exit(1); }
const P = r.problems;
const lines = (a) => (a.length ? `${a.length} (filas ${a.slice(0, 15).join(', ')}${a.length > 15 ? '…' : ''})` : '0');
console.log(`Validación del archivo:\n  sin código: ${lines(P.sinCodigo)}\n  código que no tiene 9 caracteres: ${lines(P.codigoFormato)}\n  sin nombre: ${lines(P.sinNombre)}\n  nombre de una sola palabra: ${lines(P.nombreCorto)}\n  nombre completo repetido (mismo examen): ${lines(P.nombreDuplicado)}\n  código repetido: ${lines(P.codigoDuplicado)}`);
const multi = r.participants.filter((p) => p.nameNorm.split(' ').length >= 4).length;
console.log(`Nombres con 4+ palabras: ${multi}`);

// Contra lo ya cargado
const sameWhere = { exam, group: { in: groups } };
const sameGroup = await prisma.eventParticipant.count({ where: sameWhere });
const others = await prisma.eventParticipant.findMany({ where: REPLACE ? { NOT: sameWhere } : {}, select: { id: true, nameNorm: true, exam: true, code: true, group: true } });
const otherByName = new Map(); for (const o of others) if (o.exam === exam) { const k = o.nameNorm; otherByName.set(k, [...(otherByName.get(k) || []), o]); }
const otherCodes = new Set(others.map((o) => o.code.replace(/[^A-Z0-9]/gi, '').toUpperCase()));
const dupDb = r.participants.filter((p) => otherByName.has(p.nameNorm));
const codeDb = r.participants.filter((p) => otherCodes.has(p.code.replace(/[^A-Z0-9]/gi, '').toUpperCase()));
console.log(`Contra la DB:\n  ya cargados de ${exam} grupo ${groups.join(', ')}: ${sameGroup}${sameGroup && !REPLACE ? ' ⚠️  (usa --replace para reemplazar este grupo)' : ''}\n  total en la DB: ${await prisma.eventParticipant.count()}\n  mismo nombre completo en ${exam} de otro grupo (→ ambiguos): ${dupDb.length}${dupDb.length ? ` (filas ${dupDb.slice(0, 15).map((p) => p._line).join(', ')})` : ''}\n  código que ya existe en la DB: ${codeDb.length}${codeDb.length ? ` (filas ${codeDb.slice(0, 15).map((p) => p._line).join(', ')})` : ''}`);
const ambiguos = r.participants.filter((p) => p.ambiguous).length + dupDb.length;
console.log(`Quedarán ambiguos (no se entregan por chat, se escalan): ${ambiguos}`);

const hasProblems = P.sinCodigo.length + P.codigoFormato.length + P.sinNombre.length + P.nombreCorto.length + P.codigoDuplicado.length + codeDb.length > 0;
if (!CONFIRM) { console.log('\nDRY-RUN: no se escribió nada. Agrega --confirm para cargar.'); process.exit(0); }
if (sameGroup && !REPLACE) { console.error(`\n❌ Ya hay ${sameGroup} filas de ${exam} grupo ${groups.join(', ')}. Usa --replace para reemplazarlas (no toca otros grupos).`); process.exit(1); }
if (hasProblems && !args.includes('--allow-problems')) { console.error('\n❌ Hay filas con problemas. Corrige el archivo o agrega --allow-problems (las filas sin código o nombre nunca se cargan).'); process.exit(1); }

const data = r.participants.map(({ _line, ...p }) => ({ ...p, ambiguous: p.ambiguous || otherByName.has(p.nameNorm) }));
const n = await prisma.$transaction(async (tx) => {
  if (REPLACE) { const d = await tx.eventParticipant.deleteMany({ where: sameWhere }); console.log(`Borrados de ${exam} grupo ${groups.join(', ')}: ${d.count}`); }
  const ids = dupDb.flatMap((p) => otherByName.get(p.nameNorm).map((o) => o.id));
  if (ids.length) await tx.eventParticipant.updateMany({ where: { id: { in: ids } }, data: { ambiguous: true } });
  let c = 0;
  for (let i = 0; i < data.length; i += 1000) c += (await tx.eventParticipant.createMany({ data: data.slice(i, i + 1000) })).count;
  return c;
}, { timeout: 60_000 });
console.log(`✅ Cargados: ${n} en ${((Date.now() - t0) / 1000).toFixed(1)} s. Total en la DB: ${await prisma.eventParticipant.count()}`);
const pend = await prisma.eventCodeRequest.count({ where: { outcome: 'pendiente_lista' } });
if (pend) console.log(`Hay ${pend} consultas pendientes de verificar: node scripts/load-event-list.mjs --pending [--notify]`);
process.exit(0);
