"""Create a disposable, instrumented Xcode project for simulator lifecycle acceptance."""
from pathlib import Path
import shutil
import subprocess
import tempfile

sdk = Path(__file__).resolve().parents[4] / "integrations/ios-inspector"
root = Path(tempfile.mkdtemp(prefix="opencode-inspector-xcode-")).resolve()
try:
    (root / "InspectorSDK").mkdir()
    shutil.copy2(sdk / "Package.swift", root / "InspectorSDK")
    shutil.copytree(sdk / "Sources", root / "InspectorSDK/Sources")
    (root / "Demo").mkdir()
    shutil.copy2(Path(__file__).with_name("ios-inspector") / "Demo.swift", root / "Demo/Demo.swift")
    shutil.copytree(sdk / "Tools", root / "InspectorSDK/Tools")
    (root / "Tests").mkdir()
    (root / "Tests/DemoTests.swift").write_text('''import XCTest
final class DemoTests: XCTestCase {func testHostBundle(){XCTAssertEqual(Bundle.main.bundleIdentifier, "org.opencode.lifecycle.InspectorDemo")}}
''')
    (root / "project.yml").write_text('''name: InspectorLifecycle
settings:
  IPHONEOS_DEPLOYMENT_TARGET: "18.0"
  GENERATE_INFOPLIST_FILE: YES
packages:
  OpenCodeInspector:
    path: InspectorSDK
targets:
  Demo:
    type: application
    platform: iOS
    sources: [Demo]
    settings:
      PRODUCT_BUNDLE_IDENTIFIER: org.opencode.lifecycle.InspectorDemo
      PRODUCT_MODULE_NAME: Demo
      ENABLE_USER_SCRIPT_SANDBOXING: YES
      INFOPLIST_KEY_UILaunchScreen_Generation: YES
    dependencies:
      - package: OpenCodeInspector
    postBuildScripts:
      - name: Generate inspector evidence from compiler input
        basedOnDependencyAnalysis: false
        script: /bin/bash "$SCRIPT_INPUT_FILE_0"
        inputFiles:
          - $(SRCROOT)/InspectorSDK/Tools/package_xcode.sh
          - $(SRCROOT)/InspectorSDK/Tools/package_evidence.py
          - $(SRCROOT)/Demo/Demo.swift
        outputFiles:
          - $(TARGET_BUILD_DIR)/$(UNLOCALIZED_RESOURCES_FOLDER_PATH)/InspectorEvidence.json
  DemoTests:
    type: bundle.unit-test
    platform: iOS
    sources: [Tests]
    settings:
      PRODUCT_BUNDLE_IDENTIFIER: org.opencode.lifecycle.InspectorDemo.tests
    dependencies:
      - target: Demo
schemes:
  Demo:
    build:
      targets:
        Demo: all
    test:
      targets: [DemoTests]
''')
    subprocess.run(["xcodegen", "generate"], cwd=root, check=True, stdout=subprocess.DEVNULL)
except Exception:
    shutil.rmtree(root)
    raise
print(root)
