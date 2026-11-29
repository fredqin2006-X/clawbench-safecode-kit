$ErrorActionPreference = 'Stop'
$commit = '3ff9316085c633625a210abeb16deed911b4baa2'
$buildRoot = Join-Path $PSScriptRoot '.build'
$source = Join-Path $buildRoot ('clawbench-' + [guid]::NewGuid().ToString('N'))
$output = Join-Path $PSScriptRoot 'bin'
$patch = Join-Path $PSScriptRoot 'patches\clawbench-v0.149.0.patch'

function Assert-LastCommand([string]$Step) {
    if ($LASTEXITCODE -ne 0) { throw "$Step failed ($LASTEXITCODE)." }
}

New-Item -ItemType Directory -Force -Path $buildRoot, $output | Out-Null
git -c core.autocrlf=false clone --depth 1 --branch v0.149.0 https://github.com/clawbench-dev/clawbench.git $source
Assert-LastCommand 'ClawBench checkout'
Push-Location $source
try {
    if ((git rev-parse HEAD) -ne $commit) { throw 'Unexpected upstream commit.' }
    git apply --check $patch
    Assert-LastCommand 'Patch preflight'
    git apply $patch
    Assert-LastCommand 'Apply translation and ACP patch'
    npm.cmd ci --no-audit --no-fund
    Assert-LastCommand 'Install frontend dependencies'
    npm.cmd run build
    Assert-LastCommand 'Build frontend'
    New-Item -ItemType Directory -Force -Path 'internal\frontend\dist' | Out-Null
    Get-ChildItem -LiteralPath '.clawbench-web' -Force |
        Copy-Item -Destination 'internal\frontend\dist' -Recurse -Force

    $env:CGO_ENABLED = '0'
    $env:GOOS = 'windows'
    $env:GOARCH = 'amd64'
    go build -trimpath -ldflags '-s -w -X clawbench/internal/version.Version=0.149.0-safecode-kit.1' `
        -o (Join-Path $output 'clawbench.exe') ./cmd/server
    Assert-LastCommand 'Build Windows server'
} finally {
    Pop-Location
}
