type Orientation = "Portrait" | "LandscapeLeft" | "LandscapeRight"
type Geometry = { token: string; width: number; height: number; orientation: Orientation; measured: number }
const devices = new Map<string, Geometry>()

export function recordPointerGeometry(udid: string, screen: string, width: number, height: number) {
  const key = udid.toUpperCase()
  const value = screen.match(/^\s*UI Orientation:\s*(.+?)\s*$/m)?.[1]?.replaceAll(" ", "")
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width < 1 ||
    height < 1 ||
    (value !== "Portrait" && value !== "LandscapeLeft" && value !== "LandscapeRight") ||
    (value === "Portrait" ? width >= height : width <= height)
  ) {
    devices.delete(key)
    return
  }
  const last = devices.get(key)
  const token =
    last?.width === width && last.height === height && last.orientation === value ? last.token : crypto.randomUUID()
  devices.delete(key)
  devices.set(key, { token, width, height, orientation: value, measured: performance.now() })
  const oldest = devices.keys().next()
  if (devices.size > 12 && !oldest.done) devices.delete(oldest.value)
  return token
}

export function forgetPointerGeometry(udid: string) {
  devices.delete(udid.toUpperCase())
}

export function pointerGeometry(udid: string, token: string | undefined, width: number, height: number) {
  const info = devices.get(udid.toUpperCase())
  if (
    info &&
    info.token === token &&
    info.width === width &&
    info.height === height &&
    performance.now() - info.measured < 10000
  )
    return info
}
