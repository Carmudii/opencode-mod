#!/bin/bash
set -eu
cd "$(dirname "$0")"
sdk=../../../../../integrations/ios-inspector
device=${1:?Supply a booted simulator UDID}
build=$(mktemp -d)
bundle="org.opencode.InspectorDemo.t$(uuidgen | tr -d '-')"
trap 'xcrun simctl uninstall "$device" "$bundle" >/dev/null 2>&1 || true; rm -rf "$build"' EXIT
app="$build/Demo.app"

demo_swiftc() {
  xcrun --sdk iphonesimulator swiftc -target "$(uname -m)-apple-ios15.0-simulator" \
    -sdk "$(xcrun --sdk iphonesimulator --show-sdk-path)" "$@"
}

prepare_demo() {
  local build=$1 bundle=$2
  mkdir "$build/Demo.app"
  demo_swiftc -D DEBUG -emit-library -static -emit-module -emit-module-path "$build/OpenCodeInspector.swiftmodule" \
    -module-name OpenCodeInspector "$sdk"/Sources/OpenCodeInspector/*.swift -o "$build/libOpenCodeInspector.a"
  cat > "$build/Demo.app/Info.plist" <<PLIST
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>$bundle</string>
<key>CFBundleExecutable</key><string>Demo</string>
<key>CFBundleName</key><string>Demo</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>1</string>
<key>CFBundleShortVersionString</key><string>1.0</string>
<key>MinimumOSVersion</key><string>15.0</string>
<key>UILaunchScreen</key><dict/>
</dict></plist>
PLIST
}

build_debug_demo() {
  local build=$1 source=$2 app="$1/Demo.app"
  python3 "$sdk/Tools/package_evidence.py" --module Demo --output "$app/InspectorEvidence.json" "$source"
  demo_swiftc -module-name Demo -D DEBUG -parse-as-library -I "$build" -L "$build" -lOpenCodeInspector "$source" -o "$app/Demo"
  codesign -f -s - "$app"
}

prepare_demo "$build" "$bundle"
arch=$(uname -m)
cp Demo.swift "$build/Demo.swift"
# Compile the same consumer against the empty SDK in both excluded configurations.
for mode in release-simulator debug-device; do
  flags=()
  target="${arch}-apple-ios15.0-simulator"
  platform=iphonesimulator
  if [[ $mode == debug-device ]]; then
    flags=(-D DEBUG)
    target=arm64-apple-ios15.0
    platform=iphoneos
  fi
  mkdir "$build/$mode"
  compiler=(xcrun --sdk "$platform" swiftc -target "$target" -sdk "$(xcrun --sdk "$platform" --show-sdk-path)")
  "${compiler[@]}" ${flags[@]+"${flags[@]}"} -emit-module -emit-module-path "$build/$mode/OpenCodeInspector.swiftmodule" -module-name OpenCodeInspector "$sdk"/Sources/OpenCodeInspector/*.swift
  "${compiler[@]}" ${flags[@]+"${flags[@]}"} -parse-as-library -typecheck -I "$build/$mode" Demo.swift
  echo 'import OpenCodeInspector; import SwiftUI; let marker = Text("x").inspectorSource("test")' > "$build/probe.swift"
  if "${compiler[@]}" -typecheck -I "$build/$mode" "$build/probe.swift" > "$build/probe.log" 2>&1; then
    echo "Inspector marker unexpectedly available in $mode" >&2
    exit 1
  fi
  grep -q "has no member 'inspectorSource'" "$build/probe.log" || { cat "$build/probe.log"; exit 1; }
done
# Run the release consumer with the same explicit export request.
demo_swiftc -O -parse-as-library -I "$build/release-simulator" Demo.swift -o "$app/Demo"
codesign -s - "$app"
xcrun simctl install "$device" "$app"
xcrun simctl launch "$device" "$bundle" --export-inspector
sleep 2
xcrun simctl terminate "$device" "$bundle"
test ! -e "$(xcrun simctl get_app_container "$device" "$bundle" data)/Library/Caches/OpenCodeInspector/v1.json"
build_debug_demo "$build" Demo.swift
xcrun simctl install "$device" "$app"
data=$(xcrun simctl get_app_container "$device" "$bundle" data)
snapshot="$data/Library/Caches/OpenCodeInspector/v1.json"
xcrun simctl launch "$device" "$bundle"
sleep 2
test ! -e "$snapshot"
xcrun simctl terminate "$device" "$bundle"
for width in 82 96; do
  if [[ $width == 96 ]]; then
    build_debug_demo "$build" "$build/Demo.swift"
    xcrun simctl install "$device" "$app"
  fi
  directory="$(xcrun simctl get_app_container "$device" "$bundle" data)/Library/Caches/OpenCodeInspector"
  xcrun simctl launch "$device" "$bundle" --export-inspector
  for ((i=0; i<200; i++)); do [[ -f "$directory/complete" ]] && break; sleep .1; done
  test -f "$directory/complete"
  python3 refresh.py "$directory" "$width"
  if [[ -n ${INSPECTOR_ARTIFACTS:-} ]]; then
    mkdir -p "$INSPECTOR_ARTIFACTS/$width/Demo"
    installed="$(xcrun simctl get_app_container "$device" "$bundle" app)"
    cp "$installed/InspectorEvidence.json" "$INSPECTOR_ARTIFACTS/$width/"
    ditto "$installed" "$INSPECTOR_ARTIFACTS/$width/Demo.app"
    cp "$directory/v1.json" "$INSPECTOR_ARTIFACTS/$width/"
    cp "$build/Demo.swift" "$INSPECTOR_ARTIFACTS/$width/Demo/"
  fi
  python3 verify.py "$directory" "$build/Demo.swift" "$build/baseline.json" "$bundle" "$width"
  rm "$directory/complete"
  xcrun simctl terminate "$device" "$bundle"
done
xcrun simctl launch "$device" "$bundle" --export-inspector --hold-preview
for ((i=0; i<200; i++)); do [[ -f "$directory/complete" ]] && break; sleep .1; done
test -f "$directory/complete"
python3 refresh.py "$directory" 110
xcrun simctl terminate "$device" "$bundle"
rm "$directory/complete"
xcrun simctl launch "$device" "$bundle" --export-inspector --enable-inspector-preview
for ((i=0; i<200; i++)); do [[ -f "$directory/complete" ]] && break; sleep .1; done
test -f "$directory/complete"
python3 refresh.py "$directory" 96
python3 preview.py "$directory"
