import { Button } from "@opencode/ui/button"
import { For, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { usePlugin } from "@opencode/plugin/gui"
import type Review from "./index"
import type { GitModel } from "./git-model"

export function GitBranches(props: { model: GitModel }) {
  const ctx = usePlugin<typeof Review>()
  const model = props.model
  const [state, setState] = createStore({ name: "", start: "", switch: true, filter: "" })

  const branches = () =>
    (model.branches.latest?.data ?? []).filter((branch) =>
      branch.name.toLowerCase().includes(state.filter.trim().toLowerCase()),
    )

  return (
    <div class="git-workspace-section">
      <input
        type="search"
        aria-label={ctx.t("workspace.filterBranches")}
        placeholder={ctx.t("workspace.filterBranches")}
        value={state.filter}
        onInput={(event) => setState("filter", event.currentTarget.value)}
      />
      <ul class="git-workspace-list">
        <For each={branches()}>
          {(branch) => (
            <li>
              <div class="git-workspace-item-copy">
                <strong>{branch.name}</strong>
                <small>{branch.upstream ?? branch.hash.slice(0, 10)}</small>
              </div>
              <Show
                when={!branch.current}
                fallback={<span class="git-workspace-badge">{ctx.t("workspace.current")}</span>}
              >
                <Show
                  when={!branch.remote}
                  fallback={
                    <Button
                      size="small"
                      disabled={model.busy()}
                      onClick={() =>
                        setState({ start: branch.ref, name: branch.name.slice(branch.name.indexOf("/") + 1) })
                      }
                    >
                      {ctx.t("workspace.branchFrom")}
                    </Button>
                  }
                >
                  <Button
                    size="small"
                    disabled={model.busy()}
                    onClick={() =>
                      model.confirm({
                        label: ctx.t("workspace.switch"),
                        detail: ctx.t("workspace.switchConfirm", { name: branch.name }),
                        request: () => model.api().branch.switch({ location: model.location, name: branch.name }),
                      })
                    }
                  >
                    {ctx.t("workspace.switch")}
                  </Button>
                </Show>
              </Show>
            </li>
          )}
        </For>
      </ul>
      <Show when={model.branches.latest && !branches().length}>
        <p class="git-workspace-empty">{ctx.t("workspace.noBranches")}</p>
      </Show>
      <form
        class="git-workspace-form"
        onSubmit={(event) => {
          event.preventDefault()
          const name = state.name.trim()
          const startPoint = state.start.trim() || undefined
          const switchBranch = state.switch

          if (!name) return
          model.confirm({
            label: ctx.t("workspace.createBranch"),
            detail: ctx.t(switchBranch ? "workspace.createSwitchConfirm" : "workspace.createBranchConfirm", { name }),
            request: () =>
              model.api().branch.create({ location: model.location, name, startPoint, switch: switchBranch }),
            done: () => setState({ name: "", start: "" }),
          })
        }}
      >
        <label>
          {ctx.t("workspace.branchName")}
          <input required value={state.name} onInput={(event) => setState("name", event.currentTarget.value)} />
        </label>
        <label>
          {ctx.t("workspace.startPoint")}
          <input
            value={state.start}
            placeholder={ctx.t("workspace.currentHead")}
            onInput={(event) => setState("start", event.currentTarget.value)}
          />
        </label>
        <label class="git-workspace-check">
          <input
            type="checkbox"
            checked={state.switch}
            onChange={(event) => setState("switch", event.currentTarget.checked)}
          />
          {ctx.t("workspace.switchAfterCreate")}
        </label>
        <Button type="submit" size="small" disabled={model.busy() || !state.name.trim()}>
          {ctx.t("workspace.createBranch")}
        </Button>
      </form>
    </div>
  )
}

export function GitRemotes(props: { model: GitModel }) {
  const ctx = usePlugin<typeof Review>()
  const model = props.model
  const [state, setState] = createStore({ name: "", url: "", remote: "", branch: "" })
  const remotes = () => model.remotes.latest?.data ?? []
  const remote = () => remotes().find((item) => item.name === state.remote)?.name ?? remotes()[0]?.name ?? ""

  return (
    <div class="git-workspace-section">
      <ul class="git-workspace-list">
        <For each={remotes()}>
          {(item) => (
            <li>
              <div class="git-workspace-item-copy">
                <strong>{item.name}</strong>
                <small>{ctx.t("workspace.fetchURL", { url: item.fetchURL })}</small>
                <small>{ctx.t("workspace.pushURL", { url: item.pushURL })}</small>
              </div>
              <Button
                size="small"
                variant="ghost"
                disabled={model.busy()}
                aria-label={ctx.t("workspace.removeRemoteName", { name: item.name })}
                onClick={() =>
                  model.confirm({
                    label: ctx.t("workspace.removeRemote"),
                    danger: true,
                    detail: ctx.t("workspace.removeRemoteConfirm", { name: item.name }),
                    request: () => model.api().remote.remove({ location: model.location, name: item.name }),
                  })
                }
              >
                {ctx.t("workspace.removeRemote")}
              </Button>
            </li>
          )}
        </For>
      </ul>
      <Show when={model.remotes.latest && !remotes().length}>
        <p class="git-workspace-empty">{ctx.t("workspace.noRemotes")}</p>
      </Show>
      <Show when={remotes().length}>
        <div class="git-workspace-form">
          <label>
            {ctx.t("workspace.remote")}
            <select value={remote()} onChange={(event) => setState("remote", event.currentTarget.value)}>
              <For each={remotes()}>{(item) => <option value={item.name}>{item.name}</option>}</For>
            </select>
          </label>
          <label>
            {ctx.t("workspace.remoteBranch")}
            <input
              value={state.branch}
              placeholder={model.statusValue()?.branch ?? ctx.t("workspace.branchName")}
              onInput={(event) => setState("branch", event.currentTarget.value)}
            />
          </label>
          <p class="git-workspace-muted">{ctx.t("workspace.syncHelp")}</p>
          <div class="git-workspace-actions">
            <For each={["fetch", "pull", "push"] as const}>
              {(operation) => (
                <Button
                  size="small"
                  disabled={
                    model.busy() ||
                    model.remotes.loading ||
                    !remote() ||
                    (operation !== "fetch" && !!model.statusValue()?.detached)
                  }
                  onClick={() => {
                    const name = remote()
                    const branch = state.branch.trim() || model.statusValue()?.branch

                    const action = {
                      label: ctx.t(`workspace.${operation}`),
                      detail: ctx.t(`workspace.${operation}Confirm`, { remote: name, branch: branch ?? "" }),
                      request: () =>
                        model
                          .api()
                          [
                            operation
                          ]({ location: model.location, remote: name, branch: operation === "fetch" ? state.branch.trim() || undefined : branch }),
                    }

                    if (operation === "fetch") {
                      model.execute(action)

                      return
                    }

                    model.confirm(action)
                  }}
                >
                  {ctx.t(`workspace.${operation}`)}
                </Button>
              )}
            </For>
          </div>
        </div>
      </Show>
      <form
        class="git-workspace-form"
        onSubmit={(event) => {
          event.preventDefault()
          const name = state.name.trim()
          const url = state.url.trim()

          if (!name || !url) return
          model.execute({
            label: ctx.t("workspace.addRemote"),
            request: () => model.api().remote.add({ location: model.location, name, url }),
            done: () => setState({ name: "", url: "" }),
          })
        }}
      >
        <label>
          {ctx.t("workspace.remoteName")}
          <input required value={state.name} onInput={(event) => setState("name", event.currentTarget.value)} />
        </label>
        <label>
          {ctx.t("workspace.remoteURL")}
          <input required value={state.url} onInput={(event) => setState("url", event.currentTarget.value)} />
        </label>
        <Button type="submit" size="small" disabled={model.busy() || !state.name.trim() || !state.url.trim()}>
          {ctx.t("workspace.addRemote")}
        </Button>
      </form>
    </div>
  )
}

export function GitStashes(props: { model: GitModel }) {
  const ctx = usePlugin<typeof Review>()
  const model = props.model
  const [state, setState] = createStore({ message: "", untracked: false })

  return (
    <div class="git-workspace-section">
      <form
        class="git-workspace-form"
        onSubmit={(event) => {
          event.preventDefault()
          const message = state.message.trim() || undefined
          const includeUntracked = state.untracked
          model.confirm({
            label: ctx.t("workspace.createStash"),
            detail: ctx.t(includeUntracked ? "workspace.stashUntrackedConfirm" : "workspace.stashConfirm"),
            request: () => model.api().stash.create({ location: model.location, message, includeUntracked }),
            done: () => setState("message", ""),
          })
        }}
      >
        <label>
          {ctx.t("workspace.stashMessage")}
          <input value={state.message} onInput={(event) => setState("message", event.currentTarget.value)} />
        </label>
        <label class="git-workspace-check">
          <input
            type="checkbox"
            checked={state.untracked}
            onChange={(event) => setState("untracked", event.currentTarget.checked)}
          />
          {ctx.t("workspace.includeUntracked")}
        </label>
        <Button
          type="submit"
          size="small"
          disabled={model.busy() || !model.entries().some((entry) => state.untracked || !entry.untracked)}
        >
          {ctx.t("workspace.createStash")}
        </Button>
      </form>
      <p class="git-workspace-muted">{ctx.t("workspace.stashHelp")}</p>
      <ul class="git-workspace-list">
        <For each={model.stashes.latest?.data ?? []}>
          {(stash) => (
            <li>
              <div class="git-workspace-item-copy">
                <strong>{stash.message}</strong>
                <small>
                  {stash.ref} · {stash.hash.slice(0, 10)}
                </small>
              </div>
              <div class="git-workspace-actions">
                <Button
                  size="small"
                  variant="outline"
                  disabled={model.busy() || model.stashes.loading}
                  aria-label={ctx.t("workspace.applyStashName", { name: stash.ref })}
                  onClick={() =>
                    model.confirm({
                      label: ctx.t("workspace.applyStash"),
                      detail: ctx.t("workspace.applyStashConfirm", { name: stash.ref, message: stash.message }),
                      request: () => model.api().stash.apply({ location: model.location, ref: stash.hash }),
                    })
                  }
                >
                  {ctx.t("workspace.applyStash")}
                </Button>
              </div>
            </li>
          )}
        </For>
      </ul>
      <Show when={model.stashes.latest && !model.stashes.latest.data.length}>
        <p class="git-workspace-empty">{ctx.t("workspace.noStashes")}</p>
      </Show>
    </div>
  )
}
