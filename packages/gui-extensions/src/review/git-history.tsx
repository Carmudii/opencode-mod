import type { GitWorkspace } from "@opencode/schema/git-workspace"
import { Button } from "@opencode/ui/button"
import { createMemo, For, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { createLatest, useExtension, type MountedSession, type SessionScreen } from "../sdk"
import type Review from "./index"
import type { GitModel } from "./git-model"
import { ReviewPanel } from "./panel"
import { reviewDiffKinds } from "./kinds"

export function GitHistory(props: { model: GitModel; session: MountedSession; screen: SessionScreen }) {
  const ctx = useExtension<typeof Review>()
  const model = props.model
  const [state, setState] = createStore<{ ref: string; commit?: GitWorkspace.Commit }>({ ref: model.state.logRef })

  const history = () => {
    const value = model.history.latest

    return value?.ref === model.state.logRef && value?.offset === model.state.offset ? value.data : undefined
  }

  return (
    <Show
      when={state.commit}
      keyed
      fallback={
        <div class="git-workspace-section">
          <form
            class="git-workspace-actions"
            onSubmit={(event) => {
              event.preventDefault()
              model.setState({ logRef: state.ref.trim(), offset: 0 })
            }}
          >
            <input
              aria-label={ctx.t("workspace.historyRef")}
              placeholder={ctx.t("workspace.currentHead")}
              value={state.ref}
              onInput={(event) => setState("ref", event.currentTarget.value)}
            />
            <Button size="small" type="submit" disabled={model.history.loading}>
              {ctx.t("workspace.showHistory")}
            </Button>
          </form>
          <ol class="git-workspace-list git-workspace-history">
            <For each={history()?.items ?? []}>
              {(commit) => (
                <li>
                  <button
                    class="git-workspace-commit"
                    onClick={() => setState("commit", commit)}
                    aria-label={ctx.t("workspace.viewCommit", { hash: commit.hash.slice(0, 10) })}
                  >
                    <strong>{commit.subject}</strong>
                    <small>
                      <code>{commit.hash.slice(0, 10)}</code> · {commit.authorName} ·{" "}
                      {new Date(commit.timestamp).toLocaleString(ctx.locale.locale())}
                    </small>
                  </button>
                </li>
              )}
            </For>
          </ol>
          <Show when={history() && !history()!.items.length}>
            <p class="git-workspace-empty">{ctx.t("workspace.noHistory")}</p>
          </Show>
          <div class="git-workspace-actions git-workspace-pagination">
            <Button
              size="small"
              disabled={model.history.loading || model.state.offset === 0}
              onClick={() => model.setState("offset", (offset) => Math.max(0, offset - 50))}
            >
              {ctx.t("workspace.previous")}
            </Button>
            <span>{ctx.t("workspace.historyPage", { page: Math.floor(model.state.offset / 50) + 1 })}</span>
            <Button
              size="small"
              disabled={model.history.loading || !history()?.hasMore}
              onClick={() => model.setState("offset", (offset) => offset + 50)}
            >
              {ctx.t("workspace.next")}
            </Button>
          </div>
        </div>
      }
    >
      {(commit) => (
        <GitCommitDiff
          model={model}
          session={props.session}
          screen={props.screen}
          commit={commit}
          onBack={() => setState("commit", undefined)}
        />
      )}
    </Show>
  )
}

function GitCommitDiff(props: {
  model: GitModel
  session: MountedSession
  screen: SessionScreen
  commit: GitWorkspace.Commit
  onBack: () => void
}) {
  const ctx = useExtension<typeof Review>()
  const controller = new AbortController()
  onCleanup(() => controller.abort())

  const [state, setState] = createStore<{
    revision: number
    filter: string
    selected?: string
    sidebar: boolean
    width: number
    error: string
  }>({
    revision: 0,
    filter: "",
    sidebar: !ctx.layout.narrow(),
    width: 220,
    error: "",
  })

  const query = createLatest(
    createMemo(() => ({ client: props.model.api(), revision: state.revision })),
    (source, signal) =>
      source.client.diff({ location: props.model.location, ref: props.commit.hash, context: 3 }, { signal }),
  )

  const diffs = createMemo(() => query.latest?.data ?? [])
  const kinds = createMemo(() => reviewDiffKinds(diffs()))
  const active = () => diffs().find((diff) => diff.file === state.selected)?.file ?? diffs()[0]?.file

  const error = () =>
    state.error ||
    (query.error instanceof Error ? query.error.message : query.error ? ctx.t("common.requestFailed") : undefined)

  return (
    <div class="git-workspace-commit-diff">
      <div class="git-workspace-actions">
        <Button size="small" onClick={props.onBack}>
          {ctx.t("workspace.backHistory")}
        </Button>
        <strong>{props.commit.subject}</strong>
        <code title={props.commit.hash}>{props.commit.hash.slice(0, 10)}</code>
      </div>
      <Show when={error()}>
        {(message) => (
          <p role="alert" class="git-workspace-error">
            {message()}
            <Button
              size="small"
              onClick={() => {
                setState("error", "")
                setState("revision", (revision) => revision + 1)
              }}
            >
              {ctx.t("workspace.refresh")}
            </Button>
          </p>
        )}
      </Show>
      <Show when={query.loading}>
        <p role="status">{ctx.t("loadingChanges")}</p>
      </Show>
      <ReviewPanel
        session={props.session}
        screen={props.screen}
        title={<span>{ctx.t("workspace.commitChanges")}</span>}
        empty={<p class="git-workspace-empty">{ctx.t("workspace.noCommitChanges")}</p>}
        diffs={diffs()}
        kinds={kinds()}
        diffsReady={!!query.latest}
        activeFile={active()}
        onSelectFile={(file) => setState("selected", file)}
        diffVersion={state.revision}
        loadDiff={(path) =>
          props.model
            .api()
            .diff(
              { location: props.model.location, ref: props.commit.hash, path, context: 3 },
              { signal: controller.signal },
            )
            .then((result) => result.data.find((diff) => diff.file === path))
            .catch((cause) => {
              if (controller.signal.aborted) return undefined
              setState("error", cause instanceof Error ? cause.message : ctx.t("common.requestFailed"))

              return undefined
            })
        }
        readFile={() => Promise.resolve(undefined)}
        diffStyle={ctx.stores.diff.value.diffStyle}
        onDiffStyleChange={(style) =>
          ctx.stores.diff.update((draft) => {
            draft.diffStyle = style
          })
        }
        state={{
          filter: () => state.filter,
          setFilter: (filter) => setState("filter", filter),
          expandMode: () => ctx.stores.panel.value.expandMode,
          setExpandMode: (mode) =>
            ctx.stores.panel.update((draft) => {
              draft.expandMode = mode
            }),
          sidebar: {
            opened: () => state.sidebar,
            width: () => state.width,
            transition: () => false,
            resize: (width) => setState("width", width),
            toggle: () => setState("sidebar", (open) => !open),
          },
        }}
      />
    </div>
  )
}
