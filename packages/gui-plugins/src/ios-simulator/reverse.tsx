import { createSignal, For, Show } from "solid-js"
import { createKeyed, createLatest, type PanelProps, usePlugin } from "@opencode/plugin/gui"
import { Button } from "@opencode/ui/button"
import { TextInput } from "@opencode/ui/text-input"
import type Simulator from "./index"
import { sourceDigest } from "./contract"
import { capture } from "./api"
import { thumbnail } from "./review-evidence"

export default function Reverse(props: PanelProps) {
  const ctx = usePlugin<typeof Simulator>()
  const api = props.session.server.client.experimental.iosSimulator
  const range = () => ctx.stores.reverse(props.session).value

  const hash = createLatest(
    () => {
      const path = range()?.file
      const contents = path && props.screen.file.get(path)?.content?.content

      return contents === undefined ? undefined : { contents }
    },
    ({ contents }) => sourceDigest(contents),
  )

  const changed = () => !!hash.latest && hash.latest !== range()?.sha256

  const devices = createLatest(
    () => props.session.id,
    async (_, signal) => (await api.devices({ signal })).devices,
  )

  const [chosen, choose] = createSignal("")
  const udid = () => chosen() || ctx.stores.device(props.session).value?.udid || devices.latest?.[0]?.udid
  const [manualBundle, setBundle] = createSignal<string>()
  const bundle = () => manualBundle() ?? ctx.stores.bundles(props.session).value?.[udid() ?? ""] ?? ""

  const [query, search] = createSignal<{
    udid: string
    bundleId: string
    file: string
    startLine: number
    endLine: number
    sha256: string
  }>()

  const current = () => {
    const q = query()
    const r = range()

    return q &&
      r &&
      !hash.loading &&
      !changed() &&
      q.file === r.file &&
      q.sha256 === r.sha256 &&
      q.startLine === r.startLine &&
      q.endLine === r.endLine &&
      q.udid === udid() &&
      q.bundleId === bundle().trim()
      ? q
      : undefined
  }

  const results = createLatest(current, (input, signal) =>
    api.sourceTargets({ sessionID: props.session.id, ...input }, { signal }),
  )

  const [index, select] = createSignal<number>()

  const crop = createLatest(
    () => {
      const m = current() && !results.loading && !results.error && results.latest?.matches[index() ?? -1]
      const device = udid()

      return m && device ? { m, device } : undefined
    },
    async ({ m, device }, signal) => {
      const shot = await capture(api, device, signal)

      const elements = shot.elements.filter((element) => m.identifier && element.identifier === m.identifier)
      const element = elements[0]

      if (
        elements.length !== 1 ||
        !(["x", "y", "width", "height"] as const).every((key) => element[key] === m.frame[key])
      )
        throw new Error("The current capture has no unique accessibility element with this identifier and frame.")

      return thumbnail(shot, element)
    },
  )

  for (const request of [hash, devices, results, crop]) {
    createKeyed(
      () => request.error,
      (cause) => ctx.toast.show({ title: cause instanceof Error ? cause.message : String(cause), variant: "error" }),
    )
  }

  return (
    <section aria-label="Simulator source targets" class="sim-field-scope grid content-start gap-3 p-3">
      <strong>
        {range()?.file} · {range()?.startLine}–{range()?.endLine}
      </strong>
      <label>
        Simulator device{" "}
        <select
          value={udid()}
          onChange={(e) => {
            choose(e.currentTarget.value)
            setBundle(undefined)
            search(undefined)
          }}
        >
          <For each={devices.latest}>
            {(d) => (
              <option value={d.udid}>
                {d.name} · {d.udid}
              </option>
            )}
          </For>
        </select>
      </label>
      <label>
        App bundle ID
        <TextInput
          value={bundle()}
          onInput={(e) => {
            setBundle(e.currentTarget.value)
            search(undefined)
          }}
        />
      </label>
      <Button
        size="small"
        disabled={hash.loading || changed() || !udid() || !bundle().trim() || !range()?.file || results.loading}
        onClick={() => {
          const r = range(),
            device = udid()

          if (r && device) {
            select(undefined)
            search({ ...r, udid: device, bundleId: bundle().trim() })
          }
        }}
      >
        Find runtime matches
      </Button>
      <Show when={changed()}>
        <p role="status">The source file changed. Select its lines again to find current runtime matches.</p>
      </Show>
      <Show when={current() && !results.loading && !results.error && results.latest}>
        {(data) => (
          <>
            <Show when={!data().matches.length}>
              <p>No verified runtime matches for this selection.</p>
            </Show>
            <For each={data().matches}>
              {(m, i) => (
                <Button size="small" aria-pressed={index() === i()} onClick={() => select(i())}>
                  {m.identifier || m.kind} · {m.name} · root/{m.path.join("/")} · {m.source.startLine}:
                  {m.source.startColumn}–{m.source.endLine}:{m.source.endColumn}
                </Button>
              )}
            </For>
            <Show when={index() !== undefined && !crop.loading && !crop.error && crop.latest}>
              {(src) => <img alt="Selected runtime component" src={src()} />}
            </Show>
          </>
        )}
      </Show>
    </section>
  )
}
