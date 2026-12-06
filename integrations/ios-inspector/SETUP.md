# Set up OpenCodeInspector for an iOS app

Use OpenCodeInspector to see UIKit classes such as `UIButton` and your app’s own subclasses in **Inspect 2D**. This guide uses Growin’ Dev as an example. You’ll need Xcode, an iOS simulator, and an app project you can build.

## 1. Link the package to your app target

Copy the entire [ios-inspector directory](.) into your app repository, for example at `Vendor/ios-inspector`. In Xcode, choose **File → Add Package Dependencies → Add Local** and select the directory containing `Package.swift`. Link the **OpenCodeInspector** library to the app target you intend to install. For Growin’ Dev, check that the target’s bundle identifier is `com.mandirisekuritas.growin.dev`.

## 2. Package the build manifest

In the same target, open **Build Phases** and add a **Run Script** phase after **Copy Bundle Resources**. Clear **Based on dependency analysis** so each build gets a fresh build ID. Enter this command in the script editor.

```sh
/bin/bash "$SCRIPT_INPUT_FILE_0"
```

Under **Input Files**, add the following entries in order. Adjust the paths if your `Vendor` directory is outside `$(SRCROOT)`.

1. `$(SRCROOT)/Vendor/ios-inspector/Tools/package_xcode.sh`
2. `$(SRCROOT)/Vendor/ios-inspector/Tools/package_evidence.py`
3. The path to at least one Swift source file in the app target. Add each file as a separate entry. To include a source snippet in the manifest, mark the declaration with `// inspector-evidence`. These annotations are optional for view hierarchy capture.

Under **Output Files**, add one entry.

```text
$(TARGET_BUILD_DIR)/$(UNLOCALIZED_RESOURCES_FOLDER_PATH)/InspectorEvidence.json
```

Leave the phase enabled for all configurations. The script generates the manifest for simulator builds whose **Active Compilation Conditions** include `DEBUG`. For other builds, it removes any stale manifest.

## 3. Start the listener after the window appears

For a UIKit app with a `SceneDelegate`, add the following import to the file that owns the window.

```swift
#if DEBUG && targetEnvironment(simulator)
import OpenCodeInspector
#endif
```

Add this property and method inside `SceneDelegate`. The property keeps the listener alive while the scene is in use.

```swift
#if DEBUG && targetEnvironment(simulator)
private var inspector: InspectorRefresh?

@MainActor
private func startInspectorIfNeeded() {
    guard inspector == nil,
          ProcessInfo.processInfo.arguments.contains("--export-inspector"),
          let scene = window?.windowScene else { return }

    do {
        inspector = try InspectorRefresh(
            windows: { [weak scene] in scene?.windows ?? [] },
            enableViewHierarchy: true,
            onError: { print("OpenCodeInspector:", $0) }
        )
    } catch {
        print("Could not start OpenCodeInspector:", error)
    }
}
#endif
```

For a 60 Hz paired-frame target in this Debug app, add `inspectionFrameRate: .fps60,`
between `enableViewHierarchy` and `onError` above. The default is 30 Hz. After
rebuilding and relaunching, verify `refresh.inspectionFrameTargetFPS` in the current
launch’s `view-scene-info.json`. The value records configuration, even while a scene
is ineligible for capture.

Call the method after presenting the window, for example immediately after your existing `makeKeyAndVisible()` call. If an `AppDelegate` or coordinator owns the window, retain the listener there and adapt the `windowScene` lookup accordingly.

```swift
#if DEBUG && targetEnvironment(simulator)
startInspectorIfNeeded()
#endif
```

## 4. Build, relaunch, and verify the hierarchy

1. Build the app target in **Debug** for an iOS simulator and install the new build.
2. In OpenCode, open **iOS Simulator → Tools → Project and build**. Select the same project, scheme, and simulator, select **Build with Inspector SDK** for a registered scheme (or **Enable inspector on relaunch** for a manually integrated app), then choose **Relaunch**. If you launch from Xcode, enable `--export-inspector` under **Edit Scheme → Run → Arguments → Arguments Passed On Launch** and run the app again.
3. Bring the app to the foreground and open **Inspect 2D**. The tree may initially show **Accessibility hierarchy**. When the label changes to **UIKit view hierarchy**, select a view and check its class name in **Properties**. **Live** can also pick from UIKit geometry paired with the displayed image while the app scrolls. To enable this after upgrading the SDK, rebuild and reinstall the Debug app with the packaged manifest and relaunch it as above. Unsupported apps or scenes use the accessibility hierarchy.

For a registered scheme, **Build**, **Install** and **Relaunch** use the host profile’s SDK default. With `sdk: false`, all three build the plain app. With `sdk: true` or the field omitted, all three build the instrumented app. You can override that default with **Build with Inspector SDK** in the dashboard or with `inspect: true` or `inspect: false` in the `ios_project` command. **Relaunch** passes `--export-inspector` only when the instrumented build is selected.

The **Inspector SDK**
status reflects the app installed on the selected simulator, including installs
made outside OpenCode. **Active** means that the current app started the SDK.
**Receiving frames** appears when the dashboard decodes fresh frames from that
build and running instance. **Target 60 fps** shows the app’s configured rate.

### If Inspect still shows XCTest elements

For an instrumented build, run these commands on the Mac hosting the simulator to check the installed app. A plain build is expected to have no Inspector manifest. If multiple simulators are running, replace `booted` with the UDID selected in OpenCode. For a different app, substitute its bundle identifier.

```sh
bundle_id=com.mandirisekuritas.growin.dev
app=$(xcrun simctl get_app_container booted "$bundle_id" app) &&
    ls -l "$app/InspectorEvidence.json"
data=$(xcrun simctl get_app_container booted "$bundle_id" data) &&
    ls -l "$data/Library/Caches/OpenCodeInspector/v1.json"
```

- **Missing manifest.** Check the app target, build phase order, input and output paths, and the `DEBUG` compilation condition. Rebuild and reinstall the app.
- **Manifest present, but missing `v1.json`.** Check that the launch argument is enabled and that the listener starts after the window appears. Look for `OpenCodeInspector` messages in the Xcode console.
- **Both files exist, but Inspect still shows Accessibility hierarchy.** Check that the app is in the foreground on the selected simulator, that the scene retains the listener, and that `enableViewHierarchy` is `true`. Reopen Inspect 2D for a fresh capture. Cache files can survive an earlier launch. The **UIKit view hierarchy** label confirms that the current capture succeeded.

For paired Live support, check that the current launch’s `view-scene-info.json` in the same directory has `refresh.inspectionFrame` set to `true`. A supported foreground scene publishes `inspection-latest.json` while the viewer holds a lease.

See the [SDK documentation](README.md) for source mapping, SwiftUI capture, and data formats.
