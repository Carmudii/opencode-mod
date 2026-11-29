import type { IosSimulatorPointer } from "@opencode/schema/ios-simulator-pointer"

type Point = { x: number; y: number }
type Send = (packet: IosSimulatorPointer.Input, signal: AbortSignal) => Promise<IosSimulatorPointer.Output>

/** One ordered contact. While a write is pending, retain only the newest displacement and the terminal event. */
export function simulatorPointer(udid: string, width: number, height: number, origin: Point, geometry: string) {
  const gesture = crypto.randomUUID()
  let latest = origin
  let moved = false
  let end: "up" | "cancel" | undefined
  let wake: (() => void) | undefined

  return {
    geometry,
    move(point: Point) {
      if (end || (latest.x === point.x && latest.y === point.y)) return
      latest = point
      moved = true
      wake?.()
    },
    end(point: Point) {
      if (end) return
      latest = point
      end = "up"
      wake?.()
    },
    cancel() {
      end = "cancel"
      wake?.()
    },
    async run(send: Send, signal: AbortSignal, refresh: () => void) {
      if (end === "cancel" || signal.aborted) return true
      let sequence = 0
      const packet = (phase: IosSimulatorPointer.Input["phase"], at: Point) => ({
        udid,
        gesture,
        geometry,
        phase,
        sequence: sequence++,
        width,
        height,
        x: at.x,
        y: at.y,
      })
      const aborted = () => wake?.()
      // A DOM event can change the terminal phase while a network request is pending.
      const terminal = () => end
      signal.addEventListener("abort", aborted, { once: true })
      let released = false
      try {
        const starting = send(packet("down", origin), signal)
        refresh()
        const first = await starting
        if (first.status === "unavailable") {
          released = true
          return false
        }
        if (first.status !== "accepted") throw new Error("Simulator rejected the touch. Refresh the current frame.")
        while (!signal.aborted) {
          if (terminal() === "cancel") break
          const phase = moved ? "move" : terminal() === "up" ? "up" : undefined
          if (phase) {
            moved = false
            const sent = send(packet(phase, latest), signal)
            refresh()
            if ((await sent).status !== "accepted") throw new Error("Simulator touch expired or changed.")
            if (phase === "up") {
              released = true
              return true
            }
            continue
          }
          const waiting = Promise.withResolvers<void>()
          wake = waiting.resolve
          const heartbeat = setTimeout(waiting.resolve, 600)
          await waiting.promise
          clearTimeout(heartbeat)
          wake = undefined
          if (!signal.aborted && !moved && !terminal()) {
            const result = await send(packet("keepalive", latest), signal)
            if (result.status !== "accepted") throw new Error("Simulator touch expired.")
          }
        }
        return true
      } finally {
        signal.removeEventListener("abort", aborted)
        if (!released) {
          // A lost acknowledgment may follow real input. Release that contact; never replay it.
          await send(packet("cancel", latest), AbortSignal.timeout(1200)).catch(() => {})
        }
        refresh()
      }
    },
  }
}
