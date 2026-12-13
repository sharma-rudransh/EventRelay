$ErrorActionPreference = 'Stop'
if (-not (Get-Command node -CommandType Application -ErrorAction SilentlyContinue)) {
    throw 'Install Node.js 24.20+ (24.x) first.'
}
& node (Join-Path $PSScriptRoot 'scripts/bootstrap.mjs')
exit $LASTEXITCODE
