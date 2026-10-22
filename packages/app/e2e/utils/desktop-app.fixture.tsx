import { Router } from "@solidjs/router"
import { render } from "solid-js/web"
import { AppBaseProviders, AppInterface } from "../../src/app"
import { PlatformProvider, type Platform } from "../../src/runtime/platform/platform"
import { createWebPlatform } from "../../src/runtime/platform/web"
import { ServerConnection } from "../../src/runtime/server/registry"

export type DesktopAppInput = { server: string; os: "linux" | "windows" | "macos" }

/** The real desktop shell with browser history, served at the route under test by installDesktopApp. */
export function mount(input: DesktopAppInput) {
  const root = document.getElementById("root")

  if (!root) throw new Error("Missing fixture root")
  const server: ServerConnection.Http = { type: "http", http: { url: input.server } }

  const platform: Platform = {
    ...createWebPlatform("test").platform,
    platform: "desktop",
    os: input.os,
    // The shared seed harness writes this window's store; each test has its own browser context.
    windowID: "browser",
    openDirectoryPickerDialog: async () => null,
  }

  render(
    () => (
      <PlatformProvider value={platform}>
        <AppBaseProviders locale="en">
          <AppInterface servers={[server]} canonicalLocalServer={ServerConnection.key(server)} router={Router} />
        </AppBaseProviders>
      </PlatformProvider>
    ),
    root,
  )
}
