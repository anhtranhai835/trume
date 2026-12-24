# Installs the trume CLI from GitHub.
# Usage: irm https://raw.githubusercontent.com/anhtranhai835/trume/main/install.ps1 | iex
# Pin a version with $env:TRUME_REF: the release branch (default) or a commit
# on it. Only that branch holds the built CLI; main does not install a command.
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

	$onWindows = ($PSVersionTable.PSVersion.Major -lt 6) -or $IsWindows
	# The Restricted policy, the Windows default, blocks npm.ps1 but not npm.cmd.
	$npm = if ($onWindows) { 'npm.cmd' } else { 'npm' }
	Write-Host "Installing trume from github:anhtranhai835/trume#$ref ..."
	& $npm install -g "github:anhtranhai835/trume#$ref"
	if ($LASTEXITCODE -ne 0) {
		Write-Host "npm install failed (exit code $LASTEXITCODE)." -ForegroundColor Red
		return
	}

	$prefix = (& $npm prefix -g).Trim()
	# pwsh on macOS/Linux installs into <prefix>/bin like npm on any Unix.
	$binDir = if ($onWindows) { $prefix } else { Join-Path $prefix 'bin' }
	$installed = if ($onWindows) { Join-Path $binDir 'trume.cmd' } else { Join-Path $binDir 'trume' }
	# An older install leaves its trume command behind, so ask the package that
	# was just installed whether it provides one.
	$package = Join-Path (& $npm root -g).Trim() '@anhtranhai835/trume/package.json'
	if (-not (Test-Path $installed) -or -not (Test-Path $package) -or -not (Get-Content -Raw $package | ConvertFrom-Json).bin) {
		Write-Host "npm installed github:anhtranhai835/trume#$ref, but it has no trume command. Set TRUME_REF to the release branch or a commit on it." -ForegroundColor Red
		return
	}
	# Only files count: an alias or function named trume has no Source path.
	$found = Get-Command trume -CommandType Application, ExternalScript -ErrorAction SilentlyContinue | Select-Object -First 1
	$sameDir = {
		param($a, $b)
		$a = (Get-Item -LiteralPath $a).FullName.TrimEnd('\', '/')
		$b = (Get-Item -LiteralPath $b).FullName.TrimEnd('\', '/')
		if ($onWindows) { $a -ieq $b } else { $a -ceq $b }
	}
	if (-not $found) {
		Write-Host "trume is installed at $installed, but $binDir is not on PATH. Add it to your user PATH, then open a new terminal." -ForegroundColor Yellow
	}
	elseif (-not (& $sameDir ([IO.Path]::GetDirectoryName($found.Source)) $binDir)) {
		Write-Host "Warning: 'trume' on PATH is $($found.Source), not the copy just installed in $binDir. Remove the other copy or put $binDir first on PATH." -ForegroundColor Yellow
	}

	Write-Host "Installed trume $(& $installed --version)."
	$command = if ($onWindows -and (Get-ExecutionPolicy) -in 'Restricted', 'AllSigned') { 'trume.cmd' } else { 'trume' }
	Write-Host "Next: cd your-project; $command init"
}
