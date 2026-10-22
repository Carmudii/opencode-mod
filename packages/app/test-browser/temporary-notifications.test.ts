import { afterEach, expect, test } from "bun:test"
import { createRequire } from "node:module"
import { createComponent, onCleanup } from "solid-js"
import { render } from "solid-js/web"
import type { Platform } from "@/runtime/platform/platform"

const require = createRequire(import.meta.url)

const solid = createRequire(require.resolve("vite-plugin-solid"))

const { transformSync } = solid("@babel/core")

// Exercise the real provider and renderer with the app's existing Solid compilation presets.
Bun.plugin({
  name: "temporary-notifications-solid-context",
  setup(build) {
    build.onLoad(
      {
        filter:
          /[\\/](?:feedback[\\/]toast[\\/]toast|notifications[\\/]toast|attachments[\\/]uploads|context[\\/]helper)\.tsx$/,
      },
      async (args) => ({
        contents: transformSync(await Bun.file(args.path).text(), {
          filename: args.path,
          presets: [solid.resolve("babel-preset-solid"), solid.resolve("@babel/preset-typescript")],
        }).code,
        loader: "js",
      }),
    )
  },
})

const sonner = await import(import.meta.resolve("solid-sonner", import.meta.resolve("@opencode/ui/package.json")))

const { PlatformProvider } = await import("@/runtime/platform/platform")

const { NotificationProvider, ToastRegion, useToast, useDismissToast } = await import("@/shell/notifications/toast")

const { useUploads } = await import("@/composer/attachments/uploads")

const { useShowToast, useToaster, toaster } = await import("@opencode/ui/toast")

const cleanups: Array<() => void> = []

afterEach(() => {
  cleanups.splice(0).forEach((dispose) => dispose())
  toaster.dismiss()
})

function fixture(temporary: boolean) {
  const platform: Platform = {
    platform: "web",
    temporary,
    openExternal() {},
    restart: async () => {},
    notify: async () => {},
  }

  const host = document.createElement("div")
  document.body.append(host)
  let showToast!: ReturnType<typeof useToast>
  let showUiToast!: ReturnType<typeof useShowToast>
  let dismiss!: ReturnType<typeof useDismissToast>
  let uploads!: ReturnType<typeof useUploads>
  let custom!: ReturnType<typeof useToaster>
  let ended = false

  const unmount = render(
    () =>
      createComponent(PlatformProvider, {
        value: platform,
        get children() {
          return createComponent(NotificationProvider, {
            get children() {
              showToast = useToast()
              showUiToast = useShowToast()
              dismiss = useDismissToast()
              uploads = useUploads()
              custom = useToaster()

              return createComponent(ToastRegion, {})
            },
          })
        },
      }),
    host,
  )

  const dispose = () => {
    if (ended) return
    ended = true
    unmount()
    host.remove()
  }

  cleanups.push(dispose)

  return { host, showToast, showUiToast, dismiss, uploads, custom, dispose }
}

test("private toast callbacks never enter normal history and become inert after their owner closes", async () => {
  const normal = fixture(false)
  const privateScope = fixture(true)
  const normalId = normal.showToast({ title: "normal toast", persistent: true })
  const privateId = privateScope.showToast({ title: "private toast canary", persistent: true })
  expect(privateScope.host.textContent).toContain("private toast canary")
  expect(JSON.stringify(sonner.toast.getHistory())).not.toContain("private toast canary")
  expect(document.querySelector("[data-sonner-toaster]")?.textContent).not.toContain("private toast canary")

  privateScope.dismiss(privateId)
  expect(privateScope.host.textContent).not.toContain("private toast canary")
  expect(sonner.toast.getToasts().map((entry: { id: number }) => entry.id)).toContain(normalId)
  privateScope.showUiToast({ title: "private GUI canary", persistent: true })
  expect(privateScope.host.textContent).toContain("private GUI canary")
  expect(JSON.stringify(sonner.toast.getHistory())).not.toContain("private GUI canary")

  const gate = Promise.withResolvers<void>()
  const late = gate.promise.then(() => privateScope.showToast({ title: "private late canary" }))
  privateScope.dispose()
  gate.resolve()
  expect(await late).toBe(0)
  expect(privateScope.showUiToast("private late GUI canary")).toBe(0)
  expect(document.body.textContent).not.toContain("private late canary")
  expect(JSON.stringify(sonner.toast.getHistory())).not.toContain("private late canary")
  expect(normal.showToast("normal after private")).not.toBe(0)
})

test("private custom toast content is owned by the local region and disposed with it", () => {
  const privateScope = fixture(true)
  let disposed = 0

  const id = privateScope.custom.show(
    () => {
      onCleanup(() => disposed++)

      return "private custom canary"
    },
    { persistent: true },
  )

  expect(privateScope.host.textContent).toContain("private custom canary")
  expect(sonner.toast.getHistory().map((entry: { id: number }) => entry.id)).not.toContain(id)

  privateScope.dispose()
  expect(disposed).toBe(1)
  expect(document.body.textContent).not.toContain("private custom canary")
  expect(privateScope.custom.show(() => "late custom canary")).toBe(0)
})

test("closing private uploads aborts and erases only that scope and rejects late work", async () => {
  const normal = fixture(false)
  const privateScope = fixture(true)
  const normalGate = Promise.withResolvers<string>()
  const privateGate = Promise.withResolvers<string>()
  let normalSignal!: AbortSignal
  let privateSignal!: AbortSignal
  let progress!: (loaded: number) => void

  const normalWork = normal.uploads.track(
    { id: "normal", filename: "normal.txt", mime: "text/plain", size: 10 },
    (_, signal) => {
      normalSignal = signal

      return normalGate.promise
    },
  )

  const privateWork = privateScope.uploads.track(
    { id: "private", filename: "private canary.txt", mime: "text/plain", size: 10 },
    (report, signal) => {
      progress = report
      privateSignal = signal

      return privateGate.promise
    },
  )

  try {
    expect(normal.uploads.items().map((item) => item.filename)).toEqual(["normal.txt"])
    expect(privateScope.uploads.items().map((item) => item.filename)).toEqual(["private canary.txt"])
    privateScope.dispose()
    expect(privateSignal.aborted).toBe(true)
    expect(normalSignal.aborted).toBe(false)
    expect(privateScope.uploads.items()).toEqual([])
    progress(10)
    privateGate.resolve("private server path")
    expect(await privateWork).toBeUndefined()
    expect(privateScope.uploads.items()).toEqual([])
    expect(normal.uploads.items()).toHaveLength(1)

    let started = false
    expect(
      await privateScope.uploads.track(
        { id: "late", filename: "late private.txt", mime: "text/plain", size: 1 },
        async () => {
          started = true

          return "late private path"
        },
      ),
    ).toBeUndefined()
    expect(started).toBe(false)
    normalGate.resolve("normal server path")
    expect(await normalWork).toBe("normal server path")
    expect(normal.uploads.items()).toEqual([])
  } finally {
    normalGate.resolve("normal server path")
    privateGate.resolve("private server path")
    await Promise.all([normalWork, privateWork])
  }
})
