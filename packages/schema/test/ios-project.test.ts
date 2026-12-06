import { expect, test } from "bun:test"
import { Schema } from "effect"
import { IosProject } from "../src/ios-project.js"

test("simulator SDK status describes the installed app independently of build output", () => {
  const command = { action: "inspectorStatus", udid: "00000000-0000-4000-8000-000000000001" } as const
  expect(Schema.decodeUnknownSync(IosProject.Command)(command)).toEqual(command)

  const output = Schema.decodeUnknownSync(IosProject.Output)
  const profile = { project: "Demo.xcworkspace", scheme: "Demo Dev", bundleId: "dev.example.demo" }
  for (const state of ["app-missing", "sdk-missing", "installed", "active", "unknown"] as const) {
    const result = { log: "", inspector: { ...profile, state } }
    expect(output(result)).toEqual(result)
  }
  expect(output({ log: "", inspector: profile })).toEqual({ log: "", inspector: profile })
  const active = { ...profile, state: "active", buildId: "build-1", runtimeSessionId: "run-1", targetFPS: 60 } as const
  expect(output({ log: "", inspector: active }).inspector).toEqual(active)
  expect(() => output({ log: "", inspector: { ...active, targetFPS: 50 } })).toThrow()
  expect(output({ log: "" })).toEqual({ log: "" })
  expect(() => output({ log: "", inspector: { ...profile, state: "streaming" } })).toThrow()
})

test("SDK build choice survives the lifecycle command and registration round trips", () => {
  const project = "Demo.xcworkspace",
    scheme = "Dev",
    udid = "00000000-0000-4000-8000-000000000001"
  for (const action of ["build", "install", "relaunch"] as const) {
    for (const inspect of [true, false]) {
      const command = { action, project, scheme, udid, inspect }
      expect(Schema.decodeUnknownSync(IosProject.Command)(command)).toEqual(command)
    }
  }
  const value = { log: "", inspector: { project, scheme, bundleId: "app.demo", sdk: false } }
  expect(Schema.decodeUnknownSync(IosProject.Output)(value)).toEqual(value)
})
