#!/usr/bin/env bash
# Installs the trume CLI from GitHub.
# Usage: curl -fsSL https://raw.githubusercontent.com/anhtranhai835/trume/main/install.sh | bash
# Pin a branch, tag or commit with TRUME_REF (default: release).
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
found="$(command -v trume || true)"
if [ -z "$found" ]; then
	echo "trume is installed at $installed, but its folder is not on PATH."
	echo "Add this line to your shell profile: export PATH=\"$bin:\$PATH\""
elif [ "$(cd "$(dirname "$found")" && pwd -P)" != "$(cd "$bin" && pwd -P)" ]; then
	echo "Warning: 'trume' on PATH is $found, not the copy just installed ($installed)."
	echo "Remove the other copy or put $bin first on PATH."
fi

echo "Installed trume $("$installed" --version)."
echo "Next: cd your-project && trume init"
