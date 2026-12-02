# Installs the trume CLI from GitHub.
# Usage: irm https://raw.githubusercontent.com/anhtranhai835/trume/main/install.ps1 | iex
# Pin a branch, tag or commit with $env:TRUME_REF (default: release).
# The script block returns instead of calling exit, so a failure does not
# close the PowerShell window that ran it with iex.
& {
	$ErrorActionPreference = 'Stop'
	$ref = if ($env:TRUME_REF) { $env:TRUME_REF } else { 'release' }

	foreach ($tool in 'node', 'npm', 'git') {
		if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) {
			Write-Host "trume needs $tool. Install Node.js 22 or newer (https://nodejs.org) and Git, then run this again." -ForegroundColor Red
			return
		}
	}

	$major = [int]((node --version).TrimStart('v').Split('.')[0])
	if ($major -lt 22) {
		Write-Host "trume needs Node.js 22 or newer; this machine has $(node --version). Update Node.js, then run this again." -ForegroundColor Red
		return
	}

	Write-Host "Installing trume from github:anhtranhai835/trume#$ref ..."
	npm install -g "github:anhtranhai835/trume#$ref"
	if ($LASTEXITCODE -ne 0) {
		Write-Host "npm install failed (exit code $LASTEXITCODE)." -ForegroundColor Red
		return
	}

	$prefix = (npm prefix -g).Trim()
	$installed = Join-Path $prefix 'trume.cmd'
	$found = Get-Command trume -ErrorAction SilentlyContinue | Select-Object -First 1
	if (-not $found) {
		Write-Host "trume is installed at $installed, but $prefix is not on PATH. Add it to your user PATH, then open a new terminal." -ForegroundColor Yellow
	}
	elseif ([IO.Path]::GetDirectoryName($found.Source) -ne $prefix) {
		Write-Host "Warning: 'trume' on PATH is $($found.Source), not the copy just installed in $prefix. Remove the other copy or put $prefix first on PATH." -ForegroundColor Yellow
	}

	Write-Host "Installed trume $(& $installed --version)."
	Write-Host 'Next: cd your-project; trume init'
}
