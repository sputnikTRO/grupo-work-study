/**
 * Evento Edomex — marca casos duplicados del mismo docente.
 *
 *   node scripts/evento-duplicados.mjs 7/8 12/13 …            → DRY-RUN: qué caso queda como principal y qué se mueve
 *   node scripts/evento-duplicados.mjs 7/8 12/13 … --confirm  → aplica (respaldo JSON antes, en --backup-dir o ./)
 *
 * Por par: el principal es el que ya tomó una asesora (ATIENDO); si los dos o ninguno,
 * el más antiguo. El otro queda status 'duplicado' + duplicate_of = principal, deja de
 * correr su cadena de avisos, y su descripción y capturas pasan al principal.
 * No cambia el estado del principal. La hoja se actualiza sola en el siguiente minuto.
 */
import fs from 'node:fs';

const args = process.argv.slice(2);
const CONFIRM = args.includes('--confirm');
const dirIdx = args.indexOf('--backup-dir');
const backupDir = dirIdx >= 0 ? args[dirIdx + 1] : '.';
const pairs = args.filter((a) => /^\d+\/\d+$/.test(a)).map((a) => a.split('/').map(Number));
if (!pairs.length) { console.error('Uso: node scripts/evento-duplicados.mjs 7/8 12/13 [--confirm] [--backup-dir dir]'); process.exit(2); }

const taken = (c) => Boolean(c.confirmedBy && !/^PRUEBA/.test(c.confirmedBy));
const hhmm = (d) => (d ? new Intl.DateTimeFormat('es-MX', { timeZone: 'America/Mexico_City', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(d) : '—');

/** ¿Cuál queda como principal? */
export function planPair(a, b) {
  const [older, newer] = a.createdAt <= b.createdAt ? [a, b] : [b, a];
  const principal = taken(newer) && !taken(older) ? newer : older;
  const dup = principal === older ? newer : older;
  const why = taken(principal) && !taken(dup) ? 'ya lo tomó una asesora' : taken(principal) ? 'los dos los tomaron: queda el más antiguo' : 'nadie lo ha tomado: queda el más antiguo';
  return { principal, dup, why };
}

const { default: prisma } = await import('../src/core/database/client.js');
const nums = pairs.flat();
const cases = await prisma.supportCase.findMany({ where: { caseNumber: { in: nums } } });
const by = new Map(cases.map((c) => [c.caseNumber, c]));
const plans = [];
for (const [x, y] of pairs) {
  const a = by.get(x); const b = by.get(y);
  if (!a || !b) { console.error(`❌ No existe el caso #${!a ? x : y}`); process.exit(1); }
  if (a.programa !== 'evento_edomex' || b.programa !== 'evento_edomex') { console.error(`❌ #${x}/#${y}: no son casos del evento`); process.exit(1); }
  if (a.conversationId !== b.conversationId) { console.error(`❌ #${x}/#${y}: son de conversaciones distintas — no los marco`); process.exit(1); }
  if ([a, b].some((c) => c.status === 'duplicado')) { console.log(`#${x}/#${y}: ya marcado, se omite`); continue; }
  const p = planPair(a, b);
  const atts = await prisma.caseAttachment.count({ where: { caseId: p.dup.id } });
  plans.push({ ...p, atts });
  console.log(`#${p.principal.caseNumber} principal (${p.principal.status}${taken(p.principal) ? `, ${p.principal.confirmedBy.split(' ')[0]}` : ''}) ← #${p.dup.caseNumber} duplicado (${p.dup.status}${taken(p.dup) ? `, ${p.dup.confirmedBy.split(' ')[0]}` : ''}) · ${p.why} · capturas a mover: ${atts}`);
  if (p.dup.status === 'resuelto' && p.principal.status !== 'resuelto') console.log(`   ⚠️  el duplicado #${p.dup.caseNumber} ya está resuelto pero el principal #${p.principal.caseNumber} sigue "${p.principal.status}": revisar si se cierra`);
}
if (!CONFIRM) { console.log('\nDRY-RUN: no se cambió nada. Agrega --confirm para aplicar.'); process.exit(0); }

const file = `${backupDir}/backup-casos-duplicados-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
fs.writeFileSync(file, JSON.stringify(plans.flatMap((p) => [p.principal, p.dup]), null, 1));
console.log(`Respaldo: ${file}`);
for (const { principal: p, dup: d } of plans) {
  const nota = `Info del caso duplicado #${d.caseNumber} (creado ${hhmm(d.createdAt)}, estado ${d.status}${taken(d) ? `, lo tomó ${d.confirmedBy}` : ''}): ${d.description}`;
  await prisma.$transaction([
    prisma.supportCase.update({
      where: { id: p.id },
      data: {
        description: `${p.description}\n\n${nota}`.slice(0, 5000),
        ...((!p.email || p.email === 'sin correo') && d.email && d.email !== 'sin correo' ? { email: d.email } : {}),
        ...((!p.fullName || p.fullName === 'sin nombre') && d.fullName && d.fullName !== 'sin nombre' ? { fullName: d.fullName } : {}),
      },
    }),
    prisma.caseAttachment.updateMany({ where: { caseId: d.id }, data: { caseId: p.id } }),
    prisma.supportCase.update({ where: { id: d.id }, data: { status: 'duplicado', duplicateOf: p.caseNumber, slaDueAt: null, notifyAt: null } }),
  ]);
  console.log(`✅ #${d.caseNumber} → duplicado de #${p.caseNumber}`);
}
process.exit(0);
