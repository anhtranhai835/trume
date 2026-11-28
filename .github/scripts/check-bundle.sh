#!/usr/bin/env bash
set -euo pipefail
BUNDLE="$PWD/plugin/dist/trume.js"
TMP_IN="$(mktemp -d)"
TMP_OUT="$(mktemp -d)"
trap 'rm -rf "$TMP_IN" "$TMP_OUT"' EXIT

test "$(head -n1 "$BUNDLE")" = '#!/usr/bin/env node'
test "$(node "$BUNDLE" --version)" = "$(node -p "require('./plugin/package.json').version")"
[[ "$(node "$BUNDLE" --help)" == *"Usage: trume"* ]]

mkdir -p "$TMP_IN/trume"
printf 'execution: single\n' > "$TMP_IN/trume/project.yaml"

OUT_IN="$(cd "$TMP_IN" && printf '{"hook_event_name":"PreToolUse"}' | node "$BUNDLE" hook codex)"
printf '%s' "$OUT_IN" | node -e '
  const out = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  if (out?.hookSpecificOutput?.permissionDecision !== "deny") {
    console.error("Expected deny output, got:", out);
    process.exit(1);
  }
'

OUT_OUT="$(cd "$TMP_OUT" && printf '{"hook_event_name":"PreToolUse"}' | node "$BUNDLE" hook codex)"
if [ -n "$OUT_OUT" ] || [ -e "$TMP_OUT/.trume" ]; then
  echo "Expected silent exit outside trume project, got: $OUT_OUT" >&2
  exit 1
fi

(cd "$TMP_IN" && node "$BUNDLE" overlay show skill research) |
  cmp - "$PWD/plugin/skills/research/SKILL.md"

node -e 'require("node:fs").writeFileSync(process.argv[1], "# Research notes\n\n" + "Use local evidence.\n".repeat(30000))' "$TMP_IN/overlay.md"
(cd "$TMP_IN" && node "$BUNDLE" overlay apply skill research overlay.md)
(cd "$TMP_IN" && node "$BUNDLE" overlay show skill research) |
  cmp - "$TMP_IN/overlay.md"

node - "$TMP_IN" "$PWD/plugin/skills/research/SKILL.md" <<'NODE'
const {readFileSync, writeFileSync} = require("node:fs");
const {join} = require("node:path");
const [root, bundledPath] = process.argv.slice(2);
const bundled = readFileSync(bundledPath, "utf8");
const base = "# Previous bundled header\n\n" + bundled;
const local = "\nInclude checked project evidence.\n";
const record = join(root, ".trume", "overlays", "skill--research.json");
writeFileSync(record, JSON.stringify({base, content: base + local}));
writeFileSync(join(root, "rebased.md"), bundled + local);
NODE
(cd "$TMP_IN" && node "$BUNDLE" overlay show skill research) |
  cmp - "$TMP_IN/rebased.md"
