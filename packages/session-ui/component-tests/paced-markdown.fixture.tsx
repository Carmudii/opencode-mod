import { createSignal, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { render } from "solid-js/web"
import { DialogProvider } from "@opencode/ui/context/dialog"
import { MarkdownProvider } from "../src/context/markdown"
import { createTextRevealScheduler, PacedMarkdown, TextRevealSchedulerContext } from "../src/message/paced-markdown"
import { CurrentSessionProviders } from "../src/storybook/current-session-story"
import { STORY_MODEL } from "../src/storybook/current-session-fixtures"
import { SessionTimeline } from "../src/timeline/session-timeline"
import type { SessionDocument } from "../src/document"
import type { MarkdownWorkerRequest, MarkdownWorkerResponse } from "../src/components/markdown-worker-protocol"

export function delayMarkdownProjection(text: string) {
  const post = Worker.prototype.postMessage
  const requested = Promise.withResolvers<void>()
  const rendered = Promise.withResolvers<void>()
  let release = () => {}

  Worker.prototype.postMessage = function (
    message: MarkdownWorkerRequest,
    transfer?: Transferable[] | StructuredSerializeOptions,
  ) {
    const send = () => post.call(this, message, Array.isArray(transfer) ? { transfer } : transfer)

    if (message.type !== "project" || message.text !== text) return send()
    Worker.prototype.postMessage = post

    const receive = (event: MessageEvent<MarkdownWorkerResponse>) => {
      if (event.data.id !== message.id) return
      this.removeEventListener("message", receive)
      rendered.resolve()
    }

    this.addEventListener("message", receive)
    release = send
    requested.resolve()
  }

  return { requested: requested.promise, rendered: rendered.promise, release: () => release() }
}

export function mountPacedMarkdown(
  initial = "",
  timeline = false,
  options: { completed?: boolean; reasoning?: boolean } = {},
) {
  const host = document.createElement("div")
  host.dataset.testid = "paced-markdown-fixture"
  document.body.appendChild(host)
  let finishParts!: (parts: string[], completed?: boolean) => void
  let setActive!: (active: boolean) => void

  const dispose = render(() => {
    const content = (text: string) =>
      options.reasoning ? { type: "reasoning" as const, text, time: { created: 2 } } : { type: "text" as const, text }

    const [text, setText] = createSignal(initial)
    const [streaming, setStreaming] = createSignal(!options.completed)
    const [activity, setActivity] = createStore({ active: true })
    setActive = (active) => setActivity("active", active)
    const scheduler = createTextRevealScheduler(() => activity.active)

    const [document, setDocument] = createStore<SessionDocument>({
      sessionID: "paced-timeline",
      status: { type: options.completed ? "idle" : "busy" },
      diffs: [],
      messages: [
        { id: "user", type: "user", text: "Prompt", time: { created: 1 } },
        {
          id: "assistant",
          type: "assistant",
          agent: "build",
          model: STORY_MODEL,
          time: options.completed ? { created: 2, completed: 3 } : { created: 2 },
          content: initial ? [content(initial)] : [],
        },
      ],
    })

    finishParts = (parts, completed = true) => {
      setDocument("messages", 1, {
        content: parts.map(content),
        time: { created: 2, completed: completed ? 3 : undefined },
      })
      setDocument("status", { type: completed ? "idle" : "busy" })
    }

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
              setDocument("messages", 1, { content: [content(event.currentTarget.value)] })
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
            style={{ width: "320px", display: activity.active ? undefined : "none" }}
            ref={(element) => observer.observe(element, { subtree: true, childList: true, characterData: true })}
          >
            <Show
              when={timeline}
              fallback={
                <TextRevealSchedulerContext.Provider value={scheduler}>
                  <PacedMarkdown text={text()} cacheKey="paced-fixture" streaming={streaming()} />
                </TextRevealSchedulerContext.Provider>
              }
            >
              <CurrentSessionProviders document={document}>
                <SessionTimeline
                  document={document}
                  active={activity.active}
                  reasoningMode={options.reasoning ? "full" : undefined}
                />
              </CurrentSessionProviders>
            </Show>
          </div>
        </MarkdownProvider>
        <output data-testid="typed-frames">{JSON.stringify(frames())}</output>
      </DialogProvider>
    )
  }, host)

  return {
    finishParts,
    setActive,
    dispose: () => {
      dispose()
      host.remove()
    },
  }
}
