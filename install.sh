#!/usr/bin/env bash
# Installs the trume CLI from GitHub.
# Usage: curl -fsSL https://raw.githubusercontent.com/anhtranhai835/trume/main/install.sh | bash
# Pin a version with TRUME_REF: the release branch (default) or a commit on
# it. Only that branch holds the built CLI; main does not install a command.
set -euo pipefail

ref="${TRUME_REF:-release}"

fail() {
	echo "$1" >&2
	exit 1
}

for tool in node npm git; do
	command -v "$tool" >/dev/null 2>&1 ||
		fail "trume needs $tool. Install Node.js 22 or newer (https://nodejs.org) and Git, then run this again."
done

major="$(node -p 'process.versions.node.split(".")[0]')"
[ "$major" -ge 22 ] ||
	fail "trume needs Node.js 22 or newer; this machine has $(node --version). Update Node.js, then run this again."

echo "Installing trume from github:anhtranhai835/trume#$ref ..."
npm install -g "github:anhtranhai835/trume#$ref"

# npm puts global commands in <prefix>/bin, or in <prefix> itself on Windows.
bin="$(npm prefix -g)/bin"
[ -e "$bin/trume" ] || bin="$(npm prefix -g)"
installed="$bin/trume"
# An older install leaves its trume command behind, so ask the package that was
# just installed whether it provides one.
node -e 'process.exit(require(process.argv[1]).bin ? 0 : 1)' "$(npm root -g)/@anhtranhai835/trume/package.json" 2>/dev/null &&
	[ -e "$installed" ] ||
	fail "npm installed github:anhtranhai835/trume#$ref, but it has no trume command. Set TRUME_REF to the release branch or a commit on it."
# type -P ignores aliases and functions: it finds the file the shell would run.
found="$(type -P trume || true)"
if [ -z "$found" ]; then
	echo "trume is installed at $installed, but its folder is not on PATH."
	echo "Add this line to your shell profile: export PATH=\"$bin:\$PATH\""
elif [ "$(cd "$(dirname "$found")" && pwd -P)" != "$(cd "$bin" && pwd -P)" ]; then
	echo "Warning: 'trume' on PATH is $found, not the copy just installed ($installed)."
	echo "Remove the other copy or put $bin first on PATH."
fi

echo "Installed trume $("$installed" --version)."
echo "Next: cd your-project && trume init"
