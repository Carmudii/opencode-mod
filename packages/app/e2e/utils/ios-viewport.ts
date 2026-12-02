import type { Page } from "@playwright/test"

type Point = { x: number; y: number }

export async function pinchTrackpad(page: Page, point: Point, scaleFactor: number) {
  const client = await page.context().newCDPSession(page)

  const observed = await page.evaluateHandle(() => {
    const events: WheelEvent[] = []

    const record = (event: WheelEvent) => {
      if (event.ctrlKey && event.isTrusted) events.push(event)
    }

    window.addEventListener("wheel", record, { capture: true, passive: true })

    return { events, stop: () => window.removeEventListener("wheel", record, true) }
  })

  try {
    // Chromium's mouse-source pinch goes through its native trackpad and page-zoom handling.
    await client.send("Input.synthesizePinchGesture", {
      ...point,
      scaleFactor,
      relativeSpeed: 800,
      gestureSourceType: "mouse",
    })

    return await observed.evaluate(({ events }) => {
      if (!events.length) throw new Error("Chromium did not deliver the trackpad pinch")

      return events.some((event) => event.defaultPrevented)
    })
  } finally {
    await observed.evaluate(({ stop }) => stop())
    await observed.dispose()
    await client.detach()
  }
}

export function webkitPinch(page: Page, point: Point, scales: number[]) {
  return page.evaluate(
    ({ point, scales }) => {
      const target = document.elementFromPoint(point.x, point.y)

      if (!target) throw new Error("Missing pinch target")

      const emit = (type: string, scale: number) => {
        const event = Object.assign(new Event(type, { bubbles: true, cancelable: true }), {
          clientX: point.x,
          clientY: point.y,
          scale,
          rotation: 0,
        })

        target.dispatchEvent(event)

        return event.defaultPrevented
      }

      return [
        emit("gesturestart", 1),
        ...scales.map((scale) => emit("gesturechange", scale)),
        emit("gestureend", scales.at(-1) ?? 1),
      ]
    },
    { point, scales },
  )
}
