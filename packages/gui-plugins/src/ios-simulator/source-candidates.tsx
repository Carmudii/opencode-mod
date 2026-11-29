import { createSignal, For, onCleanup, Show } from "solid-js"
import type { ExperimentalIosSimulatorSourceCandidatesOutput } from "@opencode/client/promise"
import { type PanelProps, usePlugin } from "@opencode/plugin/gui"
import { Button } from "@opencode/ui/button"
import { FileSource } from "../file/contract"
import { candidateContents, candidatePath, type Candidate } from "./candidate-location"

type Props = PanelProps & { identifier: string }

export function SourceCandidates(props: Props) {
  const key = () => JSON.stringify([props.session.key, props.screen.file.root, props.identifier])

  return (
    <Show when={props.session.visit} keyed>
      {(_visit) => (
        <Show when={key()} keyed>
          {(_key) => <CandidateList {...props} />}
        </Show>
      )}
    </Show>
  )
}

function CandidateList(props: Props) {
  const ctx = usePlugin()
  const files = ctx.use(FileSource)
  const [result, setResult] = createSignal<ExperimentalIosSimulatorSourceCandidatesOutput>()
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal("")
  const lifetime = new AbortController()
  onCleanup(() => lifetime.abort())

  async function run(action: (signal: AbortSignal) => Promise<void>) {
    if (busy()) return
    setBusy(true)
    setError("")
    const signal = AbortSignal.any([lifetime.signal, ctx.signal, AbortSignal.timeout(30_000)])

    try {
      await action(signal)
    } catch (cause) {
      if (!lifetime.signal.aborted && !ctx.signal.aborted)
        setError(cause instanceof Error ? cause.message : "Source lookup failed.")
    } finally {
      if (!lifetime.signal.aborted && !ctx.signal.aborted) setBusy(false)
    }
  }

  function search() {
    return run(async (signal) => {
      setResult(undefined)

      const found = await props.session.server.client.experimental.iosSimulator.sourceCandidates(
        { sessionID: props.session.id, identifier: props.identifier },
        { signal },
      )

      signal.throwIfAborted()
      setResult(found)
    })
  }

  function open(candidate: Candidate) {
    return run(async (signal) => {
      const file = props.screen.file
      const path = candidate.file

      if (!candidatePath(path) || file.absolute(path) || file.resolve(path) !== path)
        throw new Error("Candidate is outside the workspace.")

      const bytes = await props.session.server.client.file.read(
        { path, location: { directory: file.root } },
        { signal },
      )

      signal.throwIfAborted()
      const contents = await candidateContents(candidate, bytes)
      signal.throwIfAborted()

      const displayed = () => {
        const cached = file.get(path)?.content

        return cached?.type === "text" && cached.content.replace(/^\uFEFF/, "") === contents
      }

      if (!displayed()) await file.sync(path, { force: true, silent: true })
      signal.throwIfAborted()

      if (!displayed()) throw new Error("Workspace contents changed. Find source candidates again.")
      const provider = files()

      if (provider.status !== "active") throw new Error("Workspace files are unavailable.")
      file.selection.set(path, { start: candidate.line, end: candidate.line })
      provider.value.open(props.session, path, "select")
    })
  }

  return (
    <section class="grid gap-2" aria-label="Source candidates" aria-busy={busy()}>
      <Button size="small" disabled={busy() || !props.identifier.trim()} onClick={search}>
        Find source candidates
      </Button>
      <Show when={error()}>{(message) => <p role="alert">{message()}</p>}</Show>
      <Show when={result()}>
        {(found) => (
          <>
            <p role="status" class="text-12-regular">
              {found().candidates.length
                ? "Identifier matches only. Runtime identity is unverified."
                : "No candidates found."}
              {found().status === "incomplete" && " The workspace search was incomplete."}
            </p>
            <ul class="grid max-h-64 gap-2 overflow-auto">
              <For each={found().candidates.slice(0, 100)}>
                {(candidate) => (
                  <li>
                    <Button
                      size="small"
                      disabled={busy() || files().status !== "active"}
                      onClick={() => open(candidate)}
                    >
                      Candidate · {candidate.file}:{candidate.line}
                    </Button>
                    <pre class="overflow-x-auto text-12-regular">{candidate.snippet}</pre>
                  </li>
                )}
              </For>
            </ul>
          </>
        )}
      </Show>
    </section>
  )
}
