import { batch, createMemo, createSignal, onCleanup, Show } from "solid-js"
import { createLatest, Style, usePanel, usePlugin, type PanelProps } from "@opencode/plugin/gui"
import { Button } from "@opencode/ui/button"
import { IconButton } from "@opencode/ui/icon-button"
import { Popover } from "@opencode/ui/popover"
import { SegmentedControl, SegmentedControlItem } from "@opencode/ui/segmented-control"
import { Select } from "@opencode/ui/select"
import { uuid } from "@opencode/util/uuid"
import { IosReview } from "@opencode/schema/ios-review"
import { capture } from "./api"
import Controls from "./controls"
import Hierarchy from "./hierarchy"
import InspectorCanvas, { type CommentAnchor } from "./inspector-canvas"
import type Simulator from "./index"
import { SimulatorLoading } from "./loading"
import type { LayoutState } from "./layout-overlay"
import Project from "./project"
import { ReviewTarget } from "./review"
import { matchingElement, type Component } from "./review-evidence"
import type { Capture, Detail, Mode, SimulatorResume } from "./resume"
import System from "./system"
import css from "./panel.css?inline"
import hierarchyCss from "./hierarchy.css?inline"
import layoutOverlayCss from "./layout-overlay.css?inline"

type Selection = { capture: Capture; element: Component; index?: number }
type Side = "hierarchy" | "properties"

const freshFor = 5_000

export default function Inspector(props: PanelProps & { resume: SimulatorResume }) {
  const ctx = usePlugin<typeof Simulator>()
  const panel = usePanel()
  ctx.add(Style, [css, hierarchyCss, layoutOverlayCss].join("\n"))
  const resume = props.resume
  const [mode, setMode] = createSignal<Mode>(resume.mode)
  const inspect = () => mode() === "Inspect"
  const [side, setSide] = createSignal<Side>()
  let treePane: HTMLElement | undefined
  let propertiesPane: HTMLElement | undefined
  let paneTrigger: HTMLElement | undefined
  const [tools, setTools] = createSignal(false)
  const [system, setSystem] = createSignal(false)
  const [drawing, draw] = createSignal(false)
  const [layout, setLayout] = createSignal<LayoutState>()
  const previous = resume.capture
  const target = resume.selection
  const index =
    previous && target?.udid === previous.udid && target.scene === previous.scene
      ? matchingElement(previous.shot, target)
      : undefined
  const [picked, select] = createSignal<Selection | undefined>(
    previous && index !== undefined ? { capture: previous, element: previous.shot.elements[index], index } : undefined,
  )
  const [hover, setHover] = createSignal<number>()
  const [anchor, setAnchor] = createSignal<CommentAnchor>()
  const [frozen, freeze] = createSignal<Capture>()
  const [attached, setAttached] = createSignal(false)
  const [scene, changeScene] = createSignal(resume.scene)
  const [detail, setDetail] = createSignal<Detail>(resume.detail)
  const [revision, refresh] = createSignal(resume.revision)
  const [discovery, rediscover] = createSignal(resume.discovery)
  onCleanup(() => {
    resume.scene = scene()
    resume.detail = detail()
    resume.mode = mode()
    resume.revision = revision()
    resume.discovery = discovery()
  })
  const [visible, setVisible] = createSignal(!document.hidden)
  const visibility = () => setVisible(!document.hidden)
  document.addEventListener("visibilitychange", visibility)
  onCleanup(() => document.removeEventListener("visibilitychange", visibility))

  const preference = () => ctx.stores.device(props.session)
  const api = () => props.session.server.client.experimental.iosSimulator
  const list = createLatest(
    () => panel.visible() && visible() && { api: api(), revision: discovery() },
    async (key, signal) => {
      const saved = resume.devices
      if (saved && saved.revision === key.revision && performance.now() - saved.received < freshFor) return saved.items
      const items = (await key.api.devices({ signal })).devices
      if (!signal.aborted) resume.devices = { items, received: performance.now(), revision: key.revision }
      return items
    },
  )
  const devices = () => (list.error ? [] : (list.latest ?? resume.devices?.items ?? []))
  const device = createMemo(() => {
    const stored = preference().value
    if (!stored) return
    return stored.udid ? devices().find((item) => item.udid === stored.udid) : devices()[0]
  })
  const deviceId = createMemo(() => device()?.udid)

  const frame = createLatest(
    () => {
      const udid = deviceId()
      if (!inspect() || !panel.visible() || !visible() || !udid) return
      return { api: api(), udid, revision: revision(), scene: scene(), detail: detail() }
    },
    async (key, signal) => {
      const cache = resume.capture
      if (
        cache &&
        resume.received !== undefined &&
        performance.now() - resume.received < freshFor &&
        cache.udid === key.udid &&
        cache.scene === key.scene &&
        cache.revision === key.revision &&
        cache.detail === key.detail
      )
        return cache
      const shot = await capture(key.api, key.udid, signal, key.detail)
      const result = {
        udid: key.udid,
        scene: key.scene,
        revision: key.revision,
        detail: key.detail,
        shot,
        at: new Date().toISOString(),
      }
      if (!signal.aborted) {
        resume.capture = result
        resume.received = performance.now()
      }
      return result
    },
  )
  const sameDevice = () => {
    const shot = frame.latest ?? resume.capture
    return shot?.udid === deviceId() ? shot : undefined
  }
  const current = createMemo(() => {
    const shot = frozen() ?? sameDevice()
    return inspect() && shot?.scene === scene() && shot.udid === device()?.udid ? shot : undefined
  })
  const selection = createMemo(() => {
    const now = current()
    const before = picked()
    if (!now || !before || now.udid !== before.capture.udid || now.scene !== before.capture.scene) return
    if (now === before.capture) return before
    if (before.index === undefined) return
    const index = matchingElement(now.shot, {
      identifier: before.element.identifier,
      targetPath: before.element.path,
      hierarchyKind: before.capture.shot.hierarchyKind,
    })
    if (index !== undefined) return { capture: now, index, element: now.shot.elements[index] }
  })

  const pendingNotes = createMemo(() =>
    props.screen.composer.notes(ctx.id).flatMap((card) => {
      const draft = IosReview.composerDraft(card)
      return draft ? [draft] : []
    }),
  )

  function clearSelection() {
    resume.selection = undefined
    select(undefined)
    setHover(undefined)
    setLayout(undefined)
    setAnchor(undefined)
    freeze(undefined)
    setAttached(false)
    draw(false)
  }
  function closeSide() {
    setSide(undefined)
    paneTrigger?.focus({ preventScroll: true })
    paneTrigger = undefined
  }
  function toggleSide(value: Side, event: MouseEvent) {
    if (side() === value) return closeSide()
    if (event.currentTarget instanceof HTMLElement) paneTrigger = event.currentTarget
    setSide(value)
    const pane = value === "hierarchy" ? treePane : propertiesPane
    pane?.focus({ preventScroll: true })
  }
  function changeMode(value: Mode) {
    if (value === mode()) return
    batch(() => {
      clearSelection()
      if (value === "Interact") {
        setDetail("quick")
        changeScene((v) => v + 1)
      }
      setMode(value)
    })
  }
  function changeDevice(udid: string) {
    if (udid === deviceId()) return
    batch(() => {
      clearSelection()
      setDetail("quick")
      changeScene((v) => v + 1)
      preference().set({ udid })
    })
  }
  function pick(index: number) {
    const shot = current()
    const element = shot?.shot.elements[index]
    if (!shot || !element) return
    if (selection()?.index !== index || picked()?.capture !== shot) {
      setAnchor(undefined)
      setAttached(false)
      setLayout(undefined)
      select({ capture: shot, element, index })
      resume.selection = {
        udid: shot.udid,
        scene: shot.scene,
        identifier: element.identifier,
        targetPath: element.path,
        hierarchyKind: shot.shot.hierarchyKind,
      }
    }
    if (side() === "hierarchy") closeSide()
  }
  function startComment(index: number, at: CommentAnchor) {
    pick(index)
    freeze(current())
    setAnchor(at)
  }
  function closeComment() {
    setAnchor(undefined)
    freeze(undefined)
  }
  function title(row: Selection) {
    if (row.index === undefined)
      return row.element.label + " · " + row.element.width + " × " + row.element.height + " pt"
    return row.element.label || row.element.identifier || row.element.role || ctx.t("element")
  }
  function facts(row: Selection) {
    const {
      element,
      capture: { shot, at, udid },
    } = row
    const path = (value: readonly number[]) => ["root", ...value].join(" / ")
    return [
      [ctx.t("device"), device()?.name],
      ["UDID", udid],
      [ctx.t("runtime"), shot.runtime],
      [ctx.t("captureTime"), at],
      [ctx.t("screen"), shot.width + " × " + shot.height + " pt"],
      [ctx.t("label"), element.label],
      [ctx.t("identifier"), element.identifier],
      [ctx.t("role"), element.role],
      [ctx.t("origin"), "x " + element.x + ", y " + element.y + " pt"],
      [ctx.t("size"), element.width + " × " + element.height + " pt"],
      [ctx.t("path"), element.path && path(element.path)],
      [
        ctx.t("ancestors"),
        element.ancestors
          ?.map((p) => [path(p.path), p.role, p.label, p.identifier].filter(Boolean).join(" · "))
          .join("\n"),
      ],
      ...Object.entries(element.attributes ?? {}),
    ]
      .filter(([, value]) => !!value)
      .map(([key, value]) => key + ": " + value)
      .join("\n")
  }
  function attach(row: Selection) {
    if (!props.screen.composer.quotable() || attached()) return
    props.screen.composer.attach({
      type: "quote",
      commentID: uuid(),
      source: { label: ctx.t("title"), icon: "monitor", subject: "the iOS simulator" },
      text: facts(row),
    })
    setAttached(true)
    setTools(false)
  }
  // Keep the selected scheme and any in-flight build when the Tools popover closes.
  const projectTools = (
    <details class="sim-disclosure">
      <summary>{ctx.t("projectBuild")}</summary>
      <Project
        server={props.session.server}
        sessionID={props.session.id}
        onDevice={(udid) => {
          changeDevice(udid)
          rediscover((v) => v + 1)
        }}
        onRelaunch={async ({ udid, bundleId }) => {
          await ctx.stores.bundles(props.session).update((bundles) => {
            bundles[udid] = bundleId
          })
          batch(() => {
            clearSelection()
            setDetail("quick")
            changeScene((v) => v + 1)
            changeDevice(udid)
            rediscover((v) => v + 1)
          })
        }}
      />
    </details>
  )
  const pending = () => list.error ?? (inspect() ? frame.error : undefined)

  return (
    <section class="sim-panel" aria-label={ctx.t("workspace")} data-focus-scope>
      <header class="sim-toolbar">
        <div class="sim-device">
          <ctx.ui.Icon name="monitor" />
          <Select
            appearance="base"
            aria-label={ctx.t("device")}
            placeholder={ctx.t("device")}
            options={devices()}
            current={device()}
            value={(item) => item.udid}
            label={(item) =>
              devices().some((d) => d !== item && d.udid !== item.udid && d.name === item.name)
                ? item.name + " · " + item.udid
                : item.name
            }
            onSelect={(item) => {
              if (item) changeDevice(item.udid)
            }}
          />
          <IconButton
            variant="ghost"
            aria-label={ctx.t("refresh")}
            title={ctx.t("refresh")}
            icon={<ctx.ui.Icon name="refresh" />}
            onClick={() => {
              rediscover((v) => v + 1)
              refresh((v) => v + 1)
            }}
          />
        </div>
        <SegmentedControl
          class="sim-modes"
          aria-label={ctx.t("mode")}
          value={mode()}
          onChange={(value) => {
            if (value === "Inspect" || value === "Interact") changeMode(value)
          }}
        >
          <SegmentedControlItem value="Inspect">{ctx.t("inspect")}</SegmentedControlItem>
          <SegmentedControlItem value="Interact">{ctx.t("interactMode")}</SegmentedControlItem>
        </SegmentedControl>
        <div class="sim-tools">
          <Popover
            open={tools()}
            onOpenChange={setTools}
            placement="bottom-end"
            class="sim-flyout"
            title={ctx.t("tools")}
            triggerAs={Button}
            triggerProps={{ size: "small", variant: "ghost", "aria-label": ctx.t("tools") }}
            trigger={
              <>
                <ctx.ui.Icon name="sliders" />
                <span>{ctx.t("tools")}</span>
              </>
            }
          >
            <div class="sim-tools-content">
              <Show when={inspect() && current()}>
                <Button
                  size="small"
                  variant="ghost"
                  onClick={() => {
                    draw(!drawing())
                    setSide(undefined)
                    setTools(false)
                  }}
                >
                  {ctx.t(drawing() ? "cancelRegion" : "selectRegion")}
                </Button>
              </Show>
              <Show when={selection()}>
                {(row) => (
                  <Button
                    size="small"
                    variant="ghost"
                    disabled={attached() || !props.screen.composer.quotable()}
                    onClick={() => attach(row())}
                  >
                    {ctx.t(attached() ? "attached" : "attach")}
                  </Button>
                )}
              </Show>
              {projectTools}
              <Show when={device()}>
                {(d) => (
                  <details class="sim-disclosure" onToggle={(event) => setSystem(event.currentTarget.open)}>
                    <summary>{ctx.t("system")}</summary>
                    <Show when={system()}>
                      <System
                        api={api()}
                        udid={d().udid}
                        refresh={() =>
                          batch(() => {
                            clearSelection()
                            setDetail("quick")
                            changeScene((v) => v + 1)
                            refresh((v) => v + 1)
                          })
                        }
                      />
                    </Show>
                  </details>
                )}
              </Show>
            </div>
          </Popover>
        </div>
      </header>
      <nav class="sim-side-switch" aria-label={ctx.t("inspectorPanes")}>
        <Button
          variant="ghost"
          size="small"
          aria-pressed={side() === "hierarchy"}
          onClick={(event: MouseEvent) => toggleSide("hierarchy", event)}
        >
          <ctx.ui.Icon name="layout-left" />
          {ctx.t("hierarchy")}
        </Button>
        <Button
          variant="ghost"
          size="small"
          aria-pressed={side() === "properties"}
          onClick={(event: MouseEvent) => toggleSide("properties", event)}
        >
          <ctx.ui.Icon name="layout-right" />
          {ctx.t("attributePane")}
        </Button>
      </nav>
      <div
        class="sim-workarea"
        ref={(el) => {
          const observer = new ResizeObserver(() => {
            if (side() && paneTrigger && !paneTrigger.getClientRects().length) {
              setSide(undefined)
              paneTrigger = undefined
            }
          })
          observer.observe(el)
          onCleanup(() => observer.disconnect())
        }}
        data-side={side()}
        onKeyDown={(event) => {
          if (event.key === "Escape" && side() && !event.defaultPrevented) {
            event.stopPropagation()
            closeSide()
          }
        }}
      >
        <Show when={side()}>
          <button
            type="button"
            class="sim-backdrop"
            tabindex={-1}
            aria-label={ctx.t("closePane")}
            onClick={closeSide}
          />
        </Show>
        <aside
          ref={treePane}
          tabindex={-1}
          class="sim-side sim-tree-pane"
          role="region"
          aria-label={ctx.t("simTreeTitle")}
        >
          <h2 class="sim-pane-heading">{ctx.t("simTreeTitle")}</h2>
          <Show when={current()?.shot.hierarchyKind === "accessibility"}>
            <div class="sim-tree-detail">
              <Button
                size="small"
                variant="ghost"
                disabled={frame.loading}
                onClick={() => (detail() === "full" ? refresh((v) => v + 1) : setDetail("full"))}
              >
                {ctx.t("loadFullHierarchy")}
              </Button>
            </div>
          </Show>
          <Show
            when={current()}
            fallback={
              <Show
                when={inspect() && (list.loading || frame.loading) && !pending()}
                fallback={
                  <Show when={!pending()}>
                    <p class="sim-empty">{inspect() ? ctx.t("noElements") : ctx.t("inspectHierarchy")}</p>
                  </Show>
                }
              >
                <SimulatorLoading kind="tree" label={ctx.t("readingTree")} />
              </Show>
            }
          >
            {(f) => (
              <Hierarchy
                elements={f().shot.elements}
                selected={selection()?.index}
                onSelect={pick}
                onHover={setHover}
                onFocusElement={setHover}
              />
            )}
          </Show>
        </aside>
        <div class="sim-center" inert={!!side()}>
          <Show when={pending()}>
            {(cause) => (
              <p role="alert" class="sim-inline-status">
                {String(cause())}
              </p>
            )}
          </Show>
          <Show
            when={device()?.udid}
            keyed
            fallback={
              <Show
                when={list.loading && !pending()}
                fallback={
                  <Show when={!list.error}>
                    <p role="status" class="sim-empty">
                      {devices().length ? ctx.t("device") : ctx.t("empty")}
                    </p>
                  </Show>
                }
              >
                <SimulatorLoading kind="device" label={ctx.t("loading")} />
              </Show>
            }
          >
            {(udid) => (
              <Show
                when={current()}
                fallback={
                  <Controls
                    udid={udid}
                    api={api()}
                    revision={revision()}
                    interactive={!inspect()}
                    fallback={
                      !inspect() && resume.lastFrame?.udid === udid ? resume.lastFrame.frame : sameDevice()?.shot
                    }
                    onLastFrame={(id, frame) => {
                      resume.lastFrame = { udid: id, frame }
                    }}
                  />
                }
              >
                {(f) => (
                  <InspectorCanvas
                    udid={udid}
                    shot={f().shot}
                    layout={layout()}
                    selected={selection()?.index}
                    hover={hover()}
                    drawing={drawing()}
                    region={selection()?.index === undefined ? selection()?.element : undefined}
                    onSelect={pick}
                    onComment={startComment}
                    onHover={setHover}
                    pending={pendingNotes()}
                    onMarker={(index, id) => {
                      pick(index)
                      ctx.links.open({ origin: ctx.id, href: id, session: props.session })
                    }}
                    onRegion={(el, trigger) => {
                      const shot = f()
                      resume.selection = undefined
                      setLayout(undefined)
                      select({ capture: shot, element: el })
                      draw(false)
                      setAttached(false)
                      freeze(shot)
                      const box = trigger.getBoundingClientRect()
                      setAnchor({
                        trigger,
                        x: box.left + ((el.x + el.width / 2) / shot.shot.width) * box.width,
                        y: box.top + ((el.y + el.height / 2) / shot.shot.height) * box.height,
                      })
                    }}
                  />
                )}
              </Show>
            )}
          </Show>
          <Show when={drawing()}>
            <div class="sim-region-tools">
              <span>{ctx.t("regionHelp")}</span>
              <Button size="small" variant="ghost" onClick={() => draw(false)}>
                {ctx.t("cancelRegion")}
              </Button>
            </div>
          </Show>
        </div>
        <aside
          ref={propertiesPane}
          tabindex={-1}
          class="sim-side sim-properties-pane"
          role="region"
          aria-label={ctx.t("attributePane")}
        >
          <h2 class="sim-pane-heading">{ctx.t("attributePane")}</h2>
          <Show
            keyed
            when={selection()}
            fallback={
              <Show
                when={inspect() && !current() && (list.loading || frame.loading) && !pending()}
                fallback={<p class="sim-empty">{ctx.t("selectElement")}</p>}
              >
                <SimulatorLoading kind="properties" label={ctx.t("readingProperties")} />
              </Show>
            }
          >
            {(row) => {
              const element = row.element
              return (
                <>
                  <div class="sim-selection">
                    <div>
                      <h3 dir="auto">{title(row)}</h3>
                      <Show when={element.identifier && element.label && element.identifier !== element.label}>
                        <code dir="ltr">{element.identifier}</code>
                      </Show>
                    </div>
                    <IconButton
                      variant="ghost"
                      aria-label={ctx.t("commentElement")}
                      title={ctx.t("commentElement")}
                      icon={<ctx.ui.Icon name="comment" />}
                      onClick={(event) => {
                        const trigger = event.currentTarget
                        const box = trigger.getBoundingClientRect()
                        freeze(row.capture)
                        setAnchor({ trigger, x: box.left, y: box.bottom })
                      }}
                    />
                  </div>
                  <ReviewTarget
                    {...props}
                    element={element}
                    shot={row.capture.shot}
                    udid={row.capture.udid}
                    capturedAt={row.capture.at}
                    identifier={element.identifier}
                    title={title(row)}
                    onLayout={setLayout}
                    pending={pendingNotes()}
                    commentAt={anchor()}
                    onCommentClose={closeComment}
                    onCommentOpenChange={(open) => freeze(open ? row.capture : undefined)}
                  />
                </>
              )
            }}
          </Show>
        </aside>
      </div>
    </section>
  )
}
