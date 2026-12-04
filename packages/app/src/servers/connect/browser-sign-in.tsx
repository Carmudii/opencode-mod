import { Button } from "@opencode/ui/button"
import { createEffect, createMemo, createSignal, onCleanup, Show } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { basePath, withBasePath } from "@/runtime/platform/base-path"
import { browserSignInChannel, browserSignInPath, openBrowserSignIn } from "@/runtime/platform/browser-sign-in"
import { requiresBrowserSignIn } from "@/runtime/server/health-machine"
import { ServerConnection } from "@/runtime/server/registry"
import { useGlobal } from "@/runtime/server/runtime"

export function BrowserSignInNotice() {
  const global = useGlobal()
  const language = useLanguage()
  const origin = location.origin + basePath

  const server = createMemo(() =>
    global.servers.list().find((conn) => conn.type === "http" && conn.http.url === origin),
  )

  const health = () => {
    const conn = server()

    return conn && global.servers.health[ServerConnection.key(conn)]
  }

  const challenged = () => {
    const conn = server()

    return !!conn && requiresBrowserSignIn(conn, health())
  }

  const [blocked, setBlocked] = createSignal(false)
  const [waiting, setWaiting] = createSignal(false)
  let popup: Window | undefined
  let attempted = false
  let disposed = false

  const channel = browserSignInChannel((message) => {
    const conn = server()

    if (message !== "check" || !conn) return
    void global.servers.retry(ServerConnection.key(conn)).then(() => {
      if (!disposed) setWaiting(true)
    })
  })

  createEffect(() => {
    if (!waiting() || health()?.type !== "healthy") return
    channel.send("verified")
    setWaiting(false)
  })
  createEffect(() => {
    if (challenged()) return
    setBlocked(false)
    attempted = false
    popup = undefined
  })

  const focus = () => {
    const conn = server()

    if (attempted && conn && challenged()) void global.servers.retry(ServerConnection.key(conn))
  }

  window.addEventListener("focus", focus)
  onCleanup(() => {
    disposed = true
    channel.close()
    window.removeEventListener("focus", focus)
  })

  return (
    <Show when={challenged()}>
      <div class="flex shrink-0 items-center justify-between gap-3 border-b border-v2-border-border-base px-4 py-2">
        <span role="status" class="text-13-regular text-v2-text-text-base">
          {language.t(blocked() ? "provider.connect.oauth.browserFailed" : "server.status.authentication")}
        </span>
        <Show
          when={blocked()}
          fallback={
            <Button
              variant="neutral"
              size="normal"
              onClick={() => {
                attempted = true
                popup = openBrowserSignIn(popup)
                setBlocked(!popup)
              }}
            >
              {language.t("session.error.signedOut.signIn")}
            </Button>
          }
        >
          <a href={browserSignInPath} target="_blank" rel="noopener noreferrer" class="text-13-medium underline">
            {language.t("provider.connect.oauth.openBrowser")}
          </a>
        </Show>
      </div>
    </Show>
  )
}

/** This network-only document never mounts a second workspace. The original confirms with its own credentials. */
export function BrowserSignInReturn() {
  const language = useLanguage()
  const [verified, setVerified] = createSignal(false)

  const channel = browserSignInChannel((message) => {
    if (message !== "verified") return
    setVerified(true)
    window.close()
  })

  const check = () => channel.send("check")
  onCleanup(channel.close)
  check()

  return (
    <main class="flex h-full flex-col items-center justify-center gap-3 px-4">
      <span role="status">{language.t(verified() ? "mcp.status.connected" : "provider.connect.console.waiting")}</span>
      <Show when={!verified()}>
        <Button onClick={check}>{language.t("common.retry")}</Button>
      </Show>
      <a href={withBasePath("/")} class="text-13-medium underline">
        {language.t("home.title")}
      </a>
      <Button onClick={() => window.close()}>{language.t("common.closeTab")}</Button>
    </main>
  )
}
