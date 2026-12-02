/**
 * Evento Edomex — borra la lista de participantes (con sus códigos) y la bitácora de
 * consultas. Los casos escalados (support_cases, programa evento_edomex) NO se borran.
 *
 *   node scripts/purge-event-list.mjs                       → DRY-RUN: cuenta lo que se borraría (todo)
 *   node scripts/purge-event-list.mjs --exam DIAGNOSTIC     → DRY-RUN: solo ese examen
 *   … --confirm [--backup-dir dir]                          → respaldo JSON (modo 600) y borra
 *
 * Con --exam: borra los participantes de ese examen y las consultas hechas ANTES de que se
 * cargara la lista que queda (las de la etapa anterior). Para cambiar de lista sin hueco:
 * primero cargar la nueva (load-event-list.mjs --confirm) y después purgar la vieja con --exam.
 * El respaldo contiene los códigos: va fuera del repo y se borra cuando ya no haga falta.
 */
import fs from 'node:fs';

const args = process.argv.slice(2);
const CONFIRM = args.includes('--confirm');
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
const exam = opt('--exam');
const backupDir = opt('--backup-dir');
if (CONFIRM && !backupDir) { console.error('Falta --backup-dir <carpeta fuera del repo> para el respaldo.'); process.exit(2); }

const { default: prisma } = await import('../src/core/database/client.js');
const partWhere = exam ? { exam } : {};
let reqWhere = {};
if (exam) {
  const first = await prisma.eventParticipant.findFirst({ where: { exam: { not: exam } }, orderBy: { loadedAt: 'asc' }, select: { loadedAt: true } });
  if (!first) { console.error(`❌ No hay otra lista cargada además de ${exam}: carga primero la nueva (o purga todo sin --exam).`); process.exit(1); }
  reqWhere = { createdAt: { lt: first.loadedAt } };
  console.log(`Lista que se queda cargada desde: ${first.loadedAt.toISOString()}`);
}
const parts = await prisma.eventParticipant.count({ where: partWhere });
const reqs = await prisma.eventCodeRequest.count({ where: reqWhere });
const quedan = await prisma.eventParticipant.groupBy({ by: ['exam'], where: exam ? { exam: { not: exam } } : { id: '' }, _count: { _all: true } });
console.log(`event_participants a borrar${exam ? ` (${exam})` : ''}: ${parts}\nevent_code_requests a borrar: ${reqs}`);
if (exam) console.log(`Se quedan: ${quedan.map((q) => `${q.exam} ${q._count._all}`).join(', ')}`);
if (!CONFIRM) { console.log('\nDRY-RUN: no se borró nada. Agrega --confirm --backup-dir <carpeta>.'); process.exit(0); }

const file = `${backupDir}/backup-lista-evento-${exam || 'todo'}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
const backup = {
  participants: await prisma.eventParticipant.findMany({ where: partWhere }),
  requests: await prisma.eventCodeRequest.findMany({ where: reqWhere }),
};
fs.writeFileSync(file, JSON.stringify(backup), { mode: 0o600 });
console.log(`Respaldo: ${file}`);
const [b, a] = await prisma.$transaction([
  prisma.eventCodeRequest.deleteMany({ where: reqWhere }),
  prisma.eventParticipant.deleteMany({ where: partWhere }),
]);
console.log(`✅ Purgado: ${a.count} participantes, ${b.count} consultas.`);
process.exit(0);
