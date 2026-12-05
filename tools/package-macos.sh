#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
[[ "$(uname -s)" == Darwin ]]
arch=$(uname -m)
root=$PWD
mkdir -p build dist
stage=$(mktemp -d "$root/build/macos.XXXXXX")
trap 'rm -rf "$stage"' EXIT
python3 -m venv "$stage/venv"
source "$stage/venv/bin/activate"
python -m pip install ".[discord]" 'pyinstaller>=6.16,<7'
python -m PyInstaller --noconfirm --distpath "$stage/frozen" --workpath "$stage/freeze" tools/Alyp.spec

iconset="$stage/Alyp.iconset"
mkdir "$iconset"
for size in 16 32 128 256 512; do
  for scale in 1 2; do
    pixels=$((size * scale))
    name="icon_${size}x${size}"
    if [[ $scale == 2 ]]; then name+="@2x"; fi
    sips -z "$pixels" "$pixels" desktop/brand.png --out "$iconset/$name.png" >/dev/null
  done
done
iconutil -c icns "$iconset" -o "$stage/Alyp.icns"
npm ci --prefix desktop
npm run build --prefix desktop
ALYP_MAC_ICON="$stage/Alyp.icns" ALYP_DIST_DIR="$stage" node desktop/package.mjs --mac
app="$stage/Alyp.app"
engine="$app/Contents/Resources/engine"
mv "$stage/frozen/Alyp" "$engine"
curl --fail --location --retry 3 https://dl.google.com/android/repository/platform-tools_r37.0.3-darwin.zip -o "$stage/platform-tools.zip"
echo "df21339b9371fef9b19264404338dc686f59a88a1dce634b963da344909001d6  $stage/platform-tools.zip" | shasum -a 256 -c -
unzip -q "$stage/platform-tools.zip" 'platform-tools/adb' 'platform-tools/NOTICE.txt' 'platform-tools/lib64/*' -d "$engine"
codesign --force --deep --sign - "$app"
ditto -c -k --sequesterRsrc --keepParent "$app" "$stage/Alyp.zip"
ditto -x -k "$stage/Alyp.zip" "$stage/extracted"
app="$stage/extracted/Alyp.app"
engine="$app/Contents/Resources/engine"
codesign --verify --deep --strict "$app"
version=$(node -p "require('./desktop/package.json').version")
[[ "$(plutil -extract CFBundleShortVersionString raw "$app/Contents/Info.plist")" == "$version" ]]
[[ "$(plutil -extract LSMinimumSystemVersion raw "$app/Contents/Info.plist")" == "15.0" ]]
"$engine/platform-tools/adb" version
"$engine/alyp-engine" doctor
ALYP_TEST_EXE="$app/Contents/MacOS/Alyp" npm test --prefix desktop
mv "$stage/Alyp.zip" "dist/Alyp-macos-$arch.zip"
