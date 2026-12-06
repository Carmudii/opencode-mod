import type { Page } from "@playwright/test"

declare global {
  interface Window {
    __nativeVideo: {
      connections: string[]
      ready: boolean
      drained(): boolean
      idle(): void
      aborted: number
      send: (image: string, size?: { width: number; height: number }) => void
    }
  }
}

// A single delayed HTTP response stays open while the source sends successive JPEGs.
export async function installNativeVideo(page: Page, unsupported?: "404" | "HTML") {
  await page.addInitScript((response) => {
    const fetch = window.fetch.bind(window)
    let writer: ReadableStreamDefaultController<Uint8Array> | undefined
    let sequence = 0
    const encoder = new TextEncoder()
    const state = {
      connections: [] as string[],
      get ready() {
        return !!writer
      },
      drained() {
        return writer?.desiredSize === 1
      },
      idle() {
        writer?.enqueue(encoder.encode('data: {"kind":"idle","cursor":"heartbeat"}\n\n'))
      },
      aborted: 0,
      send(image: string, size = { width: 472, height: 1022 }) {
        const frame = {
          kind: "frame",
          cursor: "native-" + ++sequence,
          capturedAt: new Date().toISOString(),
          pixelWidth: size.width,
          pixelHeight: size.height,
          image,
        }
        writer?.enqueue(encoder.encode("data: " + JSON.stringify(frame) + "\n\n"))
      },
    }
    window.__nativeVideo = state
    const receive = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input), location.href)
      if (url.pathname !== "/api/experimental/ios-simulator/live-frames") return fetch(input, init)
      const req = new Request(input, init)
      state.connections.push(req.url)
      await new Promise((resolve) => setTimeout(resolve, 48))
      req.signal.throwIfAborted()
      if (response === "404") return new Response(null, { status: 404 })
      if (response === "HTML") return new Response("<html></html>", { headers: { "Content-Type": "text/html" } })
      let closed = false
      let own: typeof writer
      const close = () => {
        if (closed) return
        closed = true
        state.aborted++
        if (writer === own) writer = undefined
      }
      return new Response(
        new ReadableStream<Uint8Array>({
          cancel: close,
          start(controller) {
            own = writer = controller
            req.signal.addEventListener(
              "abort",
              () => {
                if (closed) return
                close()
                controller.close()
              },
              { once: true },
            )
          },
        }),
        { headers: { "Content-Type": "text/event-stream" } },
      )
    }
    Object.defineProperty(window, "fetch", { value: receive, writable: true, configurable: true })
  }, unsupported)
}

export function videoColors(page: Page) {
  return page.evaluate(() => {
    const canvas = Object.assign(document.createElement("canvas"), { width: 472, height: 1022 })
    const ctx = canvas.getContext("2d")!
    return ["#bb1111", "#118811", "#1111cc"].map((color) => {
      ctx.fillStyle = color
      ctx.fillRect(0, 0, 472, 1022)
      return canvas.toDataURL("image/jpeg")
    })
  })
}

export function holdVideoDecode(page: Page, images: string[]) {
  return page.evaluateHandle((pictures) => {
    const entered: string[] = []
    const decode = HTMLImageElement.prototype.decode
    const gate = Promise.withResolvers<void>()
    HTMLImageElement.prototype.decode = async function () {
      if (pictures.includes(this.src)) {
        entered.push(this.src)
        if (this.src === pictures[1]) await gate.promise
      }
      await decode.call(this)
    }
    return { entered, release: () => gate.resolve() }
  }, images)
}
