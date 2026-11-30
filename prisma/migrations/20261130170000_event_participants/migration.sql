-- Evento Edomex: lista de participantes (con sus códigos) y bitácora de consultas
-- de código. Solo AGREGA tablas nuevas: no toca datos existentes. Se purga al
-- terminar el evento con scripts/purge-event-list.mjs.

CREATE TABLE "event_participants" (
    "id" TEXT NOT NULL,
    "full_name" TEXT NOT NULL,
    "name_norm" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "email_norm" TEXT NOT NULL,
    "exam" TEXT NOT NULL DEFAULT '',
    "code" TEXT NOT NULL,
    "cct" TEXT,
    "municipio" TEXT,
    "loaded_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "event_participants_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "event_participants_email_norm_idx" ON "event_participants"("email_norm");
CREATE INDEX "event_participants_name_norm_idx" ON "event_participants"("name_norm");

CREATE TABLE "event_code_requests" (
    "id" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "conversation_id" TEXT,
    "full_name" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "outcome" TEXT NOT NULL,
    "participant_id" TEXT,
    "exam" TEXT,
    "detail" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "event_code_requests_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "event_code_requests_phone_created_at_idx" ON "event_code_requests"("phone", "created_at");
CREATE INDEX "event_code_requests_outcome_idx" ON "event_code_requests"("outcome");
