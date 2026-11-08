import { Button } from "@opencode/ui/button"
import { Dialog, DialogBody, DialogHeader, DialogTitleGroup } from "@opencode/ui/dialog"
import { createSignal, For, Match, Show, Switch } from "solid-js"
import { Style, usePlugin, type MountedSession, type SessionScreen } from "@opencode/plugin/gui"
import type Review from "./index"
import { createGitWorkspace, type GitTab } from "./git-model"
import { GitChanges } from "./git-changes"
import { GitBranches, GitRemotes, GitStashes } from "./git-controls"
import { GitHistory } from "./git-history"
import { WorkspaceFilePreview } from "./preview"
import styles from "./git-workspace.css?inline"

export default function GitWorkspace(props: {
  session: MountedSession
  screen: SessionScreen
  onChanged: () => void
  onReview: (path: string) => void
}) {
  const ctx = usePlugin<typeof Review>()
  ctx.add(Style, styles)
  const model = createGitWorkspace(props)
  const [preview, setPreview] = createSignal<string>()
  const tabs: GitTab[] = ["changes", "branches", "remotes", "history", "stashes"]

  return (
    <Dialog
      containerClass="git-workspace-container"
      class="git-workspace"
      preventBackdropDismiss={!!model.state.pending}
    >
      <DialogHeader>
        <DialogTitleGroup
          title={ctx.t("workspace.title")}
          description={model.statusValue()?.root ?? props.session.directory}
        />
      </DialogHeader>
      <DialogBody class="git-workspace-body">
        <div class="git-workspace-content">
          <div class="git-workspace-summary">
            <Show when={model.statusValue()}>
              {(status) => (
                <strong>
                  {status().branch ?? ctx.t(status().detached ? "workspace.detached" : "workspace.unborn")}
                </strong>
              )}
            </Show>
            <Show when={model.statusValue()?.upstream}>{(upstream) => <span>{upstream()}</span>}</Show>
            <Show when={model.statusValue()}>
              {(status) => (
                <span>{ctx.t("workspace.syncCounts", { ahead: status().ahead, behind: status().behind })}</span>
              )}
            </Show>
            <Button
              size="small"
              variant="ghost"
              disabled={!!model.state.pending || model.status.loading}
              onClick={model.refresh}
            >
              {ctx.t("workspace.refresh")}
            </Button>
          </div>
          <nav class="git-workspace-tabs" aria-label={ctx.t("workspace.sections")}>
            <For each={tabs}>
              {(tab) => (
                <Button
                  size="small"
                  variant="ghost"
                  aria-pressed={model.state.tab === tab}
                  disabled={!!model.state.pending || !!model.state.confirm}
                  onClick={() => model.setState({ tab, error: "", success: "" })}
                >
                  {ctx.t(`workspace.${tab}`)}
                </Button>
              )}
            </For>
          </nav>
          <Show when={!props.session.server.connected}>
            <p role="alert" class="git-workspace-error">
              {ctx.t("workspace.disconnected")}
            </p>
          </Show>
          <Show when={model.error()}>
            {(error) => (
              <div role="alert" class="git-workspace-error">
                <strong>{ctx.t("workspace.failed")}</strong>
                <p>{error()}</p>
                <Button
                  size="small"
                  disabled={!!model.state.pending}
                  onClick={() => {
                    model.setState("error", "")
                    model.refresh()
                  }}
                >
                  {ctx.t("workspace.refresh")}
                </Button>
              </div>
            )}
          </Show>
          <Show when={model.state.pending || model.status.loading || model.active().loading}>
            <p role="status" class="git-workspace-feedback">
              {model.state.pending
                ? ctx.t("workspace.running", { action: model.state.pending })
                : ctx.t("common.loading")}
            </p>
          </Show>
          <Show when={model.state.success && !model.state.pending}>
            <p role="status" class="git-workspace-feedback">
              {model.state.success}
            </p>
          </Show>
          <Show when={model.state.confirm}>
            {(action) => (
              <section class="git-workspace-confirm" aria-label={ctx.t("workspace.confirmAction")}>
                <strong>{action().label}</strong>
                <p>{action().detail}</p>
                <div class="git-workspace-actions">
                  <Button
                    size="small"
                    variant={action().danger ? "danger" : "submit"}
                    disabled={model.busy()}
                    onClick={() => model.execute(action())}
                  >
                    {ctx.t("workspace.confirm")}
                  </Button>
                  <Button size="small" onClick={() => model.setState("confirm", undefined)}>
                    {ctx.t("workspace.cancel")}
                  </Button>
                </div>
              </section>
            )}
          </Show>
          <div class="git-workspace-pane" inert={!!model.state.confirm || !!model.state.pending}>
            <Switch>
              <Match when={model.state.tab === "changes"}>
                <Show
                  when={preview()}
                  keyed
                  fallback={<GitChanges model={model} onReview={props.onReview} onPreview={setPreview} />}
                >
                  {(path) => (
                    <div class="git-workspace-file-preview">
                      <div class="git-workspace-actions">
                        <Button size="small" onClick={() => setPreview(undefined)}>
                          {ctx.t("workspace.backChanges")}
                        </Button>
                        <code class="git-workspace-preview-path">{path}</code>
                        <Button size="small" onClick={() => props.onReview(path)}>
                          {ctx.t("view.code")}
                        </Button>
                      </div>
                      <WorkspaceFilePreview
                        screen={props.screen}
                        session={props.session}
                        path={`${(model.statusValue()?.root ?? props.session.directory).replace(/[/\\]+$/, "")}/${path}`}
                      />
                    </div>
                  )}
                </Show>
              </Match>
              <Match when={model.state.tab === "branches"}>
                <GitBranches model={model} />
              </Match>
              <Match when={model.state.tab === "remotes"}>
                <GitRemotes model={model} />
              </Match>
              <Match when={model.state.tab === "history"}>
                <GitHistory model={model} session={props.session} screen={props.screen} />
              </Match>
              <Match when={model.state.tab === "stashes"}>
                <GitStashes model={model} />
              </Match>
            </Switch>
          </div>
        </div>
      </DialogBody>
    </Dialog>
  )
}
