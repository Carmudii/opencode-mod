import { describe, expect, test } from "bun:test"
import parsers from "../../src/parsers-config"
import { filetype } from "../../src/util/filetype"

describe("util.filetype", () => {
  test("maps filenames to presentation languages", () => {
    expect(filetype("component.tsx")).toBe("typescript")
    expect(filetype("script.js")).toBe("typescript")
    expect(filetype("main.py")).toBe("python")
    expect(filetype("README.unknown")).toBeUndefined()
  })

  test("maps shell filenames to the registered bash parser", () => {
    const languages = ["script.sh", "script.bash", "script.zsh", "script.ksh"].map(filetype)
    expect(languages).toEqual(["bash", "bash", "bash", "bash"])
    expect(parsers.parsers.some((parser) => languages.every((language) => language === parser.filetype))).toBe(true)
  })

  test("uses the Swift highlight query verified with grammar 0.7.1", () => {
    const swift = parsers.parsers.find((parser) => parser.filetype === filetype("View.swift"))
    expect(swift?.wasm).toBe(
      "https://github.com/alex-pinkus/tree-sitter-swift/releases/download/0.7.1/tree-sitter-swift.wasm",
    )
    expect(swift?.queries.highlights).toEqual([
      "https://raw.githubusercontent.com/alex-pinkus/tree-sitter-swift/7c2f26b5dce12e82ef2bd932a883ef514ae566b8/queries/highlights.scm",
    ])
  })

  test("uses none for missing filenames", () => {
    expect(filetype()).toBe("none")
    expect(filetype("")).toBe("none")
  })
})
