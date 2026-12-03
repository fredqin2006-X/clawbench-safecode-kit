$ErrorActionPreference = 'Stop'
$tag = 'v0.152.0'
$commit = '90fb6dc58af1130de594333b1d0e1bffca837012'
$version = 'v0.152.0-safecode-kit.2'
$apkSHA256 = '24059df4ee1c2dd35e0e09f975c1ec0944d1574ddc7b910c750e5b52fb03d26e'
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
    go build -trimpath -buildvcs=false `
        -ldflags "-s -w -X clawbench/internal/version.Version=$version -X clawbench/internal/version.ClientBuildVersion=$tag" `
        -o (Join-Path $output 'clawbench.exe') ./cmd/server
    Assert-LastCommand 'Build Windows server'
} finally {
    Pop-Location
}
