import type { keyboardSwipe } from "./inspect-action"
import { simulatorPointer } from "./pointer"

type Swipe = NonNullable<ReturnType<typeof keyboardSwipe>>

type Contact = ReturnType<typeof simulatorPointer>

type Send = Parameters<Contact["run"]>[0]

/** One focused key press. Each leg starts in the same scroll lane and lifts before re-anchoring. */
export function keyboardScroll(udid: string, width: number, height: number, geometry: string, swipe: Swipe) {
  const origin = { x: swipe.fromX, y: swipe.fromY }
  const dx = Math.sign(swipe.toX - origin.x)
  const dy = Math.sign(swipe.toY - origin.y)
  const first = Math.max(Math.abs(swipe.toX - origin.x), Math.abs(swipe.toY - origin.y))
  const axis = dx ? origin.x : origin.y
  const room = dx + dy > 0 ? (dx ? width : height) - 1 - axis : axis
  const limit = Math.min(216, room)
  let held = true
  let cancelled = false
  let contact: Contact | undefined

  return {
    release() {
      held = false
    },
    cancel() {
      cancelled = true
      held = false
      contact?.cancel()
    },
    async run(send: Send, signal: AbortSignal, refresh: () => void) {
      if (cancelled || signal.aborted) return true

      if (Math.min(limit, first) < 17) return false
      let delivered = false

      do {
        if (cancelled || signal.aborted) return true
        // The host crosses drag slop before acknowledging. Cancellation after a bare
        // down would otherwise release over a button and activate it.
        const scrollEnd = { x: origin.x + 17 * dx, y: origin.y + 17 * dy }
        const leg = simulatorPointer(udid, width, height, origin, geometry, scrollEnd)
        contact = leg
        let distance = 17
        let started = 0
        let cruising = false
        let brakeMoves = 0
        const point = () => ({ x: origin.x + dx * distance, y: origin.y + dy * distance })
        let timer: ReturnType<typeof setTimeout> | undefined

        // Measured UIKit trajectory. A single 24 pt move can fling even after
        // holding the finger still. Pace actual displacements, including the lift.
        const advance = () => {
          if (cancelled || signal.aborted) return
          const fine = [20, 22, 23, 24].find((offset) => distance < Math.min(first, offset))
          const moving = held && distance < limit - 2
          const brake = cruising && !moving && brakeMoves < 2

          if (fine === undefined && !moving && !brake) {
            timer = setTimeout(() => leg.end(point()), 65)

            return
          }

          const interval = (fine !== undefined && fine >= 23) || brake ? 60 : 34
          const wait = Math.max(0, started + interval - performance.now())
          timer = setTimeout(() => {
            if (cancelled || signal.aborted) return

            if (fine !== undefined) distance = Math.min(first, fine)
            else if (brake) {
              distance++
              brakeMoves++
            } else if (held && moving) {
              cruising = true
              distance = Math.min(limit - 2, distance + 10)
            } else {
              // Released between scheduling a cruising move and its dispatch.
              advance()

              return
            }

            leg.move(point())
          }, wait)
        }

        try {
          const accepted = await leg.run(
            async (packet, active) => {
              if (packet.phase === "move") started = performance.now()
              const result = await send(packet, active)

              if (result.status === "accepted") {
                if (packet.phase === "scrollBegin") started = performance.now()

                if (packet.phase === "scrollBegin" || packet.phase === "move") advance()
              }

              return result
            },
            signal,
            refresh,
          )

          if (cancelled || signal.aborted) return true

          if (!accepted && !delivered) return false

          if (!accepted) throw new Error("Simulator touch became unavailable during scrolling.")
          delivered = true
        } finally {
          clearTimeout(timer)
          contact = undefined
        }
      } while (held && !cancelled && !signal.aborted)

      return true
    },
  }
}
