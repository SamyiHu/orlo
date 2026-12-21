param(
    [switch]$FrontendOnly,
    [switch]$SkipChecks
)

$ErrorActionPreference = "Stop"
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$WebDir = Join-Path $RepoRoot "web"
$DistDir = Join-Path $RepoRoot "desktop-tauri\dist"
$TauriDir = Join-Path $RepoRoot "desktop-tauri"

Write-Host "==> Orlo Build Pipeline ($RepoRoot)" -ForegroundColor Cyan

if (-not $SkipChecks) {
    & (Join-Path $PSScriptRoot "check.ps1")
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} else {
    Push-Location $WebDir
    try {
        npm run build
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    } finally {
        Pop-Location
    }
}

$IndexHtml = Join-Path $DistDir "index.html"
if (-not (Test-Path $IndexHtml)) {
    throw "Missing frontend build artifact: $IndexHtml"
}
Write-Host "[OK] Frontend dist ready: $DistDir" -ForegroundColor Green

if ($FrontendOnly) {
    Write-Host "Frontend-only build finished." -ForegroundColor Yellow
    exit 0
}

Write-Host "==> Building standalone CLI (orlo.exe)..." -ForegroundColor Cyan
Push-Location $RepoRoot
try {
    cargo build --release -p orlo-cli
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} finally {
    Pop-Location
}

Write-Host "==> Building Tauri desktop bundle..." -ForegroundColor Cyan
Push-Location $TauriDir
try {
    npm run tauri build
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} finally {
    Pop-Location
}

Write-Host "[OK] Orlo build completed. Artifacts are under target/release/ and target/release/bundle/." -ForegroundColor Green
