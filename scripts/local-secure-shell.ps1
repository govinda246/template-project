param(
  [Parameter(Mandatory = $true)]
  [string]$ProjectPath,
  [switch]$GitWrite
)

$ErrorActionPreference = "Stop"
$runner = Join-Path $PSScriptRoot "local-secure-run.ps1"
$modeArgs = @("--offline", "--interactive")
if ($GitWrite) {
  $modeArgs += "--git-write"
}
& powershell.exe -NoProfile -File $runner --project-path $ProjectPath @modeArgs "/bin/bash" "--noprofile" "--norc"
exit $LASTEXITCODE
