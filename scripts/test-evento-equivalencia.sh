#!/usr/bin/env bash
# Equivalencia con el flag del evento APAGADO: el código actual debe dar la MISMA
# traza (textos, nodos visitados, derivaciones, prompt del LLM) que REF.
#
#   EQ_FLOW=<dump Flujo Ori .json> EQ_FAQ=<dump FAQ Oxford .json> scripts/test-evento-equivalencia.sh [REF]
#
# REF por default: 7be7e0e (main antes del modo evento). Los dumps se generan con
# readSheet() y se quedan en scratchpad/ (no van al repo).
set -euo pipefail
REF="${1:-7be7e0e}"
: "${EQ_FLOW:?falta EQ_FLOW}"; : "${EQ_FAQ:?falta EQ_FAQ}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'git -C "$ROOT" worktree remove --force "$TMP/ref" >/dev/null 2>&1 || true; rm -rf "$TMP"' EXIT
git -C "$ROOT" worktree add --detach "$TMP/ref" "$REF" >/dev/null
ln -s "$ROOT/node_modules" "$TMP/ref/node_modules"
cp "$ROOT/scripts/lib-eq-harness.mjs" "$TMP/ref/scripts/lib-eq-harness.mjs"
(cd "$TMP/ref" && EQ_OUT="$TMP/ref.json" node --experimental-test-module-mocks scripts/lib-eq-harness.mjs)
(cd "$ROOT" && OXED_EVENT_ENABLED=false EQ_OUT="$TMP/actual.json" node --experimental-test-module-mocks scripts/lib-eq-harness.mjs)
if cmp -s "$TMP/ref.json" "$TMP/actual.json"; then
  echo "✅ Flag apagado: traza IDÉNTICA a $REF"
else
  echo "❌ La traza difiere de $REF:"; diff <(node -e 'const t=require(process.argv[1]);for(const[k,v]of Object.entries(t))console.log(k,JSON.stringify(v))' "$TMP/ref.json") \
    <(node -e 'const t=require(process.argv[1]);for(const[k,v]of Object.entries(t))console.log(k,JSON.stringify(v))' "$TMP/actual.json") | head -40
  exit 1
fi
