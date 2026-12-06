import { expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { setTimeout as delay } from "node:timers/promises"
import { createHash } from "node:crypto"
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { Effect } from "effect"
import { effectiveProjectCommand, permissionFor, runProject } from "../src/ios-project"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { inspectorProduct, inspectorProfile } from "../src/ios-inspector-profile"

test("the host registration binds the exact workspace to its fixed executable", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "inspector-profile-")))
  try {
    const root = join(home, "project")
    const dir = join(
      home,
      "Library/Application Support/OpenCode/ios-inspector/projects",
      createHash("sha256").update(root).digest("hex"),
    )
    expect(await inspectorProfile(root, home)).toBeUndefined()
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const profile = {
      version: 1 as const,
      directory: root,
      project: "Demo.xcworkspace",
      scheme: "Demo",
      bundleId: "example.Demo",
    }
    await writeFile(join(dir, "profile.json"), JSON.stringify(profile))
    const builder = join(dir, "build")
    await writeFile(builder, "#!/bin/sh\n", { mode: 0o700 })
    expect(await inspectorProfile(root, home)).toEqual({ ...profile, builder })
    await chmod(builder, 0o777)
    await expect(inspectorProfile(root, home)).rejects.toThrow("builder")
    await writeFile(join(dir, "profile.json"), JSON.stringify({ ...profile, directory: home }))
    await expect(inspectorProfile(root, home)).rejects.toThrow("workspace")
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test("inspector product requires a contained app and its own valid evidence manifest", async () => {
  const out = await realpath(await mkdtemp(join(tmpdir(), "inspector-product-")))
  try {
    const app = join(out, "Demo.app")
    const receipt = join(out, "product.json")
    await mkdir(app)
    await writeFile(receipt, JSON.stringify({ app: "../Demo.app" }))
    await expect(inspectorProduct(out)).rejects.toThrow("product")
    await symlink(app, join(out, "Alias.app"))
    await writeFile(receipt, JSON.stringify({ app: "Alias.app" }))
    await expect(inspectorProduct(out)).rejects.toThrow("location")
    await writeFile(receipt, JSON.stringify({ app: "Demo.app" }))
    await expect(inspectorProduct(out)).rejects.toThrow()
    const evidence = join(app, "InspectorEvidence.json")
    await writeFile(evidence, JSON.stringify({ build: { id: "" }, entries: [] }))
    await expect(inspectorProduct(out)).rejects.toThrow("build id")
    await writeFile(evidence, JSON.stringify({ build: { id: "fixture" }, entries: [] }))
    expect(await inspectorProduct(out)).toBe(app)
  } finally {
    await rm(out, { recursive: true, force: true })
  }
})

test("only the registered relaunch defaults to the export permission; status without a registration skips the simulator", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "inspector-permission-")))
  const base = join(homedir(), "Library/Application Support/OpenCode/ios-inspector/projects")
  const dir = join(base, createHash("sha256").update(root).digest("hex"))
  const command = {
    action: "relaunch" as const,
    project: "Demo.xcodeproj",
    scheme: "Debug",
    udid: "01234567-1234-1234-1234-0123456789ab",
  }
  const signal = new AbortController().signal
  let registered = false
  try {
    expect(await runProject(root, { action: "inspectorStatus", udid: command.udid }, signal)).toEqual({ log: "" })
    expect(await Effect.runPromise(effectiveProjectCommand(root, command))).toMatchObject({ inspect: false })
    await mkdir(base, { recursive: true, mode: 0o700 })
    await mkdir(dir, { mode: 0o700 })
    registered = true
    await writeFile(
      join(dir, "profile.json"),
      JSON.stringify({
        version: 1,
        directory: root,
        project: command.project,
        scheme: command.scheme,
        bundleId: "example.Demo",
      }),
    )
    await writeFile(join(dir, "build"), "#!/bin/sh\nexit 1\n", { mode: 0o700 })
    for (const [input, expected] of [
      [command, true],
      [{ ...command, inspect: false }, false],
      [{ ...command, scheme: "Release" }, false],
      [{ ...command, project: "Other.xcodeproj" }, false],
    ] as const) {
      const effective = await Effect.runPromise(effectiveProjectCommand(root, input))
      expect(effective).toMatchObject({ inspect: expected })
      expect(JSON.parse(permissionFor(root, effective).resources[0]!).includes("--export-inspector")).toBe(expected)
    }
  } finally {
    if (registered) await rm(dir, { recursive: true, force: true })
    await rm(root, { recursive: true, force: true })
  }
})

test.skipIf(!process.env.IOS_PROJECT_PROFILE_BUILD_TEST)(
  "registered build validates an Xcode app, cleans failed output and cancels its helper",
  async () => {
    const root = execFileSync(
      "/usr/bin/env",
      ["python3", new URL("./fixture/ios-project.py", import.meta.url).pathname],
      { encoding: "utf8" },
    ).trim()
    const base = join(homedir(), "Library/Application Support/OpenCode/ios-inspector/projects")
    const dir = join(base, createHash("sha256").update(root).digest("hex"))
    const project = "InspectorLifecycle.xcodeproj",
      scheme = "Demo",
      bundleId = "org.opencode.lifecycle.InspectorDemo"
    const signal = new AbortController().signal
    const marker = join(root, ".profile-build-output")
    let registered = false
    let cache: string | undefined
    try {
      const catalog = await runProject(root, { action: "discover" }, signal)
      const udid = catalog.devices?.[0]?.udid
      if (!udid) throw new Error("A simulator device is required for the build destination")
      cache = join(
        homedir(),
        "Library/Caches/OpenCode/ios-project",
        createHash("sha256")
          .update(JSON.stringify([root, join(root, project), scheme, udid.toLowerCase()]))
          .digest("hex"),
      )
      await mkdir(base, { recursive: true, mode: 0o700 })
      await mkdir(dir, { mode: 0o700 })
      registered = true
      const profile = { version: 1, directory: root, project, scheme, bundleId }
      await writeFile(join(dir, "profile.json"), JSON.stringify(profile))
      const builder = join(dir, "build")
      const prelude = '#!/bin/sh\nset -eu\nprintf %s "$2" > .profile-build-output\n'
      await writeFile(
        builder,
        prelude +
          '/usr/bin/xcrun xcodebuild -project InspectorLifecycle.xcodeproj -scheme Demo -configuration Debug -sdk iphonesimulator -destination "platform=iOS Simulator,id=$1" -derivedDataPath "$2/dd" build\nprintf %s \'{"app":"dd/Build/Products/Debug-iphonesimulator/Demo.app"}\' > "$2/product.json"\n',
        { mode: 0o700 },
      )
      const command = { action: "build" as const, project, scheme, udid }
      expect((await runProject(root, command, signal)).bundleId).toBe(bundleId)
      const outputRemoved = async () => {
        const output = await readFile(marker, "utf8")
        expect(output.startsWith(cache + "/inspector-")).toBe(true)
        await expect(realpath(output)).rejects.toHaveProperty("code", "ENOENT")
        await rm(marker)
      }
      await outputRemoved()
      await writeFile(builder, prelude + "exit 8\n")
      await expect(runProject(root, command, signal)).rejects.toThrow("exited 8")
      await outputRemoved()
      const descriptor = join(root, ".temporary-descriptor")
      await writeFile(
        builder,
        prelude + "trap 'rm -f .temporary-descriptor; exit 143' TERM\ntouch .temporary-descriptor\nsleep 60\n",
      )
      const stop = new AbortController()
      const pending = runProject(root, command, stop.signal)
      try {
        for (let i = 0; i < 300 && !(await Bun.file(descriptor).exists()); i++) await delay(100)
        expect(await Bun.file(descriptor).exists()).toBe(true)
      } finally {
        stop.abort()
        await expect(pending).rejects.toHaveProperty("name", "AbortError")
      }
      expect(await Bun.file(descriptor).exists()).toBe(false)
      await outputRemoved()
    } finally {
      if (registered) await rm(dir, { recursive: true, force: true })
      if (cache) await rm(cache, { recursive: true, force: true })
      await rm(root, { recursive: true, force: true })
    }
  },
  180000,
)

test.skipIf(!process.env.IOS_PROJECT_PROFILE_BUILD_TEST)(
  "SDK-off enrollment builds the original Dev scheme and explicit opt-in selects the adapter",
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "profile-vanilla-")))
    const project = "Vanilla.xcodeproj",
      scheme = "Vanilla",
      bundleId = "org.opencode.fixture.Vanilla"
    const dir = join(
      homedir(),
      "Library/Application Support/OpenCode/ios-inspector/projects",
      createHash("sha256").update(root).digest("hex"),
    )
    const signal = new AbortController().signal
    let cache: string | undefined
    let enrolled = false
    try {
      await writeFile(
        join(root, "App.swift"),
        '#if !VANILLA_DEV\n#error("Expected original Dev configuration")\n#endif\nimport UIKit\n@main final class App: UIResponder, UIApplicationDelegate {}',
      )
      await writeFile(
        join(root, "project.yml"),
        JSON.stringify({
          name: scheme,
          configs: { Debug: "debug", Dev: "debug", Release: "release" },
          targets: {
            Vanilla: {
              type: "application",
              platform: "iOS",
              sources: ["App.swift"],
              settings: {
                base: {
                  GENERATE_INFOPLIST_FILE: "YES",
                  PRODUCT_BUNDLE_IDENTIFIER: bundleId,
                  IPHONEOS_DEPLOYMENT_TARGET: "18.0",
                },
                configs: { Dev: { SWIFT_ACTIVE_COMPILATION_CONDITIONS: "VANILLA_DEV" } },
              },
            },
          },
          schemes: { Vanilla: { build: { targets: { Vanilla: "all" } }, run: { config: "Dev" } } },
        }),
      )
      execFileSync("xcodegen", ["generate"], { cwd: root })
      const catalog = await runProject(root, { action: "discover" }, signal)
      const udid = catalog.devices?.[0]?.udid
      if (!udid) throw Error("A simulator build destination is required")
      cache = join(
        homedir(),
        "Library/Caches/OpenCode/ios-project",
        createHash("sha256")
          .update(JSON.stringify([root, join(root, project), scheme, udid.toLowerCase()]))
          .digest("hex"),
      )
      await mkdir(dir, { recursive: true, mode: 0o700 })
      enrolled = true
      await writeFile(
        join(dir, "profile.json"),
        JSON.stringify({ version: 1, directory: root, project, scheme, bundleId, sdk: false, configuration: "Dev" }),
      )
      await writeFile(join(dir, "build"), "#!/bin/sh\necho SDK_ADAPTER_CALLED >&2\nexit 9\n", { mode: 0o700 })
      const command = { action: "build" as const, project, scheme, udid }
      const result = await runProject(root, command, signal)
      expect(result.log).toContain("BUILD SUCCEEDED")
      const app = join(cache, "DerivedData/Build/Products/Dev-iphonesimulator/Vanilla.app")
      expect(await Bun.file(join(app, "Vanilla")).exists()).toBe(true)
      expect(await Bun.file(join(app, "InspectorEvidence.json")).exists()).toBe(false)
      await expect(runProject(root, { ...command, inspect: true }, signal)).rejects.toThrow("SDK_ADAPTER_CALLED")
      const profile = {
        version: 1,
        directory: root,
        project,
        scheme,
        bundleId,
        sdk: false,
        configuration: "Dev",
        plainBuilder: true,
      }
      await writeFile(join(dir, "profile.json"), JSON.stringify(profile))
      await expect(runProject(root, command, signal)).rejects.toThrow("build-plain")
      const plain = join(dir, "build-plain")
      // The plain adapter must publish its own product. Here it copies the already built fixture.
      await writeFile(
        plain,
        '#!/bin/sh\nset -eu\ncp -R "$SOURCE" "$2/Vanilla.app"\nprintf %s \'{"app":"Vanilla.app"}\' > "$2/product.json"\necho PLAIN_ADAPTER_CALLED\n'.replace(
          '"$SOURCE"',
          JSON.stringify(app),
        ),
        { mode: 0o700 },
      )
      expect((await runProject(root, command, signal)).log).toContain("PLAIN_ADAPTER_CALLED")
      await writeFile(join(app, "InspectorEvidence.json"), "{}")
      await expect(runProject(root, command, signal)).rejects.toThrow("Plain build unexpectedly contains")
      await expect(runProject(root, { ...command, inspect: true }, signal)).rejects.toThrow("SDK_ADAPTER_CALLED")
      const schemes = await runProject(root, { action: "schemes", project }, signal)
      expect(schemes.inspector?.sdk).toBe(false)
      for (const action of ["build", "install", "relaunch"] as const) {
        for (const choice of [undefined, false, true]) {
          const effective = await Effect.runPromise(
            effectiveProjectCommand(root, { ...command, action, ...(choice !== undefined && { inspect: choice }) }),
          )
          expect(effective).toMatchObject({ inspect: choice ?? false })
          const resource = JSON.parse(permissionFor(root, effective).resources[0]!)
          expect(resource.includes(action === "relaunch" ? "--export-inspector" : "--inspector-sdk")).toBe(
            choice ?? false,
          )
        }
      }
    } finally {
      if (enrolled) await rm(dir, { recursive: true, force: true })
      if (cache) await rm(cache, { recursive: true, force: true })
      await rm(root, { recursive: true, force: true })
    }
  },
  120000,
)
