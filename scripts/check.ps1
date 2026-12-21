param(
    [switch]$SkipFrontend,
    [switch]$SkipRust
)

$ErrorActionPreference = "Stop"
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$WebDir = Join-Path $RepoRoot "web"

Write-Host "==> Orlo Quality Gate ($RepoRoot)" -ForegroundColor Cyan

# 1. Theme CSS hygiene guard: forbid :root / [data-theme] token blocks outside tokens.css
$ViewsCssDir = Join-Path $WebDir "src\styles\views"
if (Test-Path $ViewsCssDir) {
    $Violations = Get-ChildItem -Path $ViewsCssDir -Filter "*.css" -Recurse | Select-String -Pattern '^\s*(:root|\[data-theme=[^\]]+\])\s*\{'
    if ($Violations) {
        Write-Host "[FAIL] Theme token declarations must live only in web/src/styles/tokens.css:" -ForegroundColor Red
        $Violations | ForEach-Object { Write-Host "  $($_.Path):$($_.LineNumber): $($_.Line.Trim())" -ForegroundColor Red }
        exit 1
    }
    Write-Host "[OK] CSS token boundary check passed" -ForegroundColor Green
}

# 2. Frontend typecheck + Vite build
if (-not $SkipFrontend) {
    Write-Host "==> Running frontend typecheck & Vite build..." -ForegroundColor Cyan
    Push-Location $WebDir
    try {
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
