-- Horario asignado a cada docente en la lista (p. ej. "08:05"), se le da junto con su código.
ALTER TABLE "event_participants" ADD COLUMN "schedule" TEXT;
