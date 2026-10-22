import { Show } from "solid-js"
import { createStore } from "solid-js/store"
import { Icon } from "@opencode/ui/icon"
import { IconButton } from "@opencode/ui/icon-button"
import { Checkbox } from "@opencode/ui/checkbox"
import { Tooltip } from "@opencode/ui/tooltip"
import { usePlatform } from "@/runtime/platform/platform"
import { leaveTemporaryWindow } from "@/runtime/platform/temporary-window"
import { openTemporarySession } from "@/runtime/platform/temporary-session"
import type { ServerConnection } from "@/runtime/server/registry"
import { useLanguage } from "@/runtime/i18n/language"
import { useCommand } from "@/shell/commands/command"
import { useToast } from "@/shell/notifications/toast"

export function TemporaryWindowControl(props: {
  connection?: ServerConnection.HttpBase
  directory?: string
  newConversation: boolean
}) {
  const platform = usePlatform()
  const language = useLanguage()
  const command = useCommand()
  const showToast = useToast()
  const [state, setState] = createStore({ busy: false })

  const start = () => {
    if (!props.newConversation || !props.connection || state.busy) return
    openTemporarySession({
      parent: props.connection,
      directory: props.directory,
      locale: language.locale(),
      failed: (kind, retry) => {
        showToast({
          variant: "error",
          title: language.t(kind === "close" ? "temporary.closeFailed" : "temporary.failed"),
          description: kind === "open" ? language.t("temporary.unavailable") : undefined,
          actions: retry ? [{ label: language.t("common.retry"), onClick: retry }] : undefined,
        })
      },
    })
  }

  const end = async () => {
    if (state.busy) return
    setState("busy", true)

    try {
      await platform.closeTemporary?.()

      if (window.name === "opencode.temporary") leaveTemporaryWindow({ released: true })
    } catch {
      showToast({ variant: "error", title: language.t("temporary.closeFailed") })
    } finally {
      setState("busy", false)
    }
  }

  command.register("temporary-window", () =>
    platform.platform === "web" && !platform.temporary && props.newConversation && props.connection
      ? [
          {
            id: "session.temporary",
            title: language.t("temporary.new"),
            category: language.t("command.category.file"),
            onSelect: () => void start(),
          },
        ]
      : [],
  )

  return (
    <Show when={platform.platform === "web" && (props.newConversation || platform.temporary)}>
      <div class="flex shrink-0 items-center gap-1 [app-region:no-drag]">
        <Show
          when={!props.newConversation && platform.temporary}
          fallback={
            <Tooltip value={language.t(state.busy ? "temporary.starting" : "temporary.description")}>
              <div class="flex h-7 items-center rounded-md px-2">
                <Checkbox
                  checked={platform.temporary === true}
                  disabled={state.busy || (!platform.temporary && !props.connection)}
                  onChange={(checked) => void (checked ? start() : end())}
                >
                  {language.t("temporary.label")}
                </Checkbox>
              </div>
            </Tooltip>
          }
        >
          <Tooltip value={language.t("temporary.description")}>
            <span class="flex h-7 items-center gap-1.5 rounded-md border border-v2-border-border-muted px-2 text-v2-text-text-base">
              <Icon name="lock" />
              {language.t("temporary.label")}
            </span>
          </Tooltip>
          <Tooltip value={language.t("temporary.end")}>
            <IconButton
              icon={<Icon name="close" />}
              aria-label={language.t("temporary.end")}
              disabled={state.busy}
              onClick={() => void end()}
            />
          </Tooltip>
        </Show>
      </div>
    </Show>
  )
}
