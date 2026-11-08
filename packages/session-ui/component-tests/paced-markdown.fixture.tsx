import { createSignal, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { render } from "solid-js/web"
import { DialogProvider } from "@opencode/ui/context/dialog"
import { MarkdownProvider } from "../src/context/markdown"
import { PacedMarkdown } from "../src/message/paced-markdown"
import { CurrentSessionProviders } from "../src/storybook/current-session-story"
import { STORY_MODEL } from "../src/storybook/current-session-fixtures"
import { SessionTimeline } from "../src/timeline/session-timeline"
import type { SessionDocument } from "../src/document"

export function mountPacedMarkdown(initial = "", timeline = false) {
  const host = document.createElement("div")
  host.dataset.testid = "paced-markdown-fixture"
  document.body.appendChild(host)
  render(() => {
    const [text, setText] = createSignal(initial)
    const [streaming, setStreaming] = createSignal(true)
    const [document, setDocument] = createStore<SessionDocument>({
      sessionID: "paced-timeline",
      status: { type: "busy" },
      diffs: [],
      messages: [
        { id: "user", type: "user", text: "Prompt", time: { created: 1 } },
        {
          id: "assistant",
          type: "assistant",
          agent: "build",
          model: STORY_MODEL,
          time: { created: 2 },
          content: initial ? [{ type: "text", text: initial }] : [],
        },
      ],
    })
    const [frames, setFrames] = createSignal<string[]>([])
    const observer = new MutationObserver(() => {
      const value =
        host.querySelector(timeline ? '[data-slot="text-part-body"]' : '[data-testid="typed-output"]')?.textContent ??
        ""
      setFrames((previous) => (previous.at(-1) === value ? previous : [...previous, value]))
    })
    onCleanup(() => observer.disconnect())
    return (
      <DialogProvider>
        <label>
          Incoming text
          <textarea
            value={text()}
            onInput={(event) => {
              setText(event.currentTarget.value)
              setDocument("messages", 1, { content: [{ type: "text", text: event.currentTarget.value }] })
            }}
          />
        </label>
        <button
          onClick={() => {
            setStreaming(false)
            setDocument("messages", 1, { time: { created: 2, completed: 3 } })
            setDocument("status", { type: "idle" })
          }}
        >
          Finish response
        </button>
        <button
          onClick={() => {
            setDocument("messages", 1, {
              content: [{ type: "text", text: "abcdefghijklmnopqrst" }],
              time: { created: 2, completed: 3 },
            })
            setDocument("status", { type: "idle" })
          }}
        >
          Finish with burst
        </button>
        <MarkdownProvider>
          <div
            data-testid="typed-output"
            style={{ width: "320px" }}
            ref={(element) => observer.observe(element, { subtree: true, childList: true, characterData: true })}
          >
            <Show
              when={timeline}
              fallback={<PacedMarkdown text={text()} cacheKey="paced-fixture" streaming={streaming()} />}
            >
              <CurrentSessionProviders document={document}>
                <SessionTimeline document={document} />
              </CurrentSessionProviders>
            </Show>
          </div>
        </MarkdownProvider>
        <output data-testid="typed-frames">{JSON.stringify(frames())}</output>
      </DialogProvider>
    )
  }, host)
}
