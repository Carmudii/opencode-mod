import { createContext, createEffect, createRoot, For, on, onCleanup, useContext, type ParentProps } from "solid-js"
import { createStore } from "solid-js/store"
import { Icon } from "@opencode/ui/icon"
import { Toast, useToaster } from "@opencode/ui/toast"
import { useLanguage } from "@/runtime/i18n/language"

export type Upload = {
  id: string
  filename: string
  mime: string
  size: number
  loaded: number
  cancel: () => void
}

export function createUploadScope() {
  const [state, setState] = createStore<{ items: Upload[] }>({ items: [] })
  const controllers = new Map<string, AbortController>()
  let disposed = false

  return {
    items: () => state.items,
    /** Uploads outlive their composer, but never their private app scope. */
    async track<T>(
      input: Pick<Upload, "id" | "filename" | "mime" | "size">,
      work: (report: (loaded: number) => void, signal: AbortSignal) => Promise<T>,
    ): Promise<T | undefined> {
      if (disposed) return undefined
      const controller = new AbortController()
      controllers.set(input.id, controller)
      setState("items", (items) => [...items, { ...input, loaded: 0, cancel: () => controller.abort() }])

      try {
        const result = await work((loaded) => {
          if (disposed || controller.signal.aborted) return
          setState("items", (item) => item.id === input.id, "loaded", loaded)
        }, controller.signal)

        return disposed || controller.signal.aborted ? undefined : result
      } catch (error) {
        if (disposed || controller.signal.aborted) return undefined
        throw error
      } finally {
        controllers.delete(input.id)

        if (!disposed) setState("items", (items) => items.filter((item) => item.id !== input.id))
      }
    },
    dispose() {
      if (disposed) return
      disposed = true

      for (const controller of controllers.values()) controller.abort()
      controllers.clear()
      setState("items", [])
    },
  }
}

export const uploads = createUploadScope()

const UploadContext = createContext(uploads)

export function UploadProvider(props: ParentProps<{ temporary?: boolean }>) {
  const scope = props.temporary ? createUploadScope() : uploads

  if (props.temporary) onCleanup(scope.dispose)

  return <UploadContext.Provider value={scope}>{props.children}</UploadContext.Provider>
}

export function useUploads() {
  return useContext(UploadContext)
}

// Sonner builds toast content outside the app's Solid tree: no context and no owner. This host
// lives inside the providers, lends the toast its language instance, and gives the content a
// root of its own so progress stays reactive.
export function UploadToastHost() {
  const language = useLanguage()
  const uploads = useUploads()
  const toaster = useToaster()
  let active: { id: number; dispose: () => void } | undefined

  const dismiss = () => {
    if (!active) return
    toaster.dismiss(active.id)
    active.dispose()
    active = undefined
  }

  createEffect(
    on(
      () => uploads.items().length > 0,
      (uploading) => {
        if (!uploading) return dismiss()

        if (active) return

        const id = toaster.show(
          (props) =>
            createRoot((dispose) => {
              active = { id: props.toastId, dispose }

              return <UploadToast toastId={props.toastId} language={language} uploads={uploads} />
            }),
          { persistent: true, resize: () => uploads.items().length },
        )

        active ??= { id, dispose: () => {} }
      },
    ),
  )
  onCleanup(dismiss)

  return null
}

function UploadToast(props: {
  toastId: number
  language: ReturnType<typeof useLanguage>
  uploads: ReturnType<typeof useUploads>
}) {
  const percent = (item: Upload) => (item.size === 0 ? 100 : Math.floor((item.loaded / item.size) * 100))

  return (
    <Toast toastId={props.toastId}>
      <Toast.Content>
        <For each={props.uploads.items()}>
          {(item) => (
            <div data-component="upload-row">
              <div data-slot="upload-row-label">
                <span data-slot="upload-row-name" title={item.filename}>
                  {item.filename}
                </span>
                <span data-slot="upload-row-percent">
                  {props.language.t("prompt.toast.uploading.percent", { percent: percent(item) })}
                </span>
              </div>
              <div data-slot="upload-row-track">
                <div
                  data-component="upload-progress"
                  role="progressbar"
                  aria-label={item.filename}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={percent(item)}
                >
                  <div data-slot="upload-progress-bar" style={{ width: `${percent(item)}%` }} />
                </div>
                <button
                  type="button"
                  data-slot="upload-row-cancel"
                  aria-label={props.language.t("prompt.toast.uploading.cancelFile", { filename: item.filename })}
                  onClick={() => item.cancel()}
                >
                  <Icon name="outline-xmark" />
                </button>
              </div>
            </div>
          )}
        </For>
      </Toast.Content>
    </Toast>
  )
}
