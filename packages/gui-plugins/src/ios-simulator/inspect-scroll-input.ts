import type { ServerRef } from "@opencode/plugin/gui"
import type { keyboardSwipe } from "./inspect-action"
import { keyboardScroll } from "./keyboard-scroll"
import { missingSimulatorRoute } from "./live-frame"

type Api = ServerRef["client"]["experimental"]["iosSimulator"]

type Size = { width: number; height: number }

type Swipe = NonNullable<ReturnType<typeof keyboardSwipe>>

type Press = {
  key: string
  size: Size
  swipe: Swipe
  up: ReturnType<typeof Promise.withResolvers<void>>
  stop: AbortController
  contact?: ReturnType<typeof keyboardScroll>
}

export function inspectScrollInput(
  api: Api,
  udid: string,
  scope: AbortSignal,
  matches: (size: Size) => boolean,
  onStart: (size: Size, swipe: Swipe) => void,
) {
  let held: Press | undefined
  let active: Press | undefined
  let next: Press | undefined
  let draining: Promise<void> | undefined
  let legacy = false
  let lastSwipe = -Infinity
  let cached: { at: number; ready: boolean; result: ReturnType<typeof measure> } | undefined

  async function measure() {
    try {
      const frame = await api.frame({ udid, mode: "calibrated" }, { signal: scope })

      // Keep the geometry lease, not the full-resolution JPEG.
      return {
        width: frame.logicalWidth,
        height: frame.logicalHeight,
        pointer: frame.pointer && frame.scrollBegin === true,
        token: frame.pointerGeometry,
      }
    } catch (error) {
      if (!missingSimulatorRoute(error)) throw error
    }
  }

  function calibration() {
    // The native driver validates its 10-second geometry lease on every contact phase.
    const now = performance.now()

    if (!cached || now - cached.at >= 8_000) {
      const entry = { at: now, ready: false, result: measure() }
      cached = entry
      void entry.result.then(
        () => {
          entry.ready = true
        },
        () => {
          if (cached === entry) cached = undefined
        },
      )
    }

    return cached
  }

  function release(key: string) {
    if (held?.key !== key) return
    held.up.resolve()
    held.contact?.release()

    if (next === held) next = undefined
    held = undefined
  }

  function cancel() {
    if (held) release(held.key)
    next = undefined
    active?.stop.abort()
  }

  async function send(press: Press) {
    const signal = AbortSignal.any([scope, press.stop.signal])
    const entry = calibration()
    // Let the panel suppress stale targets before either input route dispatches.
    await Promise.resolve()
    signal.throwIfAborted()

    const { width, height } = press.size
    const cold = !entry.ready

    const swipe = () => {
      legacy = true
      lastSwipe = performance.now()

      return api.action({ udid, action: press.swipe }, { signal })
    }

    if (cold) {
      // The existing measured viewport can take one ordinary step immediately, even on a cold driver.
      if (!matches(press.size)) return
      onStart(press.size, press.swipe)
      await swipe()

      if (held !== press) return
    }

    const basis = await (cold ? Promise.race([entry.result, press.up.promise.then(() => undefined)]) : entry.result)
    signal.throwIfAborted()

    if (cold && (held !== press || !basis?.pointer)) return

    if (
      !matches(press.size) ||
      (basis?.width !== undefined && basis.width !== width) ||
      (basis?.height !== undefined && basis.height !== height)
    ) {
      cached = undefined

      return
    }

    const travel = Math.max(
      Math.abs(press.swipe.toX - press.swipe.fromX),
      Math.abs(press.swipe.toY - press.swipe.fromY),
    )

    if (basis?.pointer && travel >= 17) {
      if (!basis.token || basis.width !== width || basis.height !== height) {
        cached = undefined

        return
      }

      legacy = false

      if (!cold) onStart(press.size, press.swipe)
      const contact = keyboardScroll(udid, width, height, basis.token, press.swipe)
      press.contact = contact

      if (held !== press) contact.release()

      const supported = await contact.run(
        async (packet, delivery) => {
          // Renew between contacts. A slow full-frame measurement must never strand a finger mid-drag.
          if (packet.sequence === 0) {
            const lease = calibration()
            const waiting = !lease.ready

            const renewed = await (waiting
              ? Promise.race([lease.result, press.up.promise.then(() => undefined)])
              : lease.result)

            if (waiting && held !== press) {
              // Nothing has reached the device for this leg. End without a delayed press or cancellation packet.
              press.stop.abort()

              return { status: "unavailable" }
            }

            delivery.throwIfAborted()

            if (
              !renewed?.pointer ||
              renewed.token !== basis.token ||
              renewed.width !== width ||
              renewed.height !== height
            )
              return { status: "rejected" }
          }

          return api.pointer(packet, { signal: delivery })
        },
        signal,
        () => {},
      )

      if (supported) return
      basis.pointer = false
      legacy = true
    } else if (!cold) {
      onStart(press.size, press.swipe)
    }

    signal.throwIfAborted()

    if (cold) return
    await swipe()
  }

  async function drain() {
    while (next && !scope.aborted) {
      const press = next
      active = press
      next = undefined

      try {
        await send(press)
      } catch (error) {
        if (!scope.aborted && !press.stop.signal.aborted) {
          cached = undefined
          cancel()
          throw error
        }
      } finally {
        active = undefined
      }
    }
  }

  scope.addEventListener("abort", cancel, { once: true })

  return {
    warm() {
      calibration()
    },
    press(key: string, size: Size, swipe: Swipe, repeat: boolean) {
      if (scope.aborted) return

      if (repeat && (!legacy || draining || held?.key !== key || performance.now() - lastSwipe < swipe.durationMs))
        return

      if (!repeat && held?.key === key) return

      // A direction change retires the old contact before starting the latest held direction.
      if (held) release(held.key)
      held = { key, size, swipe, up: Promise.withResolvers<void>(), stop: new AbortController() }
      next = held
      draining ??= drain().finally(() => {
        draining = undefined
      })

      return draining
    },
    release,
    cancel,
  }
}
