#!/usr/bin/env bash
set -euo pipefail

# Cross-platform, bounded PA-04 source-contract gate.
if command -v node >/dev/null 2>&1; then
  NODE_EXE="node"
elif [[ -x /e/Programmi/node.exe ]]; then
  NODE_EXE="/e/Programmi/node.exe"
else
  echo "PA04 gate: Node.js is not available on PATH or at the Windows host fallback." >&2
  exit 2
fi

FIXTURE="docs/research/fixtures/pa04-jev-fluxpoint-crossbinding-2026-12-14/jev-fluxpoint-crossbinding-fixture.mjs"
MODULE_B64="docs/research/fixtures/pa04-jev-fluxpoint-crossbinding-2026-12-14/mission-task-bridge.mjs.source.b64"
MODULE_TARGET="runtime/core/mission-task-bridge.mjs"
MODULE_SHA256="9354089c9d09a130d30d9f340b7fced5c969cabace7b924bd3e1e5bcb35e2bb1"

if [[ -e "$MODULE_TARGET" ]]; then
  echo "PA04 gate: refusing to overwrite an existing MissionTaskBridge source." >&2
  exit 2
fi
cleanup() {
  rm -f -- "$MODULE_TARGET"
}
trap cleanup EXIT

test -f "$MODULE_B64" || { echo "PA04 gate: missing pinned MissionTaskBridge payload." >&2; exit 2; }
base64 --decode "$MODULE_B64" > "$MODULE_TARGET"
printf '%s  %s\n' "$MODULE_SHA256" "$MODULE_TARGET" > /tmp/pa04-module-sha256
sha256sum --check /tmp/pa04-module-sha256

for source in \
  "$MODULE_TARGET" \
  runtime/core/project-task-store.mjs \
  runtime/core/model-evidence-snapshot-resolver.mjs \
  runtime/core/model-evidence-observer.mjs \
  runtime/core/model-evidence-advisory-artifact-store.mjs \
  "$FIXTURE"; do
  test -f "$source" || { echo "PA04 gate: missing source: $source" >&2; exit 2; }
  "$NODE_EXE" --check "$source"
done

"$NODE_EXE" "$FIXTURE" | "$NODE_EXE" -e '
  const fs = require("node:fs");
  const result = JSON.parse(fs.readFileSync(0, "utf8"));
  const failures = (result.results || []).filter(item => item.result !== "PASS");
  const ok =
    result.fixture === "PA-04 JEV / Flux Point evidence cross-binding" &&
    result.passed === 28 &&
    result.total === 28 &&
    failures.length === 0 &&
    result.acceptance === "not-issued";
  console.log("PA04 fixture: " + result.passed + "/" + result.total + "; acceptance=" + result.acceptance);
  if (!ok) {
    console.error(JSON.stringify(failures, null, 2));
    process.exit(1);
  }
'
