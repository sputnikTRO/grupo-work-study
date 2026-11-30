/**
 * Evento Edomex — al terminar el evento, borra la lista de participantes (con sus
 * códigos) y la bitácora de consultas. Los casos escalados (support_cases,
 * programa evento_edomex) NO se borran.
 *
 *   node scripts/purge-event-list.mjs            → DRY-RUN: cuenta lo que se borraría
 *   node scripts/purge-event-list.mjs --confirm  → borra
 */
const { default: prisma } = await import('../src/core/database/client.js');
const CONFIRM = process.argv.includes('--confirm');
const parts = await prisma.eventParticipant.count();
const reqs = await prisma.eventCodeRequest.count();
console.log(`event_participants: ${parts} filas\nevent_code_requests: ${reqs} filas`);
if (!CONFIRM) { console.log('\nDRY-RUN: no se borró nada. Agrega --confirm para purgar.'); process.exit(0); }
const a = await prisma.eventParticipant.deleteMany({});
const b = await prisma.eventCodeRequest.deleteMany({});
console.log(`✅ Purgado: ${a.count} participantes, ${b.count} consultas.`);
process.exit(0);
