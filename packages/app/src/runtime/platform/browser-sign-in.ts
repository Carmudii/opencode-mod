import { stripBasePath, withBasePath } from "./base-path"

const reconnect = withBasePath("/reconnect")

const storageKey = "opencode.browser-sign-in.session"

function sessionRoute(value: string) {
  const url = new URL(value, location.origin)
  const path = stripBasePath(url.pathname)

  if (url.origin !== location.origin || withBasePath(path) !== url.pathname) return

  if (!/^\/server\/[^/]+\/session\/[^/]+$/.test(path) || url.searchParams.has("auth_token")) return

  return url.pathname + url.search + url.hash
}

/** A user-selected, network-only navigation. The gateway receives a fixed path with no session link or referrer. */
export function startBrowserSignIn() {
  const route = sessionRoute(location.href)

  if (!route) return

  const link = document.createElement("a")
  link.href = reconnect
  link.rel = "noreferrer"

  try {
    sessionStorage.setItem(storageKey, route)
  } catch {
    // Keep this session open when storage is unavailable. Signing in in another tab renews the origin's cookie.
    link.target = "_blank"
  }

  link.click()
}

/** Restore only this tab's existing session before the router mounts. */
export function restoreBrowserSignIn() {
  if (location.pathname !== reconnect) return

  let route: string | undefined

  try {
    const value = sessionStorage.getItem(storageKey)
    sessionStorage.removeItem(storageKey)

    if (value) route = sessionRoute(value)
  } catch {
    // The return address is optional when the storage is unavailable.
  }

  history.replaceState(history.state, "", route ?? withBasePath("/"))
}
