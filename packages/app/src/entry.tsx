// @refresh reload

import "@/runtime/polyfills"
import { init } from "@sentry/solid"
import { render } from "solid-js/web"
import { onMount } from "solid-js"
import { MemoryRouter } from "@solidjs/router"
import { AppBaseProviders, AppInterface } from "@/app"
import { loadInitialLocale } from "@/runtime/i18n/language"
import { PlatformProvider } from "@/runtime/platform/platform"
import { createWebPlatform } from "@/runtime/platform/web"
import { isStandalone, PwaRoutePersistence, restorePwaRoute } from "@/runtime/platform/pwa"
import { KeyboardInsets } from "@/runtime/platform/keyboard"
import en from "@/runtime/i18n/en"
import zh from "@/runtime/i18n/zh"
import { authFromToken } from "@/runtime/server/api"
import pkg from "../package.json"
import { ServerConnection } from "@/runtime/server/registry"
import {
  leaveTemporaryWindow,
  receiveTemporaryWindow,
  retainTemporaryWindow,
  type TemporaryWindow,
} from "@/runtime/platform/temporary-window"
import { useLanguage } from "@/runtime/i18n/language"
import { useTabs } from "@/shell/tabs/tabs"
import { useToast } from "@/shell/notifications/toast"
import { isTemporarySessionActive, temporaryTelemetrySuppressed } from "@/runtime/platform/temporary-session"

const getLocale = () => {
  if (typeof navigator === "undefined") return "en" as const
  const languages = navigator.languages?.length ? navigator.languages : [navigator.language]

  for (const language of languages) {
    if (!language) continue

    if (language.toLowerCase().startsWith("zh")) return "zh" as const
  }

  return "en" as const
}

const getRootNotFoundError = () => {
  const key = "error.dev.rootNotFound" as const
  const locale = getLocale()

  return locale === "zh" ? (zh[key] ?? en[key]) : en[key]
}

const root = document.getElementById("root")

if (!(root instanceof HTMLElement) && import.meta.env.DEV) {
  throw new Error(getRootNotFoundError())
}

const clearAuthToken = () => {
  const params = new URLSearchParams(location.search)

  if (!params.has("auth_token")) return
  params.delete("auth_token")
  history.replaceState(null, "", location.pathname + (params.size ? `?${params}` : "") + location.hash)
}

const temporary = new URLSearchParams(location.search).get("temporary") === "1" || window.name === "opencode.temporary"

// The marker survives SPA navigation and refresh, without storing a session ID or credential.
if (temporary) window.name = "opencode.temporary"

const web = createWebPlatform(import.meta.env.VITE_OPENCODE_VERSION ?? pkg.version, { temporary })

web.platform.active = () => !isTemporarySessionActive()

if (!temporary && import.meta.env.PROD && "serviceWorker" in navigator) {
  window.addEventListener("load", () => void navigator.serviceWorker.register("/sw.js"), { once: true })
}

if (!temporary && import.meta.env.VITE_SENTRY_DSN) {
  init({
    beforeSend: (event) => (temporaryTelemetrySuppressed() ? null : event),
    dsn: import.meta.env.VITE_SENTRY_DSN,
    environment: import.meta.env.VITE_SENTRY_ENVIRONMENT ?? import.meta.env.MODE,
    release: import.meta.env.VITE_SENTRY_RELEASE ?? `web@${pkg.version}`,
    initialScope: {
      tags: {
        platform: "web",
      },
    },
    integrations: (integrations) => {
      return integrations.filter(
        (i) =>
          i.name !== "Breadcrumbs" && !(import.meta.env.OPENCODE_CHANNEL === "prod" && i.name === "GlobalHandlers"),
      )
    },
  })
}

if (root instanceof HTMLElement && root.dataset.opencodeMounted === undefined) {
  // Lazy chunks can import the entry chunk back under a distinct URL, so claim the root before async startup.
  root.dataset.opencodeMounted = ""
  void Promise.all([loadInitialLocale(), temporary ? receiveTemporaryWindow() : Promise.resolve(undefined)])
    .then(([locale, privateWindow]) => {
      const auth = authFromToken(new URLSearchParams(location.search).get("auth_token"))
      clearAuthToken()
      const standalone = isStandalone()
      root.dataset.standalone = String(standalone)

      if (standalone && !temporary) restorePwaRoute()

      const server: ServerConnection.Http | undefined = privateWindow
        ? { type: "http", http: privateWindow.server }
        : web.currentServerUrl
          ? {
              type: "http",
              authToken: !!auth,
              http: {
                url: web.currentServerUrl,
                ...auth,
              },
            }
          : undefined

      if (privateWindow) {
        const lease = retainTemporaryWindow(privateWindow, () => {
          dispose()
          render(
            () => (
              <PlatformProvider value={web.platform}>
                <AppBaseProviders locale={locale}>
                  <TemporaryEnded />
                </AppBaseProviders>
              </PlatformProvider>
            ),
            root,
          )
        })

        web.platform.closeTemporary = lease.close
      }

      const dispose = render(
        () => (
          <PlatformProvider value={web.platform}>
            <AppBaseProviders locale={locale}>
              <AppInterface
                router={privateWindow ? MemoryRouter : undefined}
                canonicalLocalServer={server ? ServerConnection.key(server) : undefined}
                servers={server ? [server] : []}
              >
                <KeyboardInsets />
                {standalone && !temporary && <PwaRoutePersistence />}
                {privateWindow && <TemporaryStart input={privateWindow} />}
              </AppInterface>
            </AppBaseProviders>
          </PlatformProvider>
        ),
        root,
      )

      if (temporary) {
        window.addEventListener("pagehide", dispose, { once: true })
        window.addEventListener("pageshow", (event) => {
          if (event.persisted) location.reload()
        })
      }
    })
    .catch((error) => {
      if (!temporary) throw error
      render(
        () => (
          <PlatformProvider value={web.platform}>
            <AppBaseProviders>
              <TemporaryEnded />
            </AppBaseProviders>
          </PlatformProvider>
        ),
        root,
      )
    })
}

function TemporaryStart(props: { input: TemporaryWindow }) {
  const showToast = useToast()
  const tabs = useTabs()
  const language = useLanguage()
  onMount(() => {
    if (!props.input.directory) return
    void tabs
      .newDraft({
        server: ServerConnection.Key.make(props.input.server.url),
        directory: props.input.directory,
      })
      .catch(() => showToast({ variant: "error", title: language.t("temporary.unavailable") }))
  })

  return null
}

function TemporaryEnded() {
  const language = useLanguage()

  return (
    <main class="flex min-h-dvh flex-col items-center justify-center gap-4 p-6 text-center">
      <h1 class="text-lg font-semibold">{language.t("temporary.label")}</h1>
      <p class="max-w-md text-text-weak">{language.t("temporary.expired")}</p>
      <button
        type="button"
        class="rounded-md border px-4 py-2"
        onClick={() => leaveTemporaryWindow({ released: false })}
      >
        {language.t("temporary.back")}
      </button>
    </main>
  )
}
