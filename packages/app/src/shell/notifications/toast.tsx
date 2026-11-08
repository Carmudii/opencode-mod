import { Icon, type IconProps } from "@opencode/ui/icon"
import {
  Toast,
  createToastScope,
  ToastScopeProvider,
  useToastScope,
  useToaster,
  showToast,
  type ToastOptions,
} from "@opencode/ui/toast"
import { onCleanup, Show, type ParentProps } from "solid-js"
import { usePlatform } from "@/runtime/platform/platform"
import { UploadProvider } from "@/composer/attachments/uploads"
import { createEffect } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { acknowledgeLocalStorageNotice, localStorageNoticePending } from "@/runtime/persistence/storage"

type AppToastOptions = Omit<ToastOptions, "icon"> & {
  icon?: IconProps["name"]
}

export function ToastRegion() {
  const platform = usePlatform()
  const language = useLanguage()
  createEffect(() => {
    if (platform.temporary || !localStorageNoticePending()) return
    acknowledgeLocalStorageNotice()
    showAppToast({
      variant: "error",
      title: language.t("toast.storage.writeFailed.title"),
      description: language.t("toast.storage.writeFailed.description"),
    })
  })

  return (
    <Show when={platform.active?.() ?? true}>
      <Toast.Region />
    </Show>
  )
}

export function NotificationProvider(props: ParentProps) {
  const platform = usePlatform()
  const scope = platform.temporary ? createToastScope() : undefined

  if (scope) onCleanup(scope.dispose)

  return (
    <ToastScopeProvider value={scope}>
      <UploadProvider temporary={platform.temporary}>{props.children}</UploadProvider>
    </ToastScopeProvider>
  )
}

/** Capture during owner initialization so asynchronous callbacks keep their original lifetime. */
export function useToast() {
  const scope = useToastScope()

  if (!scope) return showAppToast

  return (options: AppToastOptions | string) => scope.showToast(appToastOptions(options))
}

export function useDismissToast() {
  return useToaster().dismiss
}

function showAppToast(options: AppToastOptions | string) {
  return showToast(appToastOptions(options))
}

function appToastOptions(options: AppToastOptions | string): ToastOptions | string {
  // SAFETY: the public shorthand is a string; object inputs have the AppToastOptions contract.
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- discriminate the declared public union
  if (typeof options === "string") return options

  return {
    ...options,
    icon: resolveIcon(options.icon, options.variant),
    actions: options.actions?.map((action) => ({
      ...action,
      variant: action.onClick === "dismiss" ? "secondary" : "primary",
    })),
  }
}

export { showAppToast as showToast }

function resolveIcon(icon: IconProps["name"] | undefined, variant: ToastOptions["variant"]) {
  const name = icon ?? (variant === "success" ? "check" : undefined)

  if (!name) return undefined

  // Solid resolves JSX accessors under the toast's render owner, not this imperative call site.
  return () => <Icon name={name} />
}
