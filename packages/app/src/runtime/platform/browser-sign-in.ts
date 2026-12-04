import { basePath, stripBasePath, withBasePath } from "./base-path"

export const browserSignInPath = withBasePath("/reconnect")

const storageKey = "opencode.browser-sign-in.session"

function returnRoute(value: string) {
  const url = new URL(value, location.origin)
  const path = stripBasePath(url.pathname)

  if (url.origin !== location.origin || (url.pathname !== basePath && withBasePath(path) !== url.pathname)) return

  if (url.searchParams.has("auth_token") || (path !== "/" && !/^\/server\/[^/]+\/session\/[^/]+$/.test(path))) return

  return url.pathname + url.search + url.hash
}

/** Open a blank window during the click, then detach the opener before the first gateway request. */
export function openBrowserSignIn(previous: Window | undefined) {
  let popup: Window | null = null

  try {
    if (previous && !previous.closed) {
      previous.focus()

      return previous
    }

    popup = window.open("", "_blank", "popup,width=600,height=720")

    if (!popup) return
    popup.opener = null

    try {
      popup.sessionStorage.removeItem(storageKey)
    } catch {
      // Storage can be unavailable in an embedded dashboard.
    }

    const link = popup.document.createElement("a")
    link.href = new URL(browserSignInPath, location.origin).href
    link.rel = "noreferrer"
    link.click()

    return popup
  } catch {
    popup?.close()

    return
  }
}

/** An older open tab may already be returning from a same-tab sign-in. Only that tab has a saved route. */
export function isBrowserSignInReturn() {
  if (location.pathname !== browserSignInPath) return false

  try {
    const value = sessionStorage.getItem(storageKey)
    sessionStorage.removeItem(storageKey)

    if (value) {
      history.replaceState(history.state, "", returnRoute(value) ?? withBasePath("/"))

      return false
    }
  } catch {
    // A popup does not need session storage or a reference to its opening window.
  }

  return true
}

type SignInMessage = "check" | "verified"

/** The gateway can separate browsing-context groups. Only a health-check hint crosses windows. */
export function browserSignInChannel(receive: (message: SignInMessage) => void) {
  const name = "opencode.browser-sign-in:" + basePath

  const deliver = (value: string | null) => {
    if (value === "check" || value === "verified") receive(value)
  }

  try {
    const channel = new BroadcastChannel(name)
    channel.onmessage = (event: MessageEvent<unknown>) => {
      if (typeof event.data === "string") deliver(event.data)
    }

    return { send: (message: SignInMessage) => channel.postMessage(message), close: () => channel.close() }
  } catch {
    // Older browsers can still notify other first-party tabs with a transient storage event.
    const listener = (event: StorageEvent) => {
      if (event.key === name) deliver(event.newValue)
    }

    window.addEventListener("storage", listener)

    return {
      send(message: SignInMessage) {
        try {
          localStorage.setItem(name, message)
          localStorage.removeItem(name)
        } catch {
          // The original tab also checks on focus and on its normal health poll.
        }
      },
      close: () => window.removeEventListener("storage", listener),
    }
  }
}
