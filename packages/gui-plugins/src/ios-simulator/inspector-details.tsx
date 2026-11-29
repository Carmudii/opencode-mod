import { Predicate } from "effect"
import { For, Show, type JSX } from "solid-js"
import { IconButton } from "@opencode/ui/icon-button"
import { Icon } from "@opencode/ui/icon"
import type { ExperimentalIosSimulatorSourceMapOutput as Mapping } from "@opencode/client/promise"
import type { Component } from "./review-evidence"

type Row = { name: string; value: string; target?: string; reviewLabel?: string }

type Value = string | number | boolean | null | undefined | object

type Frame = Pick<Component, "x" | "y" | "width" | "height">

function display(value: Exclude<Value, undefined>) {
  if (value === null) return "None"

  if (Predicate.isBoolean(value)) return value ? "Yes" : "No"

  if (Predicate.isObject(value)) return JSON.stringify(value, null, 2)

  return value === "" ? "“”" : String(value)
}

function label(key: string) {
  const text = key.replace(/([a-z])([A-Z])/g, "$1 $2")

  return text.charAt(0).toUpperCase() + text.slice(1)
}

function fields<T extends { [K in keyof T]: Value }>(data?: T, target?: (key: string) => string | undefined): Row[] {
  return Object.entries<Value>(data ?? {}).flatMap(([key, value]) =>
    value === undefined ? [] : [{ name: label(key), value: display(value), target: target?.(key) }],
  )
}

function path(indices: readonly number[]) {
  return ["root", ...indices].join(" / ")
}

function frameRows(frame: Frame, review: boolean): Row[] {
  return (["x", "y", "width", "height"] as const).map((key) => ({
    name: label(key),
    value: frame[key] + " pt",
    target: review ? "property:" + key : undefined,
  }))
}

function frameText(frame: Frame) {
  return `x ${frame.x}, y ${frame.y} · ${frame.width} × ${frame.height} pt`
}

const property = (key: string) => "property:" + key

export function InspectorDetails(props: {
  element: Component
  match?: Mapping["matches"][number]
  mapping?: Mapping
  capturedAt?: string
  udid: string
  runtime?: string
  build?: string
  runtimeSession?: string
  modifiers: readonly string[]
  constraints: readonly { key: string; label: string; identifier?: string; edgeId?: string }[]
  source: JSX.Element
  comments: readonly string[]
  review: (target: string, trigger?: HTMLElement) => void
}) {
  function Section(section: { title: string; origin?: string; rows?: Row[]; children?: JSX.Element }) {
    return (
      <section class="sim-property-section">
        <header>
          <h4>{section.title}</h4>
          <Show when={section.origin}>
            <small>{section.origin}</small>
          </Show>
        </header>
        <Show when={section.rows?.length}>
          <dl>
            <For each={section.rows}>
              {(row) => (
                <div class="sim-property-row" tabIndex={row.target ? -1 : undefined}>
                  <dt>{row.name}</dt>
                  <dd>{row.value}</dd>
                  <Show when={row.target}>
                    {(key) => (
                      <IconButton
                        class="sim-property-comment"
                        size="small"
                        variant="ghost-muted"
                        icon={<Icon name="comment" size="small" />}
                        aria-label={"Add review comment on " + (row.reviewLabel ?? row.name + " · " + row.value)}
                        onClick={(event) => props.review(key(), event.currentTarget)}
                      />
                    )}
                  </Show>
                </div>
              )}
            </For>
          </dl>
        </Show>
        {section.children}
      </section>
    )
  }

  const ax = () => props.element
  const identity = () => fields({ label: ax().label, identifier: ax().identifier, role: ax().role }, property)

  const nativeProperties = () =>
    Object.entries(props.match?.properties ?? {}).filter(([key]) => !key.startsWith("modifier:"))

  const modifiers = () => [
    ...new Set([
      ...props.modifiers,
      ...Object.keys(props.match?.properties ?? {}).filter((key) => key.startsWith("modifier:")),
    ]),
  ]

  const context = () =>
    fields({
      "Device UDID": props.udid,
      runtime: props.runtime,
      "AX capture time": props.capturedAt,
      "Native capture time": props.mapping?.capturedAt,
      build: props.mapping?.build?.id ?? props.build,
      "Build git revision": props.mapping?.build?.gitRevision,
      "Runtime session": props.mapping?.runtimeSessionId ?? props.runtimeSession,
      "Preview enabled": props.mapping?.previewEnabled,
      "Preview active": props.mapping?.previewActive,
      ...props.mapping?.screen,
    })

  return (
    <div class="sim-properties" role="region" aria-label="Element details">
      <Section title="Accessibility" origin="Accessibility snapshot" rows={identity()} />
      <Section title="Bounds" origin="Accessibility snapshot · screen points" rows={frameRows(ax(), !props.match)} />
      <Show when={ax().path || ax().ancestors?.length}>
        <Section
          title="Accessibility hierarchy"
          origin="Accessibility snapshot"
          rows={[
            ...fields({ path: ax().path && path(ax().path!) }),
            ...(ax().ancestors ?? []).map((parent) => ({
              name: path(parent.path),
              value: [parent.role, parent.label, parent.identifier].filter(Boolean).join(" · ") || "Container",
            })),
          ]}
        />
      </Show>
      <Show when={Object.keys(ax().attributes ?? {}).length}>
        <Section
          title="Raw AX attributes"
          origin="Accessibility snapshot"
          rows={Object.entries(ax().attributes ?? {}).map(([name, value]) => ({
            name,
            value: display(value),
            target: "property:attributes." + name,
          }))}
        />
      </Show>
      <Show when={props.match}>
        {(match) => (
          <>
            <Section
              title="Runtime identity"
              origin="Inspector SDK"
              rows={fields({
                class: match().className,
                identifier: match().identifier,
                instance: match().instanceId,
                path: path(match().path),
              })}
            />
            <Section
              title="Runtime geometry"
              origin="Inspector SDK · points"
              rows={[
                ...frameRows(match().frame, true),
                ...fields({
                  "Local bounds": match().geometry && frameText(match().geometry!.bounds),
                  Center: match().geometry && `x ${match().geometry!.center.x}, y ${match().geometry!.center.y} pt`,
                  "Safe area in screen": match().safeAreaFrame && frameText(match().safeAreaFrame!),
                }),
              ]}
            />
            <Show when={nativeProperties().length || modifiers().length}>
              <Section
                title="Properties"
                origin="Inspector SDK"
                rows={[
                  ...fields(Object.fromEntries(nativeProperties()), property),
                  ...modifiers().map((key) => ({
                    name: label(key.slice(9)),
                    value:
                      props.match?.properties?.[key] === undefined
                        ? "Registered modifier"
                        : display(props.match.properties[key]),
                    target: key,
                  })),
                ]}
              />
            </Show>
            <Show when={match().appearance}>
              <Section title="Appearance" origin="Inspector SDK" rows={fields(match().appearance, property)} />
            </Show>
            <For each={match().layoutGuides}>
              {(guide) => (
                <Section
                  title={guide.identifier || "Layout guide"}
                  origin="Inspector SDK · layout guide"
                  rows={fields({
                    id: guide.id,
                    identifier: guide.identifier,
                    "Local frame": frameText(guide.frame),
                    "Screen frame": guide.screenFrame && frameText(guide.screenFrame),
                  })}
                />
              )}
            </For>
            <Show
              when={
                Object.keys(match().relatedFrames ?? {}).length ||
                Object.keys(match().relatedDirections ?? {}).length ||
                props.mapping?.peer
              }
            >
              <Section
                title="Relationships"
                origin="Inspector SDK"
                rows={[
                  ...Object.entries(match().relatedFrames ?? {}).map(([name, frame]) => ({
                    name,
                    value: frameText(frame),
                  })),
                  ...Object.entries(match().relatedDirections ?? {}).map(([name, value]) => ({
                    name: name + " direction",
                    value,
                  })),
                  ...fields({ "Peer identifier": props.mapping?.peer?.identifier }),
                  ...(props.mapping?.peer?.frames ?? []).map((frame, index) => ({
                    name: "Peer frame " + (index + 1),
                    value: frameText(frame),
                  })),
                ]}
              />
            </Show>
            <For each={match().constraintDetails}>
              {(edge) => (
                <Section
                  title={edge.identifier || edge.id}
                  origin="Inspector SDK · constraint"
                  rows={Object.entries(edge).map(([key, value]) => {
                    const field = props.constraints.find(
                      (item) =>
                        (item.edgeId
                          ? item.edgeId === edge.id
                          : !!edge.identifier && item.identifier === edge.identifier) && item.key.endsWith(":" + key),
                    )

                    return {
                      name: label(key),
                      value: display(value),
                      target: field?.key,
                      reviewLabel: field && (field.identifier ?? "Constraint") + " · " + field.label,
                    }
                  })}
                />
              )}
            </For>
            <Show
              when={
                match().constraints.length ||
                props.constraints.some(
                  (field) =>
                    !match().constraintDetails?.some(
                      (edge) => edge.id === field.edgeId || edge.identifier === field.identifier,
                    ),
                )
              }
            >
              <Section
                title="Constraints"
                origin="Inspector SDK"
                rows={[
                  ...match().constraints.map((value, index) => ({
                    name: "Description " + (index + 1),
                    value,
                    target: "constraint-note:" + value,
                  })),
                  ...props.constraints
                    .filter(
                      (field) =>
                        !match().constraintDetails?.some(
                          (edge) => edge.id === field.edgeId || edge.identifier === field.identifier,
                        ),
                    )
                    .map((field) => ({
                      name: field.identifier ?? "Constraint",
                      value: field.label,
                      target: field.key,
                    })),
                ]}
              />
            </Show>
          </>
        )}
      </Show>
      <Section title="Capture context" origin="Simulator and Inspector SDK" rows={context()} />
      <Section title="Source">
        {props.source}
        <Show when={props.match?.source}>
          {(source) => <Section title="Component source" origin="Source map" rows={fields(source())} />}
        </Show>
        <For each={props.match?.bindings}>
          {(binding) => (
            <details class="sim-binding-details">
              <summary>
                {label(binding.kind)} · {binding.name} · {binding.verification}
              </summary>
              <Section title="Binding evidence" rows={fields({ ...binding, source: undefined })} />
              <Show when={binding.source}>
                {(source) => <Section title="Source location" rows={fields(source())} />}
              </Show>
            </details>
          )}
        </For>
      </Section>
      <Show when={props.comments.length}>
        <Section title="Comments">
          <For each={props.comments}>{(comment) => <p>{comment}</p>}</For>
        </Section>
      </Show>
    </div>
  )
}
