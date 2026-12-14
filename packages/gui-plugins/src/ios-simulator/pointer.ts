import type { IosSimulatorPointer } from "@opencode/schema/ios-simulator-pointer"

type Point = { x: number; y: number }

type Send = (packet: IosSimulatorPointer.Input, signal: AbortSignal) => Promise<IosSimulatorPointer.Output>

function gestureID() {
  const native = crypto.randomUUID?.()

  if (native) return native

  // LAN HTTP can expose getRandomValues without the secure-context randomUUID method.
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")

  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-")
}

/** One ordered contact. Coalesce motion without losing a reversal during a pending write. */
export function simulatorPointer(
  udid: string,
  width: number,
  height: number,
  origin: Point,
  geometry: string,
  scrollEnd?: Point,
) {
  const gesture = gestureID()
  let latest = scrollEnd ?? origin
  let moved = false
  let peak: Point | undefined
  const distance = (p: Point) => Math.hypot(p.x - origin.x, p.y - origin.y)
  let end: "up" | "cancel" | undefined
  let wake: (() => void) | undefined

  return {
    geometry,
    move(point: Point) {
      if (end || (latest.x === point.x && latest.y === point.y)) return

      if (!scrollEnd && (!peak || distance(point) > distance(peak))) peak = point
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
        const firstPacket = scrollEnd
          ? { ...packet("scrollBegin", origin), scrollX: scrollEnd.x, scrollY: scrollEnd.y }
          : packet("down", origin)

        const starting = send(firstPacket, signal)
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
            // A slow down acknowledgement can cover an entire out-and-back
            // gesture. Deliver its excursion before returning to the origin.
            const turn = peak && distance(peak) >= 12 && distance(latest) < 12 ? peak : undefined
            peak = undefined
            moved = !!turn
            const sent = send(packet(phase, turn ?? latest), signal)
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
