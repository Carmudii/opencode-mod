import Drawer from "@corvu/drawer"
import { createMediaQuery } from "@solid-primitives/media"
import { createEffect, createMemo, For, on, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { Button } from "@opencode/ui/button"
import { Icon } from "@opencode/ui/icon"
import { IconButton } from "@opencode/ui/icon-button"
import { Menu } from "@opencode/ui/menu"
import { Tooltip } from "@opencode/ui/tooltip"
import { useDialog } from "@opencode/ui/context/dialog"
import { useLanguage } from "@/runtime/i18n/language"
import { usePlatform } from "@/runtime/platform/platform"
import { closeTemporarySession, isTemporarySessionActive } from "@/runtime/platform/temporary-session"
import { createHomeController } from "@/home/model"
import { createHomeProjectsController } from "@/home/projects/controller"
import { HomeProjects } from "@/home/projects/region"
import { HomeUtilityNav } from "@/home/projects/view"
import { createHomeSessionsController } from "@/home/sessions/controller"
import { HomeSessions } from "@/home/sessions/region"
import { createHomeSessionSearchController } from "@/home/sessions/search"
import { createHomeScrollController } from "@/home/scroll"
import { createDraftComposerState } from "@/composer/state"
import { listClosedTabs } from "./tabs/closed"
import { useTabs } from "./tabs/tabs"
import { useLayout } from "./state/layout"
import { SessionProgressIndicatorV2 } from "@opencode/session-ui/v2/session-progress-indicator-v2"
import "./navigation.css"

function navigationScope() {
  const platform = usePlatform()
  const id = platform.temporary ? "chat-navigation-temporary" : "chat-navigation"

  // The ordinary app stays mounted while Temporary owns a separate root in this document.
  const root = platform.temporary
    ? document.querySelector<HTMLElement>("[data-temporary-root]")
    : document.getElementById("root")

  return {
    id,
    triggerID: `${id}-trigger`,
    trigger: () => {
      if (!platform.temporary && isTemporarySessionActive())
        return (
          document.querySelector<HTMLElement>("[data-temporary-root] #chat-navigation-temporary-trigger") ?? undefined
        )

      return root?.querySelector<HTMLElement>(`#${id}-trigger`) ?? undefined
    },
    mount: platform.temporary ? (root ?? undefined) : undefined,
  }
}

export function NavigationToggle() {
  const platform = usePlatform()
  const scope = navigationScope()
  const layout = useLayout()
  const language = useLanguage()
  const mobile = createMediaQuery("(max-width: 1279px)")

  return (
    <Show when={platform.platform === "web" && mobile()}>
      <IconButton
        id={scope.triggerID}
        class="titlebar-icon shrink-0"
        variant="ghost-muted"
        size="large"
        icon={<Icon name="menu" />}
        aria-label={language.t("sidebar.open")}
        aria-controls={platform.parentNavigation ? "chat-navigation" : scope.id}
        aria-expanded={platform.parentNavigation?.opened() ?? layout.mobileSidebar.opened()}
        onClick={() => (platform.parentNavigation ? platform.parentNavigation.open() : layout.mobileSidebar.open())}
      />
    </Show>
  )
}

export function Navigation() {
  const platform = usePlatform()
  const scope = navigationScope()
  const layout = useLayout()
  const language = useLanguage()
  const dialog = useDialog()
  const tabs = useTabs()
  const mobile = createMediaQuery("(max-width: 1279px)")
  const active = () => platform.active?.() !== false || (!platform.temporary && isTemporarySessionActive())

  const beforeNavigate = () => {
    if (!platform.temporary) closeTemporarySession()
  }

  const home = createHomeController()
  const projects = createHomeProjectsController(home, beforeNavigate)
  // The mounted composer owns Find and the palette. Sidebar search is reached through the Home shortcut.
  const shortcuts = () => false

  const sessions = createHomeSessionsController(home, shortcuts, () => {
    beforeNavigate()
    layout.mobileSidebar.hide()
  })

  const search = createHomeSessionSearchController(home, sessions, shortcuts)
  const scroll = createHomeScrollController(sessions.data.groups)

  const [state, setState] = createStore<{ close: HTMLButtonElement | undefined; saved: boolean }>({
    close: undefined,
    saved: false,
  })

  const draftDeletes = new Map<string, HTMLElement>()
  let menuContent: HTMLElement | undefined
  let newChatButton: HTMLButtonElement | undefined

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

  createEffect(
    on(
      layout.route,
      () => {
        search.query.close()

        if (!state.saved) layout.mobileSidebar.hide()
      },
      { defer: true },
    ),
  )

  createEffect(() => {
    if (!active() || !layout.home.searchFocus.pending()) return

    mobile() ? layout.mobileSidebar.open() : layout.sidebar.open()
    queueMicrotask(() => {
      if (layout.home.searchFocus.take()) search.query.focus()
    })
  })

  function close() {
    if (mobile()) {
      layout.mobileSidebar.hide()

      return
    }

    layout.sidebar.close()
    queueMicrotask(() => {
      if (active()) scope.trigger()?.focus()
    })
  }

  function newChat() {
    if (!active()) return

    if (!platform.temporary) closeTemporarySession()
    home.project.openNewChat()
    layout.mobileSidebar.hide()
  }

  function settings() {
    if (!platform.temporary) closeTemporarySession()
    layout.mobileSidebar.hide()
    projects.utility.settings()
  }

  function savedChats() {
    return (
      <Menu
        modal={false}
        placement="bottom-start"
        gutter={6}
        open={state.saved}
        onOpenChange={(saved) => setState("saved", saved)}
      >
        <Menu.Trigger as={Button} variant="ghost-muted" class="chat-navigation-saved" icon="clock">
          {language.t("sidebar.savedChats")}
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Content
            ref={menuContent}
            class="max-h-[60dvh] w-72 overflow-y-auto"
            dir={language.direction()}
            onCloseAutoFocus={(event) => {
              if (hasSavedChats()) return
              event.preventDefault()
              newChatButton?.focus()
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

  function content() {
    return (
      <nav id={scope.id} aria-label={language.t("sidebar.navigation")} class="chat-navigation" data-corvu-no-drag>
        <div class="chat-navigation-heading">
          <Show when={mobile()}>
            <IconButton
              ref={(element) => setState("close", element)}
              variant="ghost-muted"
              size="large"
              icon={<Icon name="chevron-left" class="rtl:rotate-180" />}
              aria-label={language.t("sidebar.close")}
              onClick={close}
            />
          </Show>
          <Button
            ref={newChatButton}
            class="flex-1 justify-start"
            variant="ghost-muted"
            icon="edit"
            onClick={newChat}
            disabled={!home.project.draftDirectory()}
          >
            {language.t("sidebar.newChat")}
          </Button>
        </div>
        <Show when={state.saved || hasSavedChats()}>{savedChats()}</Show>
        <div class="chat-navigation-projects">
          <HomeProjects projects={projects} scroll={scroll} compact />
        </div>
        <HomeSessions sessions={sessions} search={search} scroll={scroll} compact />
        <HomeUtilityNav
          class="chat-navigation-utilities flex"
          onOpenSettings={settings}
          onOpenHelp={projects.utility.help}
          language={language}
        />
      </nav>
    )
  }

  return (
    <Show
      when={mobile()}
      fallback={
        <aside class="chat-navigation-desktop" data-open={layout.sidebar.opened()}>
          <div class="chat-navigation-rail">
            <Tooltip
              value={language.t(layout.sidebar.opened() ? "sidebar.close" : "sidebar.open")}
              placement={language.direction() === "rtl" ? "left" : "right"}
            >
              <IconButton
                id={scope.triggerID}
                variant="ghost-muted"
                size="large"
                icon={<Icon name="menu" />}
                aria-label={language.t(layout.sidebar.opened() ? "sidebar.close" : "sidebar.open")}
                aria-controls={scope.id}
                aria-expanded={layout.sidebar.opened()}
                onClick={() => (layout.sidebar.opened() ? close() : layout.sidebar.open())}
              />
            </Tooltip>
            <Show when={!layout.sidebar.opened()}>
              <Tooltip
                value={language.t("sidebar.newChat")}
                placement={language.direction() === "rtl" ? "left" : "right"}
              >
                <IconButton
                  variant="ghost-muted"
                  size="large"
                  icon={<Icon name="edit" />}
                  aria-label={language.t("sidebar.newChat")}
                  onClick={newChat}
                  disabled={!home.project.draftDirectory()}
                />
              </Tooltip>
            </Show>
            <Tooltip value={language.t("sidebar.search")} placement={language.direction() === "rtl" ? "left" : "right"}>
              <IconButton
                variant="ghost-muted"
                size="large"
                icon={<Icon name="magnifying-glass" />}
                aria-label={language.t("sidebar.search")}
                onClick={() => layout.home.searchFocus.request()}
              />
            </Tooltip>
            <Show when={!layout.sidebar.opened()}>
              <div class="mt-auto">
                <Tooltip
                  value={language.t("sidebar.settings")}
                  placement={language.direction() === "rtl" ? "left" : "right"}
                >
                  <IconButton
                    variant="ghost-muted"
                    size="large"
                    icon={<Icon name="settings-gear" />}
                    aria-label={language.t("sidebar.settings")}
                    onClick={settings}
                  />
                </Tooltip>
              </div>
            </Show>
          </div>
          <div class="chat-navigation-panel" inert={!layout.sidebar.opened()} aria-hidden={!layout.sidebar.opened()}>
            {content()}
          </div>
        </aside>
      }
    >
      <Drawer
        open={layout.mobileSidebar.opened()}
        onOpenChange={(open) => (open ? layout.mobileSidebar.open() : layout.mobileSidebar.hide())}
        side={language.direction() === "rtl" ? "right" : "left"}
        initialFocusEl={state.close}
        finalFocusEl={scope.trigger()}
        onInitialFocus={(event) => {
          // The drawer can queue focus before a closing menu restores it. Keep the newer target.
          if (
            !active() ||
            !layout.mobileSidebar.opened() ||
            state.saved ||
            (event.currentTarget instanceof HTMLElement && event.currentTarget.contains(document.activeElement))
          ) {
            event.preventDefault()
          }
        }}
        onFinalFocus={(event) => {
          if (!active() || dialog.active || layout.route().type === "settings") {
            event.preventDefault()

            return
          }

          if (!platform.temporary && isTemporarySessionActive()) {
            event.preventDefault()
            scope.trigger()?.focus()
          }
        }}
        trapFocus={active() && !dialog.active}
        closeOnOutsideFocus={false}
        // The full-screen overlay blocks outside clicks. Avoid a second body pointer lock competing with dialogs.
        noOutsidePointerEvents={false}
      >
        <Drawer.Portal forceMount mount={scope.mount}>
          <Drawer.Overlay class="chat-navigation-overlay" />
          <Drawer.Content forceMount class="chat-navigation-drawer" dir={language.direction()}>
            <Drawer.Label class="sr-only">{language.t("sidebar.navigation")}</Drawer.Label>
            {content()}
          </Drawer.Content>
        </Drawer.Portal>
      </Drawer>
    </Show>
  )
}
