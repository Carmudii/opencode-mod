import { createPersistentPtyClient } from "@opencode/client/solid"
import { Button } from "@opencode/ui/button"
import { Option } from "effect"
import { onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { createKeyed, useExtension } from "../sdk"
import type { PersistentTerminalProps } from "./contract"
import type Terminal from "./index"
import type { TerminalModel } from "./model"
import { checkpointBytes, decodePersistentFrame, persistentInput } from "./persistent-protocol"

export default function PersistentTerminal(props: PersistentTerminalProps & { ghostty: TerminalModel["ghostty"] }) {
  const ctx = useExtension<typeof Terminal>()
  const [state, setState] = createStore({ connecting: true, controller: false, ready: false, exited: false, error: "" })
  const actions = { control: () => {}, observe: () => {}, reconnect: () => {}, copy: () => {} }
  let container!: HTMLDivElement

  // A hidden panel has no attachment. Reopening always observes, including after a previous control session.
  createKeyed(
    () => props.visible && { id: props.ptyID, client: props.server.client, url: props.server.url },
    (key) => {
      const abort = new AbortController()
      const attachmentID = crypto.randomUUID()
      const resources: VoidFunction[] = []
      let socket: WebSocket | undefined
      let reconnect = 0

      setState({ connecting: true, controller: false, ready: false, exited: false, error: "" })
      onCleanup(() => {
        abort.abort()
        socket?.close()
        resources.forEach((dispose) => dispose())
      })

      const start = async () => {
        const loaded = await props.ghostty()

        if (abort.signal.aborted) return

        const term = new loaded.mod.Terminal({
          ghostty: loaded.ghostty,
          fontFamily: ctx.appearance.font("mono"),
          fontSize: 13,
          disableStdin: true,
          cursorBlink: false,
          scrollback: 2000,
        })

        const fit = new loaded.mod.FitAddon()

        term.loadAddon(fit)
        const focused = document.activeElement

        term.open(container)

        // ghostty may focus its textarea while opening. Mounting an observer must preserve the user's focus.
        if (container.contains(document.activeElement)) {
          term.blur()

          if (focused instanceof HTMLElement) focused.focus({ preventScroll: true })
        }

        resources.push(() => term.dispose())

        const send = (text?: string) => {
          if (!state.ready || !state.controller || socket?.readyState !== WebSocket.OPEN) return

          socket.send(persistentInput(term.cols, term.rows, text))
        }

        const input = term.onData((text) => send(text))

        const observer = new ResizeObserver(() => {
          if (!state.controller) return

          fit.fit()
          send()
        })

        observer.observe(container)
        resources.push(
          () => observer.disconnect(),
          () => input.dispose(),
        )

        const connect = async () => {
          const generation = ++reconnect

          socket?.close()
          socket = undefined
          setState({ connecting: true, ready: false, controller: false, exited: false, error: "" })
          term.options.disableStdin = true
          const snapshot = await props.server.client.experimental.persistentPty.snapshot({ ptyID: key.id })

          if (abort.signal.aborted || generation !== reconnect) return

          term.resize(snapshot.info.size.cols, snapshot.info.size.rows)
          term.reset()
          term.write(checkpointBytes(snapshot.checkpoint))

          const next = await createPersistentPtyClient(props.server.client, { url: props.server.url }).connect({
            ptyID: key.id,
            cursor: snapshot.info.output.tail,
            attachmentID,
            role: "observer",
            takeover: false,
          })

          if (abort.signal.aborted || generation !== reconnect) {
            next.close()

            return
          }

          socket = next
          const current = () => !abort.signal.aborted && generation === reconnect

          next.addEventListener("message", (event: MessageEvent<string | ArrayBuffer>) => {
            if (!current()) return

            if (event.data instanceof ArrayBuffer) {
              term.write(new Uint8Array(event.data))

              return
            }

            const decoded = decodePersistentFrame(event.data)

            if (Option.isNone(decoded)) return

            const frame = decoded.value

            if (frame.type === "attached") {
              if (frame.inputProtocol !== 1) {
                setState("error", ctx.t("persistent.protocol"))
                next.close()

                return
              }

              term.resize(frame.info.size.cols, frame.info.size.rows)
              setState("controller", frame.role === "controller")
            }

            if (frame.type === "controller_changed") setState("controller", frame.attachmentID === attachmentID)

            if (frame.type === "resized") {
              term.resize(frame.cols, frame.rows)
              term.reset()
              term.write(checkpointBytes(frame.checkpoint))
            }

            if (frame.type === "replay_complete") setState({ ready: true, connecting: false })

            if (frame.type === "exited") setState({ exited: true, ready: false, controller: false })
            term.options.disableStdin = !state.controller
          })
          next.addEventListener("error", () => {
            if (current())
              setState({ connecting: false, ready: false, controller: false, error: ctx.t("persistent.failed") })
          })
          next.addEventListener("close", () => {
            if (!current()) return

            term.options.disableStdin = true
            setState({ connecting: false, ready: false, controller: false })

            if (!state.exited && !state.error) setState("error", ctx.t("persistent.disconnected"))
          })
        }

        const retry = () =>
          void connect().catch(() => {
            if (!abort.signal.aborted) setState({ connecting: false, error: ctx.t("persistent.failed") })
          })

        actions.reconnect = retry
        actions.observe = retry
        actions.control = () => {
          if (!state.ready || socket?.readyState !== WebSocket.OPEN) return

          // Only this explicit action claims control. Merely viewing, clicking or resizing cannot claim it.
          fit.fit()
          socket.send(persistentInput(term.cols, term.rows))
        }

        actions.copy = () => {
          const lines = Array.from(
            { length: term.buffer.active.length },
            (_, row) => term.buffer.active.getLine(row)?.translateToString(true) ?? "",
          )

          void ctx.system.copy(lines.join("\n")).catch(() => setState("error", ctx.t("persistent.failed")))
        }

        retry()
      }

      void start().catch(() => {
        if (!abort.signal.aborted) setState({ connecting: false, error: ctx.t("persistent.failed") })
      })
    },
    {
      equals: (previous, next) =>
        previous.id === next.id && previous.client === next.client && previous.url === next.url,
    },
  )

  return (
    <div class="flex h-full min-h-0 flex-col gap-2" aria-label={ctx.t("persistent.screen")}>
      <div class="flex flex-wrap items-center gap-2 text-13 leading-[var(--line-height-compact)]">
        <span role="status">
          {state.exited
            ? ctx.t("persistent.exited")
            : state.connecting
              ? ctx.t("persistent.connecting")
              : state.controller
                ? ctx.t("persistent.control")
                : ctx.t("persistent.observe")}
        </span>
        <Button
          size="small"
          variant="outline"
          disabled={!state.ready}
          onClick={() => (state.controller ? actions.observe() : actions.control())}
        >
          {state.controller ? ctx.t("persistent.release") : ctx.t("persistent.takeControl")}
        </Button>
        <Button size="small" variant="ghost" disabled={state.connecting} onClick={() => actions.copy()}>
          {ctx.t("persistent.copy")}
        </Button>
      </div>
      <Show when={state.error}>
        <div role="alert">
          {state.error}{" "}
          <Button size="small" onClick={() => actions.reconnect()}>
            {ctx.t("persistent.reconnect")}
          </Button>
        </div>
      </Show>
      <div class="min-h-0 flex-1 overflow-auto" ref={container} />
    </div>
  )
}
