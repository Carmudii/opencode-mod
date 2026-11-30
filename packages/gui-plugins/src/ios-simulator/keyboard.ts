import type { IosSimulator } from "@opencode/schema/ios-simulator"

type Action = Extract<typeof IosSimulator.Action.Type, { type: "inputText" | "key" }>
type Key = Extract<Action, { type: "key" }>["key"]
const keys = new Set<string>([
  "Enter",
  "Backspace",
  "Delete",
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
] satisfies Key[])

/** Bind the empty editable touch surface to the same ordered queue that owns its taps. */
export function bindSimulatorKeyboard(element: HTMLElement, submit: (action: Action, focus: AbortSignal) => void) {
  const doc = element.ownerDocument
  const view = doc.defaultView!
  const listeners = new AbortController()
  const options = { signal: listeners.signal }
  let focus: AbortController | undefined
  let composing: AbortSignal | undefined

  function activate() {
    if (!doc.hidden && doc.activeElement === element) focus ??= new AbortController()
  }

  function reset() {
    focus?.abort()
    focus = undefined
    composing = undefined
    element.replaceChildren()
  }

  function leave() {
    reset()
    if (doc.activeElement === element) element.blur()
  }

  function current(event: Event) {
    if (event.target === element && doc.activeElement === element && !doc.hidden) return focus?.signal
  }

  function text(value: string, signal: AbortSignal) {
    // The API counts UTF-16 units. Keep pairs together across long paste requests.
    for (let start = 0; start < value.length; ) {
      let end = Math.min(start + 4096, value.length)
      if (end < value.length && value.charCodeAt(end) >= 0xdc00 && value.charCodeAt(end) <= 0xdfff) end--
      submit({ type: "inputText", text: value.slice(start, end) }, signal)
      start = end
    }
  }

  element.addEventListener("focus", activate, options)
  element.addEventListener("blur", reset, options)
  view.addEventListener("blur", leave, options)
  view.addEventListener("pagehide", leave, options)
  doc.addEventListener(
    "visibilitychange",
    () => {
      if (doc.hidden) leave()
    },
    options,
  )
  activate()

  element.addEventListener(
    "keydown",
    (event) => {
      const signal = current(event)
      if (!signal || event.defaultPrevented || composing || event.isComposing || event.keyCode === 229) return
      if (event.ctrlKey || event.metaKey || event.altKey) return
      if (!keys.has(event.key) || (event.shiftKey && event.key !== "Enter")) return
      event.preventDefault()
      event.stopPropagation()
      submit({ type: "key", key: event.key as Key }, signal)
    },
    options,
  )

  element.addEventListener(
    "compositionstart",
    (event) => {
      composing = current(event)
    },
    options,
  )
  element.addEventListener(
    "compositionend",
    (event) => {
      if (composing && composing === current(event)) text(event.data, composing)
      composing = undefined
      element.replaceChildren()
    },
    options,
  )

  element.addEventListener(
    "paste",
    (event) => {
      const signal = current(event)
      if (!signal || event.defaultPrevented || !event.clipboardData) return
      event.preventDefault()
      event.stopPropagation()
      text(event.clipboardData.getData("text/plain"), signal)
    },
    options,
  )

  element.addEventListener(
    "beforeinput",
    (event) => {
      const signal = current(event)
      if (!signal || event.defaultPrevented || composing || event.isComposing) return
      event.preventDefault()
      if (event.inputType === "insertText" || event.inputType === "insertReplacementText")
        text(event.data ?? "", signal)
      if (event.inputType === "insertFromPaste")
        text(event.dataTransfer?.getData("text/plain") ?? event.data ?? "", signal)
      if (event.inputType === "insertParagraph" || event.inputType === "insertLineBreak")
        submit({ type: "key", key: "Enter" }, signal)
      if (event.inputType === "deleteContentBackward") submit({ type: "key", key: "Backspace" }, signal)
      if (event.inputType === "deleteContentForward") submit({ type: "key", key: "Delete" }, signal)
    },
    options,
  )
  // Some IME edits are non-cancelable. Clear their transient DOM once committed.
  element.addEventListener(
    "input",
    () => {
      if (!composing) element.replaceChildren()
    },
    options,
  )

  return () => {
    listeners.abort()
    leave()
  }
}
