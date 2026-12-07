import { lazy, onCleanup, Show, Suspense } from "solid-js"
import { LinkHandler, MenuItem, Panel, Style, type Plugin } from "@opencode/plugin/gui"
import { onIdle } from "@opencode/plugin/gui/builtin"
import { SimulatorSourceSelection, sourceDigest } from "./contract"
import type Simulator from "./index"
import fieldColors from "./field-colors.css?inline"
import { simulatorResumes } from "./resume"

const setup: Plugin.Setup<typeof Simulator> = (ctx) => {
  ctx.add(Style, fieldColors)
  const resume = simulatorResumes(() => ctx.tabs.list())
  const Reverse = lazy(() => import("./reverse"))
  const Inspector = lazy(() => import("./panel"))
  onCleanup(onIdle(() => void Inspector.preload()))
  const EditComment = lazy(() => import("./edit-comment"))

  ctx.add(LinkHandler, {
    priority: 1,
    match: (link) => link.origin === ctx.id && !!link.session && /^[\w-]{1,128}$/.test(link.href),
    open(link) {
      const session = ctx.sessions.current()
      const screen = ctx.screen.current()
      if (!session || session.key !== link.session?.key || !screen) return
      const card = screen.composer.notes(ctx.id).find((item) => item.href === link.href)
      if (!card) return
      ctx.dialogs.open((dialog) => (
        <Suspense>
          <EditComment session={session} screen={screen} id={card.commentID} onClose={() => dialog.close()} />
        </Suspense>
      ))
    },
  })

  const tab = {
    id: "main",
    group: "simulator",
    label: () => (
      <span class="flex items-center gap-2">
        <ctx.ui.Icon name="monitor" />
        {ctx.t("title")}
      </span>
    ),
    get title() {
      return ctx.t("title")
    },
  }

  ctx.add(MenuItem, (): MenuItem | undefined => {
    const session = ctx.sessions.current()

    if (!session) return

    return {
      id: "open",
      menu: "session.panel",
      icon: "monitor",
      title: ctx.t("title"),
      run: () => ctx.layout.open(`${ctx.id}:main`, session, { tab: "select" }),
    }
  })
  ctx.provide(SimulatorSourceSelection, {
    title: "Find simulator components for selection",
    async run(session, { contents, ...range }) {
      const sha256 = await sourceDigest(contents)
      await ctx.stores.reverse(session).set({ ...range, sha256 })
      ctx.layout.open(ctx.id + ":source", session, { tab: "select" })
    },
  })
  ctx.add(Panel, {
    id: "main",
    region: "side",
    mobile: {
      get title() {
        return ctx.t("title")
      },
      kind: "menu",
      cached: true,
      order: 45,
      icon: "monitor",
    },
    list: (input) => [
      ...(input.open.includes("main") ? [tab] : []),
      ...(input.open.includes("source") ? [{ id: "source", title: "Simulator source targets" }] : []),
    ],
    render: (props) => (
      <Suspense>
        <Show keyed when={props.session.visit}>
          {(_visit) =>
            props.tab.id === "source" ? (
              <Reverse {...props} />
            ) : (
              <Show keyed when={resume(props.session)}>
                {(state) => <Inspector {...props} resume={state} />}
              </Show>
            )
          }
        </Show>
      </Suspense>
    ),
  })
}

export default setup
