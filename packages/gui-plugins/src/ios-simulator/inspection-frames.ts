import { ClientError } from "@opencode/client/promise"
import { Predicate } from "effect"
import { createSignal, onCleanup } from "solid-js"
import { createKeyed, type MountedSession, type ServerRef } from "@opencode/plugin/gui"
import { captureLayers } from "./debugger-scene"

type Api = ServerRef["client"]["experimental"]["iosSimulator"]

type Packet = Extract<Awaited<ReturnType<Api["inspectionFrame"]>>, { kind: "frame" }>

export type PresentedInspection = Packet & { bitmap: HTMLImageElement }

export type InspectionPublication = Pick<Packet, "buildId" | "runtimeSessionId" | "sequence" | "cursor">

type Scope = { api: Api; session: MountedSession; udid: string; bundleId: string; previous?: InspectionPublication }

// The SDK raster covers the app window. Interact also shows system overlays and
// delivers HID against the native screen, so only substitute matching pixels.
export function matchesSimulatorImage(app: HTMLImageElement, screen: HTMLImageElement) {
  const width = 72
  const height = Math.max(8, Math.min(192, Math.round((width * app.naturalHeight) / app.naturalWidth)))
  const canvas = document.createElement("canvas")
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext("2d", { willReadFrequently: true })

  if (!context) return false

  const samples = [app, screen].map((image) => {
    context.drawImage(image, 0, 0, width, height)

    return context.getImageData(0, 0, width, height).data
  })

  for (let y = 0; y < height; y += 4) {
    for (let x = 0; x < width; x += 4) {
      let difference = 0
      let channels = 0

      for (let row = y; row < Math.min(y + 4, height); row++) {
        for (let col = x; col < x + 4; col++) {
          const i = (row * width + col) * 4

          for (let c = 0; c < 3; c++) difference += Math.abs(samples[0][i + c] - samples[1][i + c])
          channels += 3
        }
      }

      if (difference > 6 * channels) return false
    }
  }

  return true
}

export function packetCapture(packet: PresentedInspection, udid: string, scene: number, revision: number) {
  const capture = captureLayers(
    {
      bundleId: packet.bundleId,
      buildId: packet.buildId,
      runtimeSessionId: packet.runtimeSessionId,
      capturedAt: packet.capturedAt,
      screen: packet.screen,
      truncated: false,
      nodes: packet.nodes.map((node) => ({
        ...node,
        texture: { kind: "unavailable", reason: "Not requested" },
      })),
    },
    udid,
    scene,
    revision,
    undefined,
    packet.image,
  )

  return {
    ...capture,
    presented: packet.bitmap,
    presentationClips: new Map(
      packet.nodes.flatMap((node) => (node.clip ? [[node.instanceId, node.clip] as const] : [])),
    ),
  }
}

export function inspectionFrames(source: () => Scope | undefined, onUnavailable: () => void) {
  const [latest, publish] = createSignal<PresentedInspection>()
  const [receiving, setReceiving] = createSignal<Pick<Packet, "bundleId" | "buildId" | "runtimeSessionId">>()
  let restart: (() => void) | undefined

  createKeyed(
    source,
    (key) => {
      let current: AbortController
      let timer: ReturnType<typeof setTimeout>
      let expiry: ReturnType<typeof setTimeout>
      let recent: ReturnType<typeof setTimeout>
      let cursor = key.previous?.cursor
      let identity = key.previous && key.previous.buildId + "/" + key.previous.runtimeSessionId
      let sequence = key.previous?.sequence ?? -1
      let retryStreamAt = 0
      let requireFresh = !!key.previous
      let available = false
      let unsupported = false
      const previousRuntimes = new Set<string>()

      function forget() {
        clearTimeout(expiry)
        clearTimeout(recent)
        setReceiving(undefined)
        publish(undefined)
      }

      function unavailable() {
        forget()

        if (available) onUnavailable()
        available = false
      }

      function renew() {
        const signal = current.signal
        clearTimeout(expiry)
        expiry = setTimeout(() => {
          if (!signal.aborted) {
            unavailable()
            reset()
          }
        }, 1800)
      }

      type Reply = Awaited<ReturnType<Api["inspectionFrame"]>>

      async function apply(reply: Reply, signal: AbortSignal) {
        if (signal.aborted) return

        if (reply.kind === "unavailable") {
          unavailable()
          cursor = undefined

          return
        }

        if (reply.kind === "idle") {
          if (cursor === reply.cursor && latest()) renew()

          return
        }

        if (
          reply.bundleId !== key.bundleId ||
          !reply.nodes.length ||
          !reply.cursor ||
          !reply.image.startsWith("data:image/jpeg;base64,")
        ) {
          unavailable()
          throw new Error("Invalid inspection frame identity")
        }

        const runtime = reply.buildId + "/" + reply.runtimeSessionId

        if (previousRuntimes.has(runtime) || (identity === runtime && reply.sequence <= sequence)) return

        if (identity && runtime !== identity) {
          previousRuntimes.add(identity)
          forget()
        }

        const image = new Image()
        image.src = reply.image
        await image.decode()

        if (signal.aborted) return

        if (
          image.naturalWidth !== reply.pixelWidth ||
          image.naturalHeight !== reply.pixelHeight ||
          Math.abs(reply.pixelWidth * reply.screen.height - reply.pixelHeight * reply.screen.width) >
            Math.max(reply.screen.width, reply.screen.height)
        ) {
          unavailable()
          throw new Error("Invalid inspection frame dimensions")
        }

        identity = runtime
        available = true
        sequence = reply.sequence
        cursor = reply.cursor
        requireFresh = false
        publish({ ...reply, bitmap: image })
        setReceiving((last) =>
          last?.bundleId === reply.bundleId &&
          last.buildId === reply.buildId &&
          last.runtimeSessionId === reply.runtimeSessionId
            ? last
            : { bundleId: reply.bundleId, buildId: reply.buildId, runtimeSessionId: reply.runtimeSessionId },
        )
        clearTimeout(recent)
        recent = setTimeout(() => setReceiving(undefined), 1800)
        renew()
      }

      const query = () => ({ sessionID: key.session.id, udid: key.udid, bundleId: key.bundleId, after: cursor })

      async function stream(signal: AbortSignal) {
        // Keep a single decoder and the newest waiting packet when the browser falls behind.
        let waiting: Reply | undefined
        let connected = false
        let decoding: Promise<void> | undefined
        const streamController = new AbortController()
        const active = AbortSignal.any([signal, streamController.signal])

        try {
          for await (const reply of key.api.inspectionFrames(query(), { signal: active })) {
            if (active.aborted) break
            connected = true

            if (reply.kind === "unavailable") {
              streamController.abort()
              unavailable()
              cursor = undefined
              break
            }

            if (reply.kind === "idle") {
              if (reply.cursor === cursor && latest()) renew()
              continue
            }

            if (
              waiting?.kind === "frame" &&
              waiting.runtimeSessionId === reply.runtimeSessionId &&
              waiting.buildId === reply.buildId &&
              waiting.sequence >= reply.sequence
            )
              continue
            waiting = reply

            if (!decoding) {
              decoding = (async () => {
                while (waiting && !active.aborted) {
                  const next = waiting
                  waiting = undefined
                  await apply(next, active)
                }
              })()
                .catch(() => {
                  if (!active.aborted) unavailable()
                  streamController.abort()
                })
                .finally(() => {
                  decoding = undefined
                })
            }
          }

          await decoding
        } finally {
          streamController.abort()

          if (!signal.aborted && connected) setReceiving(undefined)
        }
      }

      async function read(signal: AbortSignal) {
        const started = performance.now()
        let period = 1000 / 30

        try {
          const reply = await key.api.inspectionFrame({ ...query(), ...(requireFresh && { fresh: true }) }, { signal })

          if (signal.aborted) return
          await apply(reply, signal)

          if (signal.aborted) return

          if (reply.kind === "unavailable") period = 2000
          else if (latest() && performance.now() >= retryStreamAt) {
            try {
              await stream(signal)
            } finally {
              if (!signal.aborted) retryStreamAt = performance.now() + 10000
            }
          } else if (reply.kind === "idle") period = 100
        } catch (error) {
          if (signal.aborted) return

          if (
            !latest() &&
            error instanceof ClientError &&
            ((error.reason === "UnexpectedStatus" &&
              Predicate.hasProperty(error.cause, "status") &&
              (error.cause.status === 403 || error.cause.status === 404)) ||
              (error.reason === "UnsupportedContentType" && error.message.includes("text/html")))
          ) {
            unsupported = true

            return
          }
          // Older servers can serve one paired frame at a time but lack the stream.

          if (latest()) period = 100
          else period = 3000
        }

        if (!signal.aborted)
          timer = setTimeout(() => void read(signal), Math.max(0, period - (performance.now() - started)))
      }

      function reset() {
        current?.abort()
        clearTimeout(timer)
        forget()
        current = new AbortController()
        void read(current.signal)
      }

      restart = () => {
        if (unsupported) return
        requireFresh = true
        reset()
      }

      onCleanup(() => {
        current.abort()
        clearTimeout(timer)
        forget()
        restart = undefined
      })
      reset()
    },
    { equals: (a, b) => a.api === b.api && a.session === b.session && a.udid === b.udid && a.bundleId === b.bundleId },
  )

  return { latest, receiving, invalidate: () => restart?.() }
}
