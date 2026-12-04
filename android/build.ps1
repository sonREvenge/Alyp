param([Parameter(Mandatory)][string]$Sdk, [string]$Platform = 'android-35', [string]$Tools = '35.0.0')
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath (Split-Path $PSScriptRoot)).Path
$api = Join-Path $Sdk "platforms/$Platform/android.jar"
$d8 = Join-Path $Sdk "build-tools/$Tools/d8.bat"
if (-not (Test-Path -LiteralPath $api -PathType Leaf) -or -not (Test-Path -LiteralPath $d8 -PathType Leaf)) {
    throw "Android SDK platform $Platform and build tools $Tools are required."
}

$build = New-Item -ItemType Directory -Force (Join-Path $root 'build')
if ($build.Attributes -band [IO.FileAttributes]::ReparsePoint) {
    throw 'The build directory must be a regular directory.'
}
$stage = New-Item -ItemType Directory (Join-Path $build.FullName ('android-' + [guid]::NewGuid().ToString('N')))
$previousJavaHome = $env:JAVA_HOME
try {
    $javac = if ($env:JAVA_HOME) { Join-Path $env:JAVA_HOME 'bin/javac.exe' } else { (Get-Command javac.exe).Source }
    $env:JAVA_HOME = Split-Path (Split-Path $javac)
    & $javac --release 8 -classpath $api -d $stage.FullName "$PSScriptRoot/Touch.java"
    if ($LASTEXITCODE) { throw 'javac failed' }
    $jar = Join-Path $stage.FullName 'touch.jar'
    & $d8 --release --min-api 24 --lib $api --output $jar (Join-Path $stage.FullName 'io/alyp/Touch.class')
    if ($LASTEXITCODE) { throw 'd8 failed' }
    $target = Join-Path $root 'assets/touch.jar'
    if (Test-Path -LiteralPath $target -PathType Leaf) {
        [IO.File]::Replace($jar, $target, [NullString]::Value)
    } else {
        [IO.File]::Move($jar, $target)
    }
    Write-Output $target
} finally {
    $env:JAVA_HOME = $previousJavaHome
    $temporary = Get-Item -LiteralPath $stage.FullName -ErrorAction SilentlyContinue
    if ($temporary -and $temporary.Parent.FullName -eq $build.FullName -and
        -not ($temporary.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        Remove-Item -LiteralPath $temporary.FullName -Recurse -Force
    }
}
