param([string]$Python = 'python', [string]$OutputDirectory = 'dist', [switch]$Cuda, [switch]$Headless)
$ErrorActionPreference = 'Stop'
& $Python -c "import sys, sysconfig; sys.exit(0 if sys.version_info[:2] == (3, 12) and sysconfig.get_platform() == 'win-amd64' else 1)"
if ($LASTEXITCODE) { throw 'Packaging requires Python 3.12 for Windows x64.' }
if ($Cuda) { Write-Output 'CUDA is included in the standard Windows ZIP.' }
$root = Split-Path $PSScriptRoot
$dist = [IO.Path]::GetFullPath((Join-Path $root 'dist'))
$output = [IO.Path]::GetFullPath((Join-Path $root $OutputDirectory))
if (-not $output.Equals($dist, [StringComparison]::OrdinalIgnoreCase) -and
    -not $output.StartsWith($dist + '\', [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Output directory must be under dist.'
}

$build = New-Item -ItemType Directory -Force (Join-Path $root 'build')
if ($build.Attributes -band [IO.FileAttributes]::ReparsePoint) {
    throw 'The build directory must be a regular directory.'
}
$stage = New-Item -ItemType Directory (Join-Path $build.FullName ('package-' + [guid]::NewGuid().ToString('N')))
$previousDist = $env:ALYP_DIST_DIR
$previousPipCheck = $env:PIP_DISABLE_PIP_VERSION_CHECK
$previousTestExe = $env:ALYP_TEST_EXE
$previousTestLauncher = $env:ALYP_TEST_LAUNCHER
$desktop = Join-Path $root 'desktop'
$electron = Join-Path $desktop 'node_modules/electron/dist/electron.exe'
$hadDesktopRuntime = Test-Path -LiteralPath $electron -PathType Leaf
Push-Location $root
try {
    $env:PIP_DISABLE_PIP_VERSION_CHECK = '1'
    $env:ALYP_DIST_DIR = Join-Path $stage.FullName 'bundle'
    npm.cmd ci --prefix desktop --no-audit --no-fund
    if ($LASTEXITCODE) { throw 'npm ci' }
    npm.cmd run build --prefix desktop
    if ($LASTEXITCODE) { throw 'desktop build' }

    $engineBuild = New-Item -ItemType Directory (Join-Path $stage.FullName 'engine-build')
    $venv = Join-Path $engineBuild.FullName 'venv'
    $pythonRoot = & $Python -c "import sys; print(sys.base_prefix)"
    if ($LASTEXITCODE) { throw 'Python installation' }
    & $Python -m venv $venv
    if ($LASTEXITCODE) { throw 'venv' }
    $executable = Join-Path $venv 'Scripts/python.exe'
    $visionWheels = Join-Path $engineBuild.FullName 'vision-wheels'
    & $executable tools/opencv_wheel.py $visionWheels
    if ($LASTEXITCODE) { throw 'OpenCV wheel' }
    $opencv = Get-ChildItem -LiteralPath $visionWheels -File -Filter '*.whl' | Select-Object -First 1
    & $executable -m pip install --no-compile --config-settings "cmake.define.Python_ROOT_DIR=$pythonRoot" ".[discord]" "pyinstaller>=6.16,<7" $opencv.FullName
    if ($LASTEXITCODE) { throw 'pip install' }
    Remove-Item -LiteralPath $opencv.FullName -Force
    & $executable -m pip uninstall --yes onnxruntime
    if ($LASTEXITCODE) { throw 'Remove build-time ONNX Runtime' }
    & $executable -m pip install --no-compile --no-deps "onnxruntime-directml==1.24.4"
    if ($LASTEXITCODE) { throw 'Install ONNX Runtime DirectML' }
    & $executable -m PyInstaller --noconfirm --workpath (Join-Path $engineBuild.FullName 'freeze') --distpath $env:ALYP_DIST_DIR tools/Alyp.spec
    if ($LASTEXITCODE) { throw 'PyInstaller' }
    $bundle = Join-Path $env:ALYP_DIST_DIR 'Alyp'
    Copy-Item -LiteralPath (Join-Path $venv 'Lib/site-packages/alyp/alyp-launcher.exe') -Destination (Join-Path $bundle 'Alyp.exe')
    $temporary = Get-Item -LiteralPath $engineBuild.FullName
    if ($temporary.Parent.FullName -ne $stage.FullName -or ($temporary.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Unexpected engine build directory.'
    }
    Remove-Item -LiteralPath $temporary.FullName -Recurse -Force

    npm.cmd run package:win --prefix desktop
    if ($LASTEXITCODE) { throw 'electron packager' }
    $adbArchive = Join-Path $stage.FullName 'platform-tools.zip'
    $adbUrl = 'https://dl.google.com/android/repository/platform-tools_r37.0.3-win.zip'
    curl.exe --fail --location --retry 3 --connect-timeout 20 --max-time 120 --output $adbArchive $adbUrl
    if ($LASTEXITCODE) { throw 'Download Android platform-tools' }
    if ((Get-FileHash -LiteralPath $adbArchive).Hash -ne '89d108360a3bf2924d3bea837239edaccc22fd6ff5befd3787c4348a9fe4f09d') {
        throw 'Unexpected Android platform-tools checksum.'
    }
    $platformTools = Join-Path $stage.FullName 'android'
    Expand-Archive -LiteralPath $adbArchive -DestinationPath $platformTools
    $bundledTools = New-Item -ItemType Directory -Path (Join-Path $bundle 'platform-tools')
    foreach ($file in 'adb.exe','AdbWinApi.dll','AdbWinUsbApi.dll','NOTICE.txt') {
        Copy-Item -LiteralPath (Join-Path $platformTools "platform-tools/$file") -Destination $bundledTools.FullName
    }
    & (Join-Path $bundledTools.FullName 'adb.exe') version
    if ($LASTEXITCODE) { throw 'Bundled ADB failed to start.' }
    & $Python -m pip download --only-binary=:all: --no-deps --no-cache-dir --dest $stage.FullName "onnxruntime-gpu==1.24.4"
    if ($LASTEXITCODE) { throw 'Download ONNX Runtime CUDA' }
    $cudaWheel = Get-Item -LiteralPath (Join-Path $stage.FullName 'onnxruntime_gpu-1.24.4-cp312-cp312-win_amd64.whl')
    & $Python tools/cuda_runtime.py $cudaWheel.FullName (Join-Path $bundle '_internal/cuda-runtime')
    if ($LASTEXITCODE) { throw 'Install ONNX Runtime CUDA' }
    Remove-Item -LiteralPath $cudaWheel.FullName
    Copy-Item -LiteralPath README.md,profile.toml -Destination $bundle
    $readmeAssets = New-Item -ItemType Directory -Path (Join-Path $bundle 'assets')
    Copy-Item -LiteralPath assets/dashboard.png -Destination $readmeAssets.FullName
    $candidate = Join-Path $stage.FullName 'Alyp-windows-x64.zip'
    & $Python tools/archive.py $env:ALYP_DIST_DIR $candidate
    if ($LASTEXITCODE) { throw 'ZIP' }
    $extracted = Join-Path $stage.FullName 'Extracted ZIP'
    & $Python -m zipfile -e $candidate $extracted
    if ($LASTEXITCODE) { throw 'Extract portable ZIP' }
    $version = (Get-Content -LiteralPath 'desktop/package.json' -Raw | ConvertFrom-Json).version
    foreach ($name in 'Alyp.exe','alyp-ui.exe') {
        $binary = Get-Item -LiteralPath (Join-Path $extracted "Alyp/$name")
        if ($binary.VersionInfo.ProductVersion -ne $version) { throw "Expected $name version $version." }
    }
    $env:ALYP_TEST_EXE = Join-Path $extracted 'Alyp/Alyp.exe'
    $env:ALYP_TEST_LAUNCHER = $env:ALYP_TEST_EXE
    if ($Headless) {
        npm.cmd run test:headless --prefix desktop
    } else {
        npm.cmd test --prefix desktop
    }
    if ($LASTEXITCODE) { throw 'Portable desktop tests' }
    New-Item -ItemType Directory -Force -Path $output | Out-Null
    $archive = Join-Path $output 'Alyp-windows-x64.zip'
    if (Test-Path -LiteralPath $archive -PathType Container) { throw "Expected a file at $archive" }
    Move-Item -LiteralPath $candidate -Destination $archive -Force
    Write-Output $archive
} finally {
    Pop-Location
    $env:ALYP_DIST_DIR = $previousDist
    $env:PIP_DISABLE_PIP_VERSION_CHECK = $previousPipCheck
    $env:ALYP_TEST_EXE = $previousTestExe
    $env:ALYP_TEST_LAUNCHER = $previousTestLauncher
    $target = Get-Item -LiteralPath $stage.FullName -ErrorAction SilentlyContinue
    if ($target -and $target.Parent.FullName -eq $build.FullName -and
        -not ($target.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        Remove-Item -LiteralPath $target.FullName -Recurse -Force
    }
    if ($hadDesktopRuntime -and -not (Test-Path -LiteralPath $electron -PathType Leaf)) {
        npm.cmd run setup --prefix $desktop
        if ($LASTEXITCODE) { Write-Warning 'Could not restore the development Electron runtime. Run npm run setup --prefix desktop.' }
    }
}
