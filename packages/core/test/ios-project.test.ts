import { test, expect } from "bun:test"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdtemp, mkdir, symlink, writeFile, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { runProject, runtimeProcess } from "../src/ios-project"
import type { IosProject } from "@opencode/schema/ios-project"

test("scheme discovery rejects traversal, absolute paths and external project symlinks", async () => {
  const base = await mkdtemp(join(tmpdir(), "ios-project-test-"))
  try {
    const root = join(base, "workspace")
    const external = join(base, "External.xcodeproj")
    await mkdir(root)
    await mkdir(external)
    await symlink(external, join(root, "Link.xcodeproj"), "dir")
    for (const project of ["../External.xcodeproj", external, "Link.xcodeproj"]) {
      await expect(runProject(root, { action: "schemes", project }, new AbortController().signal)).rejects.toThrow(
        /workspace|relative/,
      )
    }
    const controller = new AbortController()
    controller.abort()
    await expect(runProject(root, { action: "discover" }, controller.signal)).rejects.toThrow()
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test("runtime log identity requires exactly one running job for the exact bundle", () => {
  const live = "42\t0\tUIKitApplication:org.example.App[a][rb-legacy]"
  const other = "33\t0\tUIKitApplication:org.example.App.Other[b][rb-legacy]"
  const stopped = "-\t0\tUIKitApplication:org.example.App[c][rb-legacy]"
  expect(runtimeProcess([other, stopped, live].join("\n"), "org.example.App").pid).toBe("42")
  expect(() => runtimeProcess([other, stopped].join("\n"), "org.example.App")).toThrow(/one live/)
  expect(() => runtimeProcess(live + "\n" + live.replace("42", "41"), "org.example.App")).toThrow(/one live/)
})

const udid = process.env.IOS_PROJECT_TEST_UDID
test.skipIf(!udid)(
  "real Xcode project discovers, boots, tests, builds, installs, relaunches and reports compiler errors",
  async () => {
    if (!udid) throw Error("Supply a dedicated shutdown simulator")
    const root = await mkdtemp(join(tmpdir(), "ios-project-demo-"))
    const run = (command: IosProject.Command) => runProject(root, command, new AbortController().signal)
    const project = "Lifecycle.xcodeproj",
      scheme = "Lifecycle"
    const bundle = "org.opencode.Lifecycle.t" + crypto.randomUUID().replaceAll("-", "")
    let ownedBoot = false
    try {
      await mkdir(join(root, "App"))
      await mkdir(join(root, "Tests"))
      await writeFile(
        join(root, "App", "Demo.swift"),
        `import UIKit
@main final class Demo: UIResponder, UIApplicationDelegate {
  var window: UIWindow?
  func application(_ application: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
    let window = UIWindow(frame: UIScreen.main.bounds)
    self.window = window
    let root = UIViewController()
    window.rootViewController = root
    window.makeKeyAndVisible()
    let child = UILabel()
    child.text = "Runtime log fixture"
    child.translatesAutoresizingMaskIntoConstraints = false
    root.view.addSubview(child)
    let a = child.widthAnchor.constraint(equalToConstant: 20)
    let b = child.widthAnchor.constraint(equalToConstant: 40)
    a.identifier = "RuntimeLogFixtureWidth20"
    b.identifier = "RuntimeLogFixtureWidth40"
    NSLayoutConstraint.activate([child.centerXAnchor.constraint(equalTo: root.view.centerXAnchor),
      child.centerYAnchor.constraint(equalTo: root.view.centerYAnchor), a, b])
    window.layoutIfNeeded()
    return true
  }
}`,
      )
      await writeFile(
        join(root, "Tests", "DemoTests.swift"),
        `import XCTest\nfinal class DemoTests:XCTestCase {func testHostBundle(){ XCTAssertEqual(Bundle.main.bundleIdentifier, "${bundle}") }}`,
      )
      await writeFile(
        join(root, "project.yml"),
        `name: Lifecycle
settings:
  IPHONEOS_DEPLOYMENT_TARGET: "18.0"
  GENERATE_INFOPLIST_FILE: YES
targets:
  Lifecycle:
    type: application
    platform: iOS
    sources: [App]
    settings:
      PRODUCT_BUNDLE_IDENTIFIER: ${bundle}
  DemoTests:
    type: bundle.unit-test
    platform: iOS
    sources: [Tests]
    settings:
      PRODUCT_BUNDLE_IDENTIFIER: ${bundle}.tests
    dependencies:
      - target: Lifecycle
schemes:
  Lifecycle:
    build:
      targets:
        Lifecycle: all
    test:
      targets: [DemoTests]
`,
      )
      execFileSync("xcodegen", ["generate"], { cwd: root })
      const workspace = "Lifecycle.xcworkspace"
      await mkdir(join(root, workspace))
      await writeFile(
        join(root, workspace, "contents.xcworkspacedata"),
        '<Workspace version="1.0"><FileRef location="group:Lifecycle.xcodeproj"/></Workspace>',
      )
      const catalog = await run({ action: "discover" })
      expect(catalog.projects).toEqual([project, workspace])
      expect(catalog.devices?.find((d) => d.udid === udid)?.state).toBe("Shutdown")
      expect((await run({ action: "schemes", project })).schemes).toContain(scheme)
      expect((await run({ action: "schemes", project: workspace })).schemes).toContain(scheme)
      ownedBoot = true
      await run({ action: "boot", udid })
      const selected = { project: workspace, scheme, udid }
      await expect(run({ ...selected, action: "build", scheme: "Missing" })).rejects.toThrow(/scheme listed/)
      expect((await run({ ...selected, action: "build" })).log).toContain("BUILD SUCCEEDED")
      const warm = await run({ ...selected, action: "build" })
      expect(warm.log).toContain("BUILD SUCCEEDED")
      expect(warm.log).not.toMatch(/^(?:SwiftCompile|Ld) /m)
      expect((await run({ ...selected, action: "test" })).log).toContain("TEST SUCCEEDED")
      expect((await run({ ...selected, action: "install" })).bundleId).toBe(bundle)
      const launched = await run({ ...selected, action: "relaunch" })
      expect(launched.log).toContain(bundle + ":")
      // UIKit on iOS 18.6 can suppress conflict logging outside Xcode.
      // Enable it only for this fixture process before reading its log through the normal command.
      const diagnosticLaunch = execFileSync(
        "/usr/bin/xcrun",
        [
          "simctl",
          "launch",
          "--terminate-running-process",
          udid,
          bundle,
          "-_UIConstraintBasedLayoutLogUnsatisfiable",
          "YES",
        ],
        { encoding: "utf8", timeout: 20000 },
      ).trim()
      const pid = diagnosticLaunch.slice(diagnosticLaunch.lastIndexOf(": ") + 2)
      expect(pid).toMatch(/^\d+$/)
      const read = () => run({ action: "runtimeLogs", udid, bundleId: bundle })
      let evidence = await read()
      const deadline = Date.now() + 30000
      while (!evidence.log.includes("RuntimeLogFixtureWidth20") && Date.now() < deadline) {
        await Bun.sleep(500)
        evidence = await read()
      }
      expect(evidence.log).toContain("Unable to simultaneously satisfy constraints")
      expect(evidence.log).toContain("RuntimeLogFixtureWidth20")
      expect(new Set(Array.from(evidence.log.matchAll(/ Lifecycle\[(\d+):/g), (match) => match[1]))).toEqual(
        new Set([pid]),
      )
      expect(evidence.log.length).toBeLessThan(25000)
      await expect(run({ action: "runtimeLogs", udid, bundleId: bundle + ".Other" })).rejects.toThrow(/one live/)
      await writeFile(join(root, "App", "Demo.swift"), '#error("Lifecycle diagnostic")')
      await expect(run({ ...selected, action: "build" })).rejects.toThrow(/Lifecycle diagnostic/)
    } finally {
      try {
        if (ownedBoot) await run({ action: "shutdown", udid })
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    }
  },
  1200000,
)

// Opt-in acceptance for the instrumented Demo scheme. Leave the running app available for source-mapping clients.
const inspectorRoot = process.env.IOS_PROJECT_INSPECTOR_FIXTURE
const inspectorDevice = process.env.IOS_PROJECT_INSPECTOR_UDID
test.skipIf(!inspectorRoot || !inspectorDevice)(
  "instrumented Xcode app exports a real snapshot only on opted-in relaunch",
  async () => {
    if (!inspectorRoot || !inspectorDevice) throw Error("Supply fixture workspace and dedicated simulator")
    const run = (command: IosProject.Command) => runProject(inspectorRoot, command, new AbortController().signal)
    const selected = { project: "InspectorLifecycle.xcodeproj", scheme: "Demo", udid: inspectorDevice }
    await run({ action: "boot", udid: inspectorDevice })
    expect((await run({ action: "test", ...selected })).log).toContain("TEST SUCCEEDED")
    const bundle = "org.opencode.lifecycle.InspectorDemo"
    function snapshot() {
      const result = spawnSync("/usr/bin/xcrun", ["simctl", "get_app_container", inspectorDevice!, bundle, "data"], {
        encoding: "utf8",
        timeout: 20000,
      })
      if (result.error) throw result.error
      if (result.status !== 0) return
      return Bun.file(join(result.stdout.trim(), "Library/Caches/OpenCodeInspector/v1.json"))
    }
    const old = snapshot()
    const prior = old && (await old.exists()) ? await old.text() : undefined
    const plain = await run({ action: "relaunch", ...selected })
    expect(plain.bundleId).toBe(bundle)
    const normal = snapshot()
    expect(normal).toBeDefined()
    expect(normal && (await normal.exists()) ? await normal.text() : undefined).toBe(prior)
    const opted = await run({ action: "relaunch", ...selected, inspect: true })
    expect(opted.log).toContain("org.opencode.lifecycle.InspectorDemo:")
    const file = snapshot()
    if (!file) throw Error("Relaunched app has no data container")
    const deadline = Date.now() + 30000
    while (!(await file.exists()) || (await file.text()) === prior) {
      if (Date.now() >= deadline) throw Error("Inspector did not publish a fresh snapshot")
      await Bun.sleep(100)
    }
    const data = await file.json()
    expect(data.build.id).toBeString()
    expect(data.graphVersion).toBe(2)
    expect(data.bundleId).toBe(plain.bundleId)
    expect(data.nodes.some((n: { identifier?: string }) => n.identifier === "demo.badge")).toBe(true)
  },
  1200000,
)
