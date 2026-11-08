import { Button } from "@opencode/ui/button"
import { FileComponentProvider, useFileComponent } from "@opencode/ui/context/file"
import { Dialog, DialogBody, DialogHeader, DialogTitleGroup } from "@opencode/ui/dialog"
import { ErrorBoundary, lazy, Show, Suspense } from "solid-js"
import { createKeyed, usePlugin } from "@opencode/plugin/gui"
import type Review from "./index"
import type { ReviewModel } from "./model"

export function GitWorkspaceButton(props: { review: ReviewModel }) {
  const ctx = usePlugin<typeof Review>()
  const fileComponent = useFileComponent()
  // Importing the panel or restoring Review never loads the Git workspace or makes Git workspace requests.
  const Workspace = lazy(() => import("./git-workspace"))

  return (
    <Show when={props.review.view().project?.vcs === "git"}>
      <Button
        size="small"
        variant="outline"
        icon="branch"
        class="review-git-trigger"
        aria-label={ctx.t("workspace.open")}
        onClick={() => {
          const session = props.review.view()

          ctx.dialogs.open((handle) => {
            const current = () => {
              const view = ctx.sessions.current()

              return view?.key === session.key && view.directory === session.directory && view.visit === session.visit
            }

            // Closing follows the captured routing context, including moves that keep the same session key.
            createKeyed(
              () => !current(),
              () => handle.close(),
            )

            return (
              <Show when={current()}>
                <div
                  class="contents"
                  on:keydown={(event) => {
                    // Native bubbling runs before document shortcuts, including from the dialog's Close button.
                    // Keep browser defaults for text carets and selects; Escape and Tab still reach the dialog.
                    if (event.key === "ArrowLeft" || event.key === "ArrowRight") event.stopPropagation()
                  }}
                >
                  <ErrorBoundary
                    fallback={(error) => (
                      <Dialog>
                        <DialogHeader>
                          <DialogTitleGroup title={ctx.t("workspace.title")} />
                        </DialogHeader>
                        <DialogBody>
                          <p role="alert">
                            {ctx.t("workspace.loadFailed")}
                            <Show when={error instanceof Error ? error.message : undefined}>
                              {(message) => <span>{message()}</span>}
                            </Show>
                          </p>
                        </DialogBody>
                      </Dialog>
                    )}
                  >
                    <Suspense
                      fallback={
                        <Dialog>
                          <DialogHeader>
                            <DialogTitleGroup title={ctx.t("workspace.title")} />
                          </DialogHeader>
                          <DialogBody>
                            <p role="status">{ctx.t("common.loading")}</p>
                          </DialogBody>
                        </Dialog>
                      }
                    >
                      <FileComponentProvider component={fileComponent}>
                        <Workspace
                          session={session}
                          screen={props.review.screen}
                          onChanged={() => {
                            if (current()) props.review.refresh()
                          }}
                          onReview={(path) => {
                            if (!current()) return
                            void props.review.setMode("git")
                            props.review.focusFile(path)
                            handle.close()
                          }}
                        />
                      </FileComponentProvider>
                    </Suspense>
                  </ErrorBoundary>
                </div>
              </Show>
            )
          })
        }}
      >
        {ctx.t("workspace.short")}
      </Button>
    </Show>
  )
}
