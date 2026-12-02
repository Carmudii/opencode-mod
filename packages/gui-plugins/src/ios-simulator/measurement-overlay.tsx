import { createMemo, createSignal, createUniqueId, For, onCleanup, Show } from "solid-js"
import { usePlugin } from "@opencode/plugin/gui"
import type Simulator from "./index"
import type { SceneCapture } from "./debugger-scene"
import { compareMeasurements, measurementIndex, selectionMeasurements, type Ruler, type Target } from "./measurements"

type Frame = { x: number; y: number; width: number; height: number }

// Only inspect badges in the same small screen area, irrespective of the size of the captured tree.
function badgeGrid(width: number) {
  const columns = Math.ceil(width / 32) + 1
  const grid = new Map<number, Frame[]>()

  return (frame: Frame) => {
    const cells = []
    const left = Math.max(0, Math.floor((frame.x - 1) / 32))
    const top = Math.max(0, Math.floor((frame.y - 1) / 16))
    const right = Math.floor((frame.x + frame.width + 1) / 32)
    const bottom = Math.floor((frame.y + frame.height + 1) / 16)

    for (let row = top; row <= bottom; row++) {
      for (let col = left; col <= right; col++) {
        const key = row * columns + col

        if (
          grid
            .get(key)
            ?.some(
              (b) =>
                frame.x < b.x + b.width + 2 &&
                b.x < frame.x + frame.width + 2 &&
                frame.y < b.y + b.height + 2 &&
                b.y < frame.y + frame.height + 2,
            )
        )
          return false
        cells.push(key)
      }
    }

    for (const key of cells) {
      const entries = grid.get(key)

      if (entries) entries.push(frame)
      else grid.set(key, [frame])
    }

    return true
  }
}

export default function MeasurementOverlay(props: {
  capture: SceneCapture
  targets: Target[]
  selected: number
  peer?: number
}) {
  const ctx = usePlugin<typeof Simulator>()
  const id = "sim-measure-" + createUniqueId()
  const index = createMemo(() => measurementIndex(props.capture, props.targets))
  const selected = createMemo(() => selectionMeasurements(index(), props.selected))

  const comparison = createMemo(() => {
    const item = selected()

    return item && compareMeasurements(index(), item.target, props.peer)
  })

  const rulers = () => comparison()?.rulers ?? selected()?.rulers ?? []
  const bands = () => (comparison() ? [] : (selected()?.bands ?? []))
  const screen = () => index().screen
  const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 })
  const value = (n: number) => number.format(n)
  const [display, resize] = createSignal<{ width: number; height: number }>()

  function observe(node: HTMLDivElement) {
    const observer = new ResizeObserver(([entry]) =>
      resize({ width: entry.contentRect.width, height: entry.contentRect.height }),
    )

    observer.observe(node)
    onCleanup(() => observer.disconnect())
  }

  const measureSide = {
    left: "measureLeft",
    right: "measureRight",
    top: "measureTop",
    bottom: "measureBottom",
  } as const

  const measureKind = { gap: "measureGap", offset: "measureOffset", inset: "measureInset" } as const

  const label = (r: Ruler) =>
    ctx.t(measureKind[r.kind], {
      side: ctx.t(measureSide[r.side]),
      name: r.name || ctx.t("element"),
      value: value(Math.abs(r.to - r.from)),
    })

  const outline = (r: Frame) => `M${r.x} ${r.y}h${r.width}v${r.height}h${-r.width}Z`

  const line = (r: Ruler) =>
    r.axis === "x"
      ? `M${r.from} ${r.at}H${r.to}M${r.from} ${r.at - 2}v4M${r.to} ${r.at - 2}v4`
      : `M${r.at} ${r.from}V${r.to}M${r.at - 2} ${r.from}h4M${r.at - 2} ${r.to}h4`

  const labels = createMemo(() => {
    const target = selected()?.target.element

    if (!target) return
    const title = target.label || target.identifier || target.role || ctx.t("element")
    const size = value(target.width) + " × " + value(target.height) + " pt"
    const area = display() ?? screen()

    if (area.width < 3 || area.height < 3) return

    const sx = area.width / screen().width,
      sy = area.height / screen().height

    const clamp = (v: number, maximum: number) => Math.max(1, Math.min(v, maximum - 1))
    // Keep the badge footprint in CSS pixels while its anchors stay in simulator points.
    const badgeWidth = Math.min(area.width - 2, 15 + (Math.min(11, Array.from(title).length) + size.length) * 6.4)

    const head = {
      x: clamp(target.x * sx, area.width - badgeWidth),
      y: clamp(target.y * sy - 18, area.height - 16),
      width: badgeWidth,
      height: 16,
    }

    const place = badgeGrid(area.width)
    place(head)
    const arranged: { text: string; description: string; kind: string; x: number; y: number; width: number }[] = []

    const candidates = [
      ...[...bands()]
        .sort((a, b) => a.width * a.height - b.width * b.height)
        .map((b) => ({
          x: b.x + b.width / 2,
          y: b.y + b.height / 2,
          axis: b.axis,
          text: value(b.value) + " pt",
          kind: b.kind,
          ruler: false,
          description: ctx.t(b.kind === "gap" ? "measureChildrenGap" : "measureInner", {
            side: ctx.t(measureSide[b.side]),
            value: value(b.value),
          }),
        })),
      ...rulers().map((r) => {
        const mid = (r.from + r.to) / 2

        return {
          x: r.axis === "x" ? mid : r.at,
          y: r.axis === "x" ? r.at : mid,
          axis: r.axis,
          text: value(Math.abs(r.to - r.from)) + " pt",
          kind: r.kind === "inset" ? "inset" : "ruler",
          ruler: true,
          description: label(r),
        }
      }),
    ]

    for (const c of candidates) {
      const width = Math.min(area.width - 2, 6 + c.text.length * 6.4)
      const across = c.axis === "x" ? 10 : width / 2 + 4

      const offsets = c.ruler
        ? [-across, across, 0, -2 * across, 2 * across]
        : [0, -across * 2, across * 2, -across * 4, across * 4]

      // Start alongside the tick, then slide along its axis if the selection title covers that row.
      const position = (off: number, along: number) => ({
        x: clamp(c.x * sx - width / 2 + (c.axis === "y" ? off : along), area.width - width),
        y: clamp(c.y * sy - 7 + (c.axis === "x" ? off : along), area.height - 14),
      })

      const placements = offsets.map((off) => position(off, 0))

      if (c.ruler)
        for (const along of [-20, 20, -36, 36]) placements.push(...offsets.map((off) => position(off, along)))

      for (const { x, y } of placements) {
        if (!place({ x, y, width, height: 14 })) continue
        arranged.push({ text: c.text, description: c.description, kind: c.kind, x, y, width })
        break
      }
    }

    return { head, title, size, arranged }
  })

  const position = (b: { x: number; y: number; width: number }) => ({
    left: b.x + "px",
    top: b.y + "px",
    width: b.width + "px",
  })

  return (
    <Show when={selected()}>
      {(item) => {
        return (
          <div class="sim-measurements" ref={observe} role="group" aria-label={ctx.t("elementMeasurements")}>
            <svg aria-hidden="true" viewBox={`0 0 ${screen().width} ${screen().height}`}>
              <defs>
                <For each={["inset", "gap"] as const}>
                  {(kind) => (
                    <pattern
                      id={id + "-" + kind}
                      patternUnits="userSpaceOnUse"
                      width="5"
                      height="5"
                      class={"sim-hatch-" + kind}
                    >
                      <rect width="5" height="5" fill="currentColor" opacity=".12" />
                      <path
                        d="M-1 1L1 -1M0 5L5 0M4 6L6 4"
                        fill="none"
                        stroke="currentColor"
                        stroke-opacity=".58"
                        stroke-width="1"
                      />
                    </pattern>
                  )}
                </For>
              </defs>
              <Show when={!comparison()}>
                <path class="sim-child-frames" d={item().children.map(outline).join("")} />
                <For each={["inset", "gap"] as const}>
                  {(kind) => (
                    <path
                      fill={`url(#${id}-${kind})`}
                      d={bands()
                        .filter((b) => b.kind === kind)
                        .map(outline)
                        .join("")}
                    />
                  )}
                </For>
              </Show>
              <Show when={comparison()}>
                {(compare) => <path class="sim-peer-frame" d={outline(compare().peer.element)} />}
              </Show>
              <For each={rulers()}>
                {(r) => (
                  <path
                    class="sim-measure-line"
                    classList={{ "sim-measure-parent": r.kind === "inset" && !comparison() }}
                    d={line(r)}
                  />
                )}
              </For>
            </svg>
            <Show when={labels()}>
              {(placed) => (
                <>
                  <div
                    class="sim-measure-title"
                    style={position(placed().head)}
                    title={ctx.t("measureSize", { value: placed().size })}
                  >
                    <span>{placed().title}</span>
                    <b>{placed().size}</b>
                  </div>
                  <For each={placed().arranged}>
                    {(badge) => (
                      <span
                        class="sim-measure-value"
                        classList={{
                          "sim-measure-inset": badge.kind === "inset",
                          "sim-measure-gap": badge.kind === "gap",
                        }}
                        role="img"
                        aria-label={badge.description}
                        title={badge.description}
                        style={position(badge)}
                      >
                        {badge.text}
                      </span>
                    )}
                  </For>
                </>
              )}
            </Show>
          </div>
        )
      }}
    </Show>
  )
}
