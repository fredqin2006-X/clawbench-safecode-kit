$ErrorActionPreference = 'Stop'
$tag = 'v0.156.0'
$commit = 'e77c13bf467e835464b994a5a21ac01bbd25d3b9'
$version = 'v0.156.0-safecode-kit.2'
$apkSHA256 = '3842069afae3ade4180ce582ee299fff121cc4e1ed17e18ccadbe1bebee27a8e'
$buildRoot = Join-Path $PSScriptRoot '.build'
$source = Join-Path $buildRoot ('clawbench-' + [guid]::NewGuid().ToString('N'))
$output = Join-Path $PSScriptRoot 'bin'
$patch = Join-Path $PSScriptRoot "patches\clawbench-$tag.patch"

function Assert-LastCommand([string]$Step) {
    if ($LASTEXITCODE -ne 0) { throw "$Step failed ($LASTEXITCODE)." }
}

New-Item -ItemType Directory -Force -Path $buildRoot, $output | Out-Null
git -c core.autocrlf=false clone --depth 1 --branch $tag https://github.com/clawbench-dev/clawbench.git $source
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
    Push-Location 'web\vendor-build\excalidraw'
    try {
        npm.cmd ci --no-audit --no-fund
        Assert-LastCommand 'Install Excalidraw dependencies'
        npm.cmd run build
        Assert-LastCommand 'Build Excalidraw'
    } finally {
        Pop-Location
    }
    node scripts/check-js-script-blocks.mjs
    Assert-LastCommand 'Check Vue script blocks'
    npm.cmd run build
    Assert-LastCommand 'Build frontend'
    New-Item -ItemType Directory -Force -Path 'internal\frontend\dist' | Out-Null
    Get-ChildItem -LiteralPath '.clawbench-web' -Force |
        Copy-Item -Destination 'internal\frontend\dist' -Recurse -Force

    $apk = Join-Path $source 'internal\frontend\dist\assets\clawbench-android.apk'
    Invoke-WebRequest -UseBasicParsing `
        -Uri "https://github.com/clawbench-dev/clawbench/releases/download/$tag/clawbench-android-$tag.apk" `
        -OutFile $apk
    if ((Get-FileHash -LiteralPath $apk -Algorithm SHA256).Hash -ne $apkSHA256) {
        throw 'ClawBench Android APK checksum mismatch.'
    }

    $env:CGO_ENABLED = '0'
    $env:GOOS = 'windows'
    $env:GOARCH = 'amd64'
    go run ./internal/cmd/genshippedskills
    Assert-LastCommand 'Generate shipped skills'
    go build -trimpath -buildvcs=false `
        -ldflags "-s -w -X clawbench/internal/version.Version=$version -X clawbench/internal/version.ClientBuildVersion=$tag" `
        -o (Join-Path $output 'clawbench.exe') ./cmd/server
    Assert-LastCommand 'Build Windows server'
} finally {
    Pop-Location
}
