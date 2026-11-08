import { Button } from "@opencode/ui/button"
import { artifactKind } from "@opencode/util/artifact"
import { encodeFilePath } from "@opencode/util/path"
import { createMemo, createSignal, ErrorBoundary, Match, Switch } from "solid-js"
import { createLatest, usePlugin } from "@opencode/plugin/gui"
import ArtifactView from "./artifact-view"
import type { FilePreviewProps } from "@opencode/plugin/gui/file"

/** Reads through the screen's file model so byte limits, binary detection and workspace changes stay shared. */
export default function FilePreview(props: FilePreviewProps) {
  const ctx = usePlugin()
  const [retry, setRetry] = createSignal(0)

  const source = createMemo(() => ({
    files: props.screen.file,
    // Files accepts links; escape literal Git names before its URL normalization decodes them once.
    path: encodeFilePath(props.path),
    directory: props.session.directory,
    visit: props.session.visit,
    revision: props.revision,
    retry: retry(),
  }))

  const loaded = createLatest(source, async (input) => {
    await input.files.sync(input.path, { force: true, silent: true })

    return { path: input.path, directory: input.directory }
  })

  const file = () => {
    const value = loaded.latest

    if (loaded.loading || value?.path !== source().path || value.directory !== props.session.directory) return undefined

    return props.screen.file.get(source().path)
  }

  const failed = () => loaded.error || file()?.error

  return (
    <div class="flex h-full min-h-0 flex-1 flex-col overflow-hidden" role="region" aria-label={ctx.t("preview.title")}>
      <Switch>
        <Match when={loaded.loading}>
          <p class="px-4 py-3 text-text-weak" role="status">
            {ctx.t("common.loading")}
          </p>
        </Match>
        <Match when={failed()}>
          <div class="px-4 py-3">
            <p role="alert" class="text-text-weak">
              {ctx.t("preview.failed")}
            </p>
            <p class="text-text-weak">{file()?.error}</p>
            <Button size="small" onClick={() => setRetry((value) => value + 1)}>
              {ctx.t("preview.retry")}
            </Button>
          </div>
        </Match>
        <Match when={file()?.loaded ? file()?.content : undefined}>
          {(content) => (
            <Switch fallback={<p class="px-4 py-3 text-text-weak">{ctx.t("preview.unsupported")}</p>}>
              <Match when={content().type === "binary" || artifactKind(props.path) !== "text"}>
                <ErrorBoundary
                  fallback={
                    <p class="px-4 py-3 text-text-weak" role="alert">
                      {ctx.t("preview.failed")}
                    </p>
                  }
                >
                  <ArtifactView
                    session={props.session}
                    screen={props.screen}
                    path={props.screen.file.resolve(source().path)}
                    content={content()}
                  />
                </ErrorBoundary>
              </Match>
            </Switch>
          )}
        </Match>
      </Switch>
    </div>
  )
}
