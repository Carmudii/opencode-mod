import { ScrollView } from "@opencode/ui/scroll-view"
import { createMediaQuery } from "@solid-primitives/media"
import { createEffect, Show } from "solid-js"
import { Spinner } from "@opencode/ui/spinner"
import { Button } from "@opencode/ui/button"
import { usePlatform } from "@/runtime/platform/platform"
import { useLanguage } from "@/runtime/i18n/language"
import { useServers } from "@/runtime/server/registry"
import { useLayout } from "@/shell/state/layout"
import { useTabs } from "@/shell/tabs/tabs"
import { createHomeController } from "./model"
import { createHomeProjectsController } from "./projects/controller"
import { HomeUtilityNav } from "./projects/view"
import { HomeProjects } from "./projects/region"
import { createHomeScrollController } from "./scroll"
import { createHomeSessionSearchController } from "./sessions/search"
import { createHomeSessionsController } from "./sessions/controller"
import { HomeSessions } from "./sessions/region"

export function Home() {
  const platform = usePlatform()

  return (
    <Show when={platform.platform === "web"} fallback={<DesktopHome />}>
      <WebHome />
    </Show>
  )
}

function WebHome() {
  const platform = usePlatform()
  const language = useLanguage()
  const layout = useLayout()
  const servers = useServers()
  const tabs = useTabs()
  const home = createHomeController()
  const projects = createHomeProjectsController(home)
  let opening = false

  createEffect(() => {
    if (platform.temporary || opening || !layout.ready() || !servers.hydrated() || !tabs.ready()) return

    if (!home.server.focused() || !home.project.draftDirectory()) return
    opening = true
    home.project.openNewChat()
  })

  return (
    <div class="web-home-empty flex min-h-0 flex-1 self-stretch flex-col items-center justify-center gap-6 p-6 bg-v2-background-bg-base">
      <h1 class="web-welcome-heading">{language.t("sidebar.welcome")}</h1>
      <Show when={!platform.temporary && servers.hydrated() && !home.project.draftDirectory()} fallback={<Spinner />}>
        <Show when={home.server.focused()}>
          {(server) => (
            <Button icon="folder-add-left" onClick={() => projects.project.choose(server())}>
              {language.t("home.project.add")}
            </Button>
          )}
        </Show>
      </Show>
    </div>
  )
}

function DesktopHome() {
  const mobile = createMediaQuery("(max-width: 767px)")
  const home = createHomeController()
  const projects = createHomeProjectsController(home)
  const sessions = createHomeSessionsController(home)
  const search = createHomeSessionSearchController(home, sessions)
  const scroll = createHomeScrollController(sessions.data.groups)

  return (
    <div
      data-slot="home-panel"
      class={`
        mx-[var(--shell-inline-inset,8px)] mb-[var(--shell-bottom-inset,8px)] mt-[var(--shell-top-inset,8px)] flex min-h-0 flex-1 flex-col self-stretch overflow-hidden rounded-[10px]
        bg-v2-background-bg-base shadow-[var(--v2-elevation-raised)]
      `}
    >
      <Show when={mobile()}>
        <div class="relative z-40 -mb-3 shrink-0 px-3 pt-3">
          <HomeProjects projects={projects} scroll={scroll} dropdown />
        </div>
      </Show>
      <ScrollView
        class="min-h-0 flex-1 [container-type:size]"
        thumbContainer={scroll.viewport.thumbTrack()}
        thumbHoverTarget={scroll.viewport.hoverTarget()}
        viewportRef={scroll.viewport.setViewport}
        onScroll={(event) => scroll.viewport.update(event.currentTarget.scrollTop)}
        onWheel={scroll.viewport.containOuterWheel}
      >
        <div
          class={`
            mx-auto grid min-h-full w-full max-w-[1080px] grid-rows-[auto_minmax(0,1fr)] gap-4 px-3
            max-md:grid-rows-[minmax(0,1fr)] lg:grid-cols-[280px_minmax(0,720px)] lg:grid-rows-1 lg:gap-8 lg:px-6
          `}
        >
          <Show when={!mobile()}>
            <HomeProjects projects={projects} scroll={scroll} />
          </Show>
          <HomeSessions sessions={sessions} search={search} scroll={scroll} />
        </div>
      </ScrollView>
      <div class="hidden shrink-0 px-3 py-2 md:block lg:hidden">
        <HomeUtilityNav
          class="flex"
          onOpenSettings={projects.utility.settings}
          onOpenHelp={projects.utility.help}
          language={projects.copy.language}
        />
      </div>
    </div>
  )
}
