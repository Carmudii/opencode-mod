import { Button } from "@opencode/ui/button"
import { createMemo, createSignal, Show } from "solid-js"
import { usePlugin } from "@opencode/plugin/gui"
import type { PersistentTerminalProps } from "./contract"
import type { TerminalModel } from "./model"
import type { ConnectionState } from "./connection-machine"
import { Terminal } from "./terminal"

/** Activity uses the native terminal renderer and protocol, but starts without owning input or geometry. */
export default function PersistentTerminal(props: PersistentTerminalProps & { ghostty: TerminalModel["ghostty"] }) {
  const ctx = usePlugin()

  const target = createMemo(() =>
    props.visible
      ? {
          id: props.ptyID,
          server: props.server,
          client: props.server.client,
          url: props.server.url,
        }
      : undefined,
  )

  // Reopening the panel or choosing another PTY always starts as an observer.
  return (
    <Show when={target()} keyed>
      {(target) => {
        const [request, setRequest] = createSignal(1)
        const [state, setState] = createSignal<ConnectionState>()
        const [copy, setCopy] = createSignal<() => Promise<void>>()
        const [control, setControl] = createSignal<VoidFunction>()
        const ready = () => state()?.status === "live"

        const controlling = () => {
          const current = state()

          return current?.status === "live" && current.role === "controller"
        }

        const reconnect = () => {
          setState(undefined)
          setCopy(undefined)
          setControl(undefined)
          setRequest((value) => value + 1)
        }

        return (
          <div class="flex h-full min-h-0 flex-col gap-2" aria-label={ctx.t("persistent.screen")}>
            <div class="flex flex-wrap items-center gap-2 text-13 leading-[var(--line-height-compact)]">
              <span role={state()?.status === "failed" ? "alert" : "status"}>
                {ctx.t(
                  state()?.status === "exited"
                    ? "persistent.exited"
                    : state()?.status === "failed"
                      ? "persistent.disconnected"
                      : !ready()
                        ? "persistent.connecting"
                        : controlling()
                          ? "persistent.control"
                          : "persistent.observe",
                )}
              </span>
              <Button
                size="small"
                variant="outline"
                disabled={!ready() || !control()}
                onClick={() => (controlling() ? reconnect() : control()?.())}
              >
                {ctx.t(controlling() ? "persistent.release" : "persistent.takeControl")}
              </Button>
              <Button
                size="small"
                variant="ghost"
                disabled={!copy()}
                onClick={() => {
                  void copy()?.().catch(() => ctx.toast.show({ title: ctx.t("common.requestFailed") }))
                }}
              >
                {ctx.t("persistent.copy")}
              </Button>
              <Show when={state()?.status === "failed"}>
                <Button size="small" onClick={reconnect}>
                  {ctx.t("persistent.reconnect")}
                </Button>
              </Show>
            </div>
            <div class="relative min-h-0 flex-1 overflow-hidden">
              <Show when={request()} keyed>
                {(current) => (
                  <Terminal
                    server={target.server}
                    ptyID={target.id}
                    ghostty={props.ghostty}
                    manualControl
                    observer
                    onTakeControlReady={(next) => {
                      if (request() === current) setControl(() => next)
                    }}
                    onConnectionState={(next) => {
                      if (request() === current) setState(next)
                    }}
                    onCopyReady={(next) => {
                      if (request() === current) setCopy(() => next)
                    }}
                    onFailure={() => {
                      if (request() === current) setState({ status: "failed", failure: "failed" })
                    }}
                  />
                )}
              </Show>
            </div>
          </div>
        )
      }}
    </Show>
  )
}
