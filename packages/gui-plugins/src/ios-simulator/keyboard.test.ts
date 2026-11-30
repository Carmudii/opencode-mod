import { expect, test } from "bun:test"
import { bindSimulatorKeyboard } from "./keyboard"

function screen() {
  const element = document.createElement("div")
  element.tabIndex = 0
  element.contentEditable = "true"
  document.body.append(element)
  const calls: Parameters<Parameters<typeof bindSimulatorKeyboard>[1]>[] = []
  const unbind = bindSimulatorKeyboard(element, (...input) => calls.push(input))
  element.focus()
  return {
    element,
    calls,
    unbind,
    input: (inputType: string, data: string | null) =>
      element.dispatchEvent(new InputEvent("beforeinput", { bubbles: true, cancelable: true, inputType, data })),
    key: (key: string, init: KeyboardEventInit = {}) =>
      element.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key, ...init })),
    [Symbol.dispose]() {
      unbind()
      element.remove()
    },
  }
}

test("commits complete text chunks and key repeats in event order under one focus lease", () => {
  using s = screen()
  const paste = "a".repeat(4095) + "🙂" + "b".repeat(4095)
  s.input("insertFromPaste", paste)
  s.key("Backspace")
  s.key("Backspace", { repeat: true })
  s.input("insertText", "Z")
  s.key("ArrowLeft")
  s.key("Enter")
  expect(s.calls.map(([action]) => action)).toEqual([
    { type: "inputText", text: "a".repeat(4095) },
    { type: "inputText", text: "🙂" + "b".repeat(4094) },
    { type: "inputText", text: "b" },
    { type: "key", key: "Backspace" },
    { type: "key", key: "Backspace" },
    { type: "inputText", text: "Z" },
    { type: "key", key: "ArrowLeft" },
    { type: "key", key: "Enter" },
  ])
  const lease = s.calls[0][1]
  expect(s.calls.every(([, signal]) => signal === lease && !signal.aborted)).toBe(true)
  expect(s.key("Tab")).toBe(true)
  expect(s.key("Escape")).toBe(true)
  expect(s.key("Enter", { metaKey: true })).toBe(true)
  expect(s.key("ArrowLeft", { ctrlKey: true })).toBe(true)
  expect(s.calls).toHaveLength(8)
  s.element.blur()
  expect(lease.aborted).toBe(true)
  s.input("insertText", "inactive")
  expect(s.calls).toHaveLength(8)
})

test("commits an IME candidate once and drops composition from a previous focus or device binding", () => {
  using s = screen()
  // happy-dom implements CompositionEvent as Event and omits the native data property.
  const composition = (type: string, data: string) =>
    s.element.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { data }))
  composition("compositionstart", "")
  s.input("insertCompositionText", "ni")
  s.key("Enter", { isComposing: true })
  composition("compositionend", "你")
  s.input("insertFromComposition", "你")
  expect(s.calls.map(([action]) => action)).toEqual([{ type: "inputText", text: "你" }])
  const previous = s.calls[0][1]
  composition("compositionstart", "")
  s.element.blur()
  s.element.focus()
  composition("compositionend", "obsolete")
  s.input("insertText", "fresh")
  expect(previous.aborted).toBe(true)
  expect(s.calls.map(([action]) => action)).toEqual([
    { type: "inputText", text: "你" },
    { type: "inputText", text: "fresh" },
  ])
  composition("compositionstart", "")
  s.unbind()
  const next: string[] = []
  const dispose = bindSimulatorKeyboard(s.element, (action) => next.push(action.type))
  try {
    s.element.focus()
    composition("compositionend", "old-device")
    expect(next).toEqual([])
    s.key("Delete")
    expect(next).toEqual(["key"])
    expect(s.calls[1][1].aborted).toBe(true)
  } finally {
    dispose()
  }
})
