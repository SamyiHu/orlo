param(
    [switch]$SkipFrontend,
    [switch]$SkipRust
)

$ErrorActionPreference = "Stop"
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$WebDir = Join-Path $RepoRoot "web"

Write-Host "==> Orlo Quality Gate ($RepoRoot)" -ForegroundColor Cyan

# 1. Zero-maintenance static contract & UI hygiene radar
#    (CSS token boundary, thick border-left ban, zero native <select>, frontend <-> Rust /api/* route radar)
$RadarScript = Join-Path $PSScriptRoot "verify-contracts.mjs"
node $RadarScript
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

# 2. Frontend unit tests + typecheck + Vite build
if (-not $SkipFrontend) {
    Push-Location $WebDir
    try {
        Write-Host "==> Running frontend unit tests (web/tests/*.test.ts)..." -ForegroundColor Cyan
        npm test
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
        Write-Host "[OK] Frontend unit tests passed" -ForegroundColor Green

        Write-Host "==> Running frontend typecheck & Vite build..." -ForegroundColor Cyan
        npm run build
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    } finally {
        Pop-Location
    }
    Write-Host "[OK] Frontend build passed" -ForegroundColor Green
}

# 3. Rust workspace tests
if (-not $SkipRust) {
    Write-Host "==> Running cargo test --workspace..." -ForegroundColor Cyan
    Push-Location $RepoRoot
    try {
        cargo test --workspace
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    } finally {
        Pop-Location
    }
    Write-Host "[OK] Rust workspace tests passed" -ForegroundColor Green
}

Write-Host "==> All quality gates passed!" -ForegroundColor Green
