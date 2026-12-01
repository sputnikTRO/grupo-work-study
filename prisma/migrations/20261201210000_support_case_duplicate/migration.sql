-- Casos repetidos del mismo docente: status "duplicado" + número del caso principal.
ALTER TABLE "support_cases" ADD COLUMN "duplicate_of" INTEGER;
