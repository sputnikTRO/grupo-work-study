-- Evento Edomex: listas "Sign-in codes" (sin correo), grupo, homónimos y número ligado.
ALTER TABLE "event_participants" ALTER COLUMN "email" DROP NOT NULL;
ALTER TABLE "event_participants" ALTER COLUMN "email_norm" DROP NOT NULL;
ALTER TABLE "event_participants" ADD COLUMN "group_name" TEXT NOT NULL DEFAULT '';
ALTER TABLE "event_participants" ADD COLUMN "ambiguous" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "event_participants" ADD COLUMN "bound_phone" TEXT;
ALTER TABLE "event_participants" ADD COLUMN "bound_at" TIMESTAMP(3);
CREATE INDEX "event_participants_exam_group_name_idx" ON "event_participants"("exam", "group_name");
ALTER TABLE "event_code_requests" ALTER COLUMN "email" DROP NOT NULL;
