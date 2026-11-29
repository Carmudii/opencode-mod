#!/bin/bash
# App target Run Script phase. Inputs: this script, generator, annotated Swift files.
set -eu
output=${SCRIPT_OUTPUT_FILE_0:?Declare the InspectorEvidence.json app bundle output}
[[ $(basename "$output") == InspectorEvidence.json ]]
if [[ ${PLATFORM_NAME:-} != iphonesimulator || " ${SWIFT_ACTIVE_COMPILATION_CONDITIONS:-} " != *" DEBUG "* ]]; then
    rm -f "$output"
    exit 0
fi
generator=${SCRIPT_INPUT_FILE_1:?Declare package_evidence.py as input 1}
sources=()
for ((i=2; i<SCRIPT_INPUT_FILE_COUNT; i++)); do
    variable="SCRIPT_INPUT_FILE_$i"
    sources+=("${!variable}")
done
temporary=$(mktemp -d)
trap 'rm -f "$temporary/InspectorEvidence.json"; rmdir "$temporary"' EXIT
/usr/bin/python3 "$generator" --module "$PRODUCT_MODULE_NAME" --output "$temporary/InspectorEvidence.json" "${sources[@]}"
cat "$temporary/InspectorEvidence.json" > "$output"
