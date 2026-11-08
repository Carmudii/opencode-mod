import { FilePreview } from "@opencode/plugin/gui/file"
import { Button } from "@opencode/ui/button"
import { createMemo, For, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { usePlugin } from "@opencode/plugin/gui"
import type Review from "./index"
import type { GitModel } from "./git-model"

export function GitChanges(props: {
  model: GitModel
  onReview: (path: string) => void
  onPreview: (path: string) => void
}) {
  const ctx = usePlugin<typeof Review>()
  const model = props.model
  const [state, setState] = createStore({ filter: "", group: "all", page: 0 })

  const staged = createMemo(() =>
    model.entries().filter((entry) => !entry.conflicted && !entry.untracked && entry.index !== "."),
  )

  const unstaged = createMemo(() =>
    model.entries().filter((entry) => !entry.conflicted && (entry.untracked || entry.worktree !== ".")),
  )

  const conflicts = createMemo(() => model.entries().filter((entry) => entry.conflicted))

  const groups = createMemo(() => [
    { id: "all", count: model.entries().length, label: ctx.plural("workspace.files", model.entries().length) },
    { id: "staged", count: staged().length, label: ctx.plural("workspace.stagedFiles", staged().length) },
    { id: "unstaged", count: unstaged().length, label: ctx.plural("workspace.unstagedFiles", unstaged().length) },
    { id: "conflicts", count: conflicts().length, label: ctx.plural("workspace.conflictFiles", conflicts().length) },
  ])

  const filtered = createMemo(() => {
    const entries = () => {
      if (state.group === "staged") return staged()

      if (state.group === "unstaged") return unstaged()

      if (state.group === "conflicts") return conflicts()

      return model.entries()
    }

    const filter = state.filter.trim().toLowerCase()

    return filter
      ? entries().filter(
          (entry) => entry.path.toLowerCase().includes(filter) || entry.originalPath?.toLowerCase().includes(filter),
        )
      : entries()
  })

  // Bound the status DOM without changing the existing review's virtualized tree or diff viewer.
  const page = () => Math.min(state.page, Math.max(0, Math.ceil(filtered().length / 100) - 1))
  const visible = createMemo(() => filtered().slice(page() * 100, (page() + 1) * 100))

  return (
    <div class="git-workspace-section">
      <div class="git-workspace-actions">
        <For each={groups()}>
          {(group) => (
            <Button
              size="small"
              variant="ghost"
              aria-pressed={state.group === group.id}
              onClick={() => setState({ group: group.id, page: 0 })}
            >
              {group.label}
            </Button>
          )}
        </For>
      </div>
      <Show when={conflicts().length > 0}>
        <p class="git-workspace-warning">{ctx.t("workspace.conflictHelp")}</p>
      </Show>
      <div class="git-workspace-actions">
        <input
          type="search"
          aria-label={ctx.t("workspace.filterStatus")}
          placeholder={ctx.t("workspace.filterStatus")}
          value={state.filter}
          onInput={(event) => setState({ filter: event.currentTarget.value, page: 0 })}
        />
        <Button
          size="small"
          disabled={model.busy() || !unstaged().length}
          onClick={() => model.stage(unstaged().map((entry) => entry.path))}
        >
          {ctx.t("workspace.stageAll")}
        </Button>
        <Button
          size="small"
          disabled={model.busy() || !staged().length}
          onClick={() =>
            model.stage(
              staged().map((entry) => entry.path),
              true,
            )
          }
        >
          {ctx.t("workspace.unstageAll")}
        </Button>
      </div>
      <Show when={model.status.latest}>
        <Show
          when={filtered().length}
          fallback={
            <p class="git-workspace-empty">
              {ctx.t(model.entries().length ? "workspace.noMatches" : "workspace.clean")}
            </p>
          }
        >
          <ul class="git-workspace-file-list" aria-label={ctx.t("workspace.changes")}>
            <For each={visible()}>
              {(entry) => (
                <li class="git-workspace-file-row">
                  <code
                    class="git-workspace-xy"
                    title={ctx.t("workspace.xy", { index: entry.index, worktree: entry.worktree })}
                  >
                    {entry.untracked ? "??" : `${entry.index}${entry.worktree}`}
                  </code>
                  <button
                    class="git-workspace-path"
                    title={entry.originalPath ? `${entry.originalPath} → ${entry.path}` : entry.path}
                    aria-label={ctx.t("workspace.reviewFile", { path: entry.path })}
                    onClick={() => props.onReview(entry.path)}
                  >
                    {entry.path}
                    <Show when={entry.originalPath}>
                      <small>{ctx.t("workspace.renamedFrom", { path: entry.originalPath! })}</small>
                    </Show>
                  </button>
                  <Button
                    size="small"
                    variant="ghost"
                    aria-label={ctx.t("workspace.previewFile", { path: entry.path })}
                    disabled={
                      entry.worktree === "D" || entry.index === "D" || ctx.use(FilePreview)().status !== "active"
                    }
                    title={entry.worktree === "D" || entry.index === "D" ? ctx.t("view.deleted") : undefined}
                    onClick={() => props.onPreview(entry.path)}
                  >
                    {ctx.t("view.preview")}
                  </Button>
                  <Show
                    when={entry.conflicted}
                    fallback={
                      <>
                        <Show when={!entry.untracked && entry.index !== "."}>
                          <Button
                            size="small"
                            variant="ghost"
                            disabled={model.busy()}
                            aria-label={ctx.t("workspace.unstageFile", { path: entry.path })}
                            onClick={() => model.stage([entry.path], true)}
                          >
                            {ctx.t("workspace.unstage")}
                          </Button>
                        </Show>
                        <Show when={entry.untracked || entry.worktree !== "."}>
                          <Button
                            size="small"
                            variant="outline"
                            disabled={model.busy()}
                            aria-label={ctx.t("workspace.stageFile", { path: entry.path })}
                            onClick={() => model.stage([entry.path])}
                          >
                            {ctx.t("workspace.stage")}
                          </Button>
                        </Show>
                      </>
                    }
                  >
                    <Button
                      size="small"
                      variant="warning"
                      disabled={model.busy()}
                      aria-label={ctx.t("workspace.resolveFile", { path: entry.path })}
                      onClick={() =>
                        model.confirm({
                          label: ctx.t("workspace.resolve"),
                          detail: ctx.t("workspace.resolveConfirm", { path: entry.path }),
                          request: () => model.api().stage({ location: model.location, paths: [entry.path] }),
                        })
                      }
                    >
                      {ctx.t("workspace.resolve")}
                    </Button>
                  </Show>
                </li>
              )}
            </For>
          </ul>
          <Show when={filtered().length > 100}>
            <div class="git-workspace-actions git-workspace-pagination">
              <Button size="small" disabled={page() === 0} onClick={() => setState("page", page() - 1)}>
                {ctx.t("workspace.previous")}
              </Button>
              <span>{ctx.t("workspace.page", { page: page() + 1, total: Math.ceil(filtered().length / 100) })}</span>
              <Button
                size="small"
                disabled={(page() + 1) * 100 >= filtered().length}
                onClick={() => setState("page", page() + 1)}
              >
                {ctx.t("workspace.next")}
              </Button>
            </div>
          </Show>
        </Show>
      </Show>
      <form
        class="git-workspace-form"
        onSubmit={(event) => {
          event.preventDefault()
          const message = model.state.message.trim()

          if (!message || !staged().length || conflicts().length) return
          model.execute({
            label: ctx.t("workspace.commit"),
            request: () => model.api().commit({ location: model.location, message }),
            done: () => model.setState("message", ""),
          })
        }}
      >
        <label>
          {ctx.t("workspace.commitMessage")}
          <textarea
            rows={3}
            value={model.state.message}
            disabled={!!model.state.pending}
            placeholder={ctx.t("workspace.commitPlaceholder")}
            onInput={(event) => model.setState("message", event.currentTarget.value)}
          />
        </label>
        <p class="git-workspace-muted">{ctx.t("workspace.commitHelp")}</p>
        <Button
          type="submit"
          size="small"
          variant="submit"
          disabled={model.busy() || !model.state.message.trim() || !staged().length || !!conflicts().length}
        >
          {ctx.plural("workspace.commitFiles", staged().length)}
        </Button>
      </form>
    </div>
  )
}
