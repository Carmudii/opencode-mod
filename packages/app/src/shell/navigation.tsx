import { createMemo, For, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { Button } from "@opencode/ui/button"
import { Icon } from "@opencode/ui/icon"
import { Menu } from "@opencode/ui/menu"
import { useLanguage } from "@/runtime/i18n/language"
import { usePlatform } from "@/runtime/platform/platform"
import { closeTemporarySession } from "@/runtime/platform/temporary-session"
import { createDraftComposerState } from "@/composer/state"
import { listClosedTabs } from "./tabs/closed"
import { useTabs } from "./tabs/tabs"
import { SessionProgressIndicatorV2 } from "@opencode/session-ui/v2/session-progress-indicator-v2"

export function SavedChatsMenu(props: { vertical?: boolean }) {
  const platform = usePlatform()
  const language = useLanguage()
  const tabs = useTabs()
  const [state, setState] = createStore({ saved: false })
  const draftDeletes = new Map<string, HTMLElement>()
  let menuContent: HTMLElement | undefined
  let trigger: HTMLButtonElement | undefined

  const drafts = createMemo(() =>
    tabs.store
      .filter((tab) => tab.type === "draft")
      .filter((tab) => {
        const composer = tabs.state(tab, "prompt", () => createDraftComposerState(tab.draftID))

        return (
          composer.ready() &&
          (composer.current().some((part) => part.type !== "text" || !!part.content.trim()) ||
            composer.context.items().length > 0)
        )
      }),
  )

  const pending = createMemo(() =>
    tabs.store.flatMap((tab) => {
      if (tab.type !== "session") return []
      const value = tabs.pendingSession(tab.server, tab.sessionId)

      return value ? [{ tab, value }] : []
    }),
  )

  const recent = createMemo(() => listClosedTabs(tabs.closed, tabs.store).filter((entry) => entry.info?.prompted))
  const hasSavedChats = () => drafts().length > 0 || pending().length > 0 || recent().length > 0

  return (
    <Menu
      modal={false}
      placement="bottom-start"
      gutter={6}
      open={state.saved}
      onOpenChange={(saved) => setState("saved", saved)}
    >
      <Menu.Trigger
        ref={trigger}
        as={Button}
        variant="ghost-muted"
        size="small"
        class={props.vertical ? "w-full justify-start" : undefined}
        icon="clock"
        aria-label={language.t("sidebar.savedChats")}
      >
        {props.vertical ? language.t("sidebar.savedChats") : undefined}
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content
          ref={menuContent}
          class="max-h-[60dvh] w-72 overflow-y-auto"
          dir={language.direction()}
          onCloseAutoFocus={(event) => {
            if (hasSavedChats()) return
            event.preventDefault()
            trigger?.focus()
          }}
        >
          <Show when={!hasSavedChats()}>
            <div role="status" class="px-3 py-2 text-v2-text-text-faint">
              {language.t("sidebar.savedChats.empty")}
            </div>
          </Show>
          <Show when={pending().length > 0}>
            <Menu.Group>
              <Menu.GroupLabel>{language.t("session.new.worktree.creating")}</Menu.GroupLabel>
              <For each={pending()}>
                {(entry) => (
                  <Menu.Item
                    onSelect={() => {
                      setState("saved", false)

                      if (!platform.temporary) closeTemporarySession()
                      tabs.select(entry.tab)
                    }}
                  >
                    <SessionProgressIndicatorV2 />
                    <span class="truncate" dir="auto">
                      {entry.value.message.text || language.t("session.tab.session")}
                    </span>
                  </Menu.Item>
                )}
              </For>
            </Menu.Group>
          </Show>
          <Show when={drafts().length > 0}>
            <Menu.Group>
              <Menu.GroupLabel>{language.t("sidebar.drafts")}</Menu.GroupLabel>
              <For each={drafts()}>
                {(tab, index) => {
                  const composer = tabs.state(tab, "prompt", () => createDraftComposerState(tab.draftID))
                  onCleanup(() => draftDeletes.delete(tab.draftID))

                  const title = () => {
                    const text = composer.ready()
                      ? composer
                          .current()
                          .flatMap((part) => (part.type === "text" ? [part.content] : []))
                          .join("")
                          .trim()
                      : ""

                    return text.slice(0, 80) || language.t("sidebar.draft", { number: index() + 1 })
                  }

                  return (
                    <div class="flex items-center">
                      <Menu.Item
                        class="min-w-0 flex-1"
                        style={{ height: "40px" }}
                        onSelect={() => {
                          setState("saved", false)

                          if (!platform.temporary) closeTemporarySession()
                          tabs.select(tab)
                        }}
                      >
                        <span class="flex min-w-0 flex-1 flex-col">
                          <span class="truncate" dir="auto">
                            {title()}
                          </span>
                          <span class="truncate text-xs text-v2-text-text-faint" dir="auto">
                            {tab.directory.split(/[\\/]/).filter(Boolean).at(-1)}
                          </span>
                        </span>
                      </Menu.Item>
                      <Menu.Item
                        ref={(element: HTMLElement) => draftDeletes.set(tab.draftID, element)}
                        style={{ height: "40px" }}
                        closeOnSelect={false}
                        aria-label={language.t("sidebar.deleteDraft", { name: title() })}
                        title={language.t("sidebar.deleteDraft", { name: title() })}
                        onSelect={() => {
                          const next = drafts()[index() + 1] ?? drafts()[index() - 1]
                          const focus = next ? draftDeletes.get(next.draftID) : menuContent
                          focus?.focus()
                          tabs.closeTab(
                            tabs.store.findIndex((item) => item.type === "draft" && item.draftID === tab.draftID),
                          )
                        }}
                      >
                        <Icon name="trash" />
                      </Menu.Item>
                    </div>
                  )
                }}
              </For>
            </Menu.Group>
          </Show>
          <Show when={recent().length > 0}>
            <Menu.Group>
              <Menu.GroupLabel>{language.t("home.recentlyClosed")}</Menu.GroupLabel>
              <For each={recent()}>
                {(entry) => (
                  <Menu.Item
                    onSelect={() => {
                      setState("saved", false)

                      if (!platform.temporary) closeTemporarySession()
                      tabs.reopenClosedTab(entry.tab, { append: true })
                    }}
                  >
                    <span class="truncate" dir="auto">
                      {entry.info?.title ?? language.t("session.tab.session")}
                    </span>
                  </Menu.Item>
                )}
              </For>
            </Menu.Group>
          </Show>
        </Menu.Content>
      </Menu.Portal>
    </Menu>
  )
}
