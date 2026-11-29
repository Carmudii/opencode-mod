#!/bin/bash
set -eu
cd "$(dirname "$0")"
sdk=../../../../../integrations/ios-inspector
fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT
mkdir -p "$fixture/Vendor/ios-inspector"
cp -R Packaging/. "$fixture/"
cp -R "$sdk/Tools" "$sdk/Sources" "$sdk/Package.swift" "$fixture/Vendor/ios-inspector/"
cd "$fixture"
xcodegen generate
for configuration in Debug Release; do
    xcodebuild -scheme Packaging -configuration "$configuration" -sdk iphonesimulator \
        -destination 'generic/platform=iOS Simulator' ARCHS="$(uname -m)" -derivedDataPath Build build
done
python3 - <<'PY'
import hashlib
import json
from pathlib import Path

products = Path("Build/Build/Products")
manifest = json.loads((products / "Debug-iphonesimulator/Packaging.app/InspectorEvidence.json").read_text())
assert [entry["file"] for entry in manifest["entries"]] == ["Packaging/App.swift", "Packaging/Label.swift"]
for entry in manifest["entries"]:
    source = Path("App") / Path(entry["file"]).name
    lines = source.read_text().splitlines()[entry["startLine"] - 1:entry["endLine"]]
    assert entry["fileSHA256"] == hashlib.sha256(source.read_bytes()).hexdigest()
    assert entry["evidence"] == "\n".join(lines)
    assert entry["fingerprint"] == hashlib.sha256(entry["evidence"].encode()).hexdigest()
assert manifest["entries"][1]["endLine"] - manifest["entries"][1]["startLine"] == 2
assert not (products / "Release-iphonesimulator/Packaging.app/InspectorEvidence.json").exists()
print("Verified sandboxed packaging, exact single/multiline source evidence, and Release exclusion.")
PY
