import { batch, createMemo, createSignal } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import { render } from "solid-js/web"
import { DialogProvider } from "@opencode/ui/context/dialog"
import type { SessionDocument } from "../src/document"
import { MarkdownProvider } from "../src/context/markdown"
import { STORY_MODEL } from "../src/storybook/current-session-fixtures"
import { CurrentSessionProviders } from "../src/storybook/current-session-story"
import { createReactiveTimelineProjection, TimelineRow } from "../src/timeline/projection"
import { createSessionTimelineRowRenderer } from "../src/timeline/session-timeline-row"

export function mountTimelineRowReplacement(mode: "signal" | "reconcile") {
  const host = document.createElement("div")
  host.dataset.testid = "timeline-row-replacement"
  document.body.appendChild(host)

  const snapshot = (text: string, completed = false, messageID = "row-assistant"): SessionDocument => ({
    sessionID: "row-replacement",
    status: { type: completed ? "idle" : "busy" },
    diffs: [],
    messages: [
      { id: "row-user", type: "user", text: "Inspect the streaming row.", time: { created: 1 } },
      {
        id: messageID,
        type: "assistant",
        agent: "build",
        model: STORY_MODEL,
        time: completed ? { created: 2, completed: 3 } : { created: 2 },
        content: [{ type: "reasoning", text, time: completed ? { created: 2, completed: 3 } : { created: 2 } }],
      },
    ],
  })

  const dispose = render(() => {
    const [document, setDocument] = createStore(snapshot("Inspecting the streaming row."))

    function Timeline() {
      const projection = createReactiveTimelineProjection({
        sessionMessages: () => document.messages,
        status: () => document.status,
        reasoningMode: () => "full",
      })

      const [selected, setSelected] = createSignal(projection.rows()[1]!)
      // Exercise the real Row with an accessor whose identity changes, as can happen when an old virtual slot
      // reads the newly reconciled row at its former index before the slot is disposed.
      const row = mode === "signal" ? selected : createMemo(() => projection.rows()[1]!)
      const [open, setOpen] = createStore<Record<string, boolean | undefined>>({})

      const renderer = createSessionTimelineRowRenderer({
        sessionID: () => document.sessionID,
        status: () => document.status,
        projection,
        presentation: () => undefined,
        reasoningMode: () => "full",
        shellToolDefaultOpen: () => false,
        editToolDefaultOpen: () => false,
        disclosure: {
          value: (key) => open[key],
          set: (key, value) => setOpen(key, value),
        },
      })

      return (
        <>
          <button
            onClick={() => setDocument(reconcile(snapshot("Inspecting the streaming row. The result is ready.")))}
          >
            Stream reasoning
          </button>
          <button
            onClick={() =>
              batch(() => {
                setDocument(reconcile(snapshot("Inspecting the streaming row. The result is ready.", true)))

                if (mode === "signal") setSelected(projection.rows()[1]!)
              })
            }
          >
            Finish reasoning
          </button>
          <button
            onClick={() =>
              batch(() => {
                setDocument(reconcile(snapshot("Inspecting a different reasoning part.", false, "row-next-assistant")))

                if (mode === "signal") setSelected(projection.rows()[1]!)
              })
            }
          >
            Replace reasoning reference
          </button>
          <output data-testid="row-key">{TimelineRow.key(row())}</output>
          <renderer.Row row={row} />
        </>
      )
    }

    return (
      <DialogProvider>
        <MarkdownProvider>
          <CurrentSessionProviders document={document}>
            <Timeline />
          </CurrentSessionProviders>
        </MarkdownProvider>
      </DialogProvider>
    )
  }, host)

  return {
    dispose: () => {
      dispose()
      host.remove()
    },
  }
}
