import { basePath, stripBasePath, withBasePath } from "./base-path"

const reconnect = withBasePath("/reconnect")

const storageKey = "opencode.browser-sign-in.session"

function returnRoute(value: string) {
  const url = new URL(value, location.origin)
  const path = stripBasePath(url.pathname)

  if (url.origin !== location.origin || (url.pathname !== basePath && withBasePath(path) !== url.pathname)) return

  if (url.searchParams.has("auth_token") || (path !== "/" && !/^\/server\/[^/]+\/session\/[^/]+$/.test(path))) return

  return url.pathname + url.search + url.hash
}

/** A user-selected, network-only navigation. The gateway receives a fixed path with no session link or referrer. */
export function startBrowserSignIn() {
  const route = returnRoute(location.href)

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

/** Restore this tab's Home or session link before the router mounts. */
export function restoreBrowserSignIn() {
  if (location.pathname !== reconnect) return

  let route: string | undefined

  try {
    const value = sessionStorage.getItem(storageKey)
    sessionStorage.removeItem(storageKey)

    if (value) route = returnRoute(value)
  } catch {
    // The return address is optional when the storage is unavailable.
  }

  history.replaceState(history.state, "", route ?? withBasePath("/"))
}
