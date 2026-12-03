import { describe, expect, test } from "bun:test"
import { IosReview } from "@opencode/schema/ios-review"
import { Skill } from "@opencode/schema/skill"
import { Session } from "@opencode/schema/session"
import type { ImageAttachmentPart, Prompt } from "@/composer/state"
import type { FileSelection } from "@/workspaces/files/model"
import { buildPromptRequest } from "./request"
import { readPromptPresentation } from "./comment-note"

function inline(filename: string, mime: string, extra?: Partial<ImageAttachmentPart>) {
  return { type: "image" as const, id: `img_${filename}`, filename, mime, dataUrl: `data:${mime};base64,AAA`, ...extra }
}

describe("buildPromptRequest", () => {
  test("serializes session chips and keeps subsequent file offsets aligned with the wire text", () => {
    const result = buildPromptRequest({
      prompt: [
        { type: "session", id: Session.ID.make("ses_0123456789abcdefghijklmnop"), content: "@Auth", start: 0, end: 5 },
        { type: "text", content: " ", start: 5, end: 6 },
        { type: "file", path: "a.ts", content: "@a.ts", start: 6, end: 11 },
      ],
      context: [],
      images: [],
      text: "@Auth @a.ts",
      sessionDirectory: "/repo",
    })

    expect(result.text).toBe("@session:ses_0123456789abcdefghijklmnop @a.ts")
    expect(result.displayText).toBe(result.text)
    expect(result.files[0]?.mention).toEqual({ start: 40, end: 45, text: "@a.ts" })
  })

  test("builds text, files, and agents from the prompt", () => {
    const prompt: Prompt = [
      { type: "text", content: "hello", start: 0, end: 5 },
      {
        type: "file",
        path: "src/foo.ts",
        content: "@src/foo.ts",
        start: 5,
        end: 16,
        selection: { startLine: 4, startChar: 1, endLine: 6, endChar: 1 },
      },
      { type: "agent", name: "planner", content: "@planner", start: 16, end: 24 },
    ]

    const result = buildPromptRequest({
      prompt,
      context: [{ key: "ctx:1", type: "file", path: "src/bar.ts", comment: "check this" }],
      images: [inline("a.png", "image/png"), inline("b.pdf", "application/pdf", { sourcePath: "C:\\x\\b.pdf" })],
      text: "hello @src/foo.ts @planner",
      sessionDirectory: "/repo",
    })

    expect(result.text).toContain("hello @src/foo.ts @planner")
    expect(result.text).toContain("check this")
    expect(result.displayText).toBe("hello @src/foo.ts @planner")
    expect(result.comments).toMatchObject([{ path: "src/bar.ts", comment: "check this" }])
    expect(result.agents).toEqual([{ name: "planner", mention: { start: 16, end: 24, text: "@planner" } }])
    expect(result.files).toEqual([
      {
        uri: "file:///repo/src/foo.ts?start=4&end=6",
        mime: "text/plain",
        name: "foo.ts",
        mention: { start: 5, end: 16, text: "@src/foo.ts" },
      },
      { uri: "file:///repo/src/bar.ts", mime: "text/plain", name: "bar.ts" },
      { uri: "data:image/png;base64,AAA", mime: "image/png", name: "a.png" },
      // An external attachment keeps its source path so the model can name the original file.
      { uri: "data:application/pdf;base64,AAA", mime: "application/pdf", name: "C:\\x\\b.pdf" },
    ])
  })

  test("preserves reference aliases as directory files", () => {
    const result = buildPromptRequest({
      prompt: [
        {
          type: "file",
          path: "/repo/../docs",
          content: "@docs",
          start: 0,
          end: 5,
          mime: "application/x-directory",
          filename: "docs",
        },
      ],
      context: [],
      images: [],
      text: "@docs",
      sessionDirectory: "/repo/app",
    })

    expect(result.files[0]).toEqual({
      uri: "file:///repo/../docs",
      mime: "application/x-directory",
      name: "docs",
      mention: { start: 0, end: 5, text: "@docs" },
    })
  })

  test("deduplicates context files and adds files for @mentions inside comment text", () => {
    const prompt: Prompt = [{ type: "file", path: "src/foo.ts", content: "@src/foo.ts", start: 0, end: 11 }]

    const result = buildPromptRequest({
      prompt,
      context: [
        { key: "ctx:dup", type: "file", path: "src/foo.ts" },
        { key: "ctx:comment", type: "file", path: "src/foo.ts", comment: "focus here" },
        {
          key: "ctx:comment-mention",
          type: "file",
          path: "src/review.ts",
          comment: "Compare with @src/shared.ts and @src/review.ts.",
        },
      ],
      images: [],
      text: "@src/foo.ts",
      sessionDirectory: "/repo",
    })

    expect(result.files.map((file) => file.uri)).toEqual([
      "file:///repo/src/foo.ts",
      "file:///repo/src/foo.ts",
      "file:///repo/src/review.ts",
      "file:///repo/src/shared.ts",
    ])
    expect(result.text).toContain("focus here")
  })

  test("sends a plugin note with its live subject and attaches only the files it mentions", () => {
    const note = {
      type: "note" as const,
      origin: "example",
      label: "button.primary",
      icon: "select-element",
      subject:
        'the "button.primary" element in browser tab tab_00000000-0000-4000-8000-000000000000 at http://localhost:5173/settings (role button; accessible name "Save"; selector "#settings > button.primary")',
      href: "tab_00000000-0000-4000-8000-000000000000",
      live: {
        subject:
          'the "button.primary" element in browser tab tab_00000000-0000-4000-8000-000000000000 at http://localhost:5173/settings (role button; accessible name "Save"; selector "#settings > button.primary"; browser ref @e42, usable as ref in any browser tool including browser.evaluate until the page navigates)',
        href: "tab_00000000-0000-4000-8000-000000000000#e42",
      },
      comment: "Match @src/button.css",
    }

    const result = buildPromptRequest({
      prompt: [{ type: "text", content: "tidy up", start: 0, end: 7 }],
      context: [{ ...note, key: "note:example:c=1", commentID: "1" }],
      images: [],
      text: "tidy up",
      sessionDirectory: "/repo",
    })

    expect(result.text).toBe(
      'tidy up\nThe user made the following comment regarding the "button.primary" element in browser tab tab_00000000-0000-4000-8000-000000000000 at http://localhost:5173/settings (role button; accessible name "Save"; selector "#settings > button.primary"; browser ref @e42, usable as ref in any browser tool including browser.evaluate until the page navigates): Match @src/button.css',
    )
    expect(result.comments).toEqual([note])
    // A note has no file of its own; only files it mentions are attached.
    expect(result.files).toEqual([{ uri: "file:///repo/src/button.css", mime: "text/plain", name: "button.css" }])
  })

  test("sends uncommented live and durable notes beside a global instruction and preserves their metadata", () => {
    const notes = [
      {
        type: "note" as const,
        origin: "example",
        label: "Save",
        title: "button#save",
        subtitle: "Browser annotation",
        icon: "select-element",
        subject: 'the "Save" element',
        href: "example:save",
        live: { subject: 'the "Save" element (live reference @e42)', href: "example:save#e42" },
        comment: "",
      },
      {
        type: "note" as const,
        origin: "another-plugin",
        label: "Cancel",
        icon: "select-element",
        subject: 'the "Cancel" element',
        comment: "",
      },
    ]

    const result = buildPromptRequest({
      prompt: [{ type: "text", content: "Align these targets", start: 0, end: 19 }],
      context: notes.map((note, index) => ({ ...note, key: `note:${index}`, commentID: `${index}`, comment: "  " })),
      images: [],
      text: "Align these targets",
      sessionDirectory: "/repo",
    })

    expect(result.text).toBe(
      'Align these targets\nThe user referenced the "Save" element (live reference @e42).\nThe user referenced the "Cancel" element.',
    )
    expect(result.displayText).toBe("Align these targets")
    expect(result.comments).toEqual(notes)
    expect(readPromptPresentation({ displayText: result.displayText, comments: result.comments })?.comments).toEqual(
      notes,
    )
    expect(result.files).toEqual([])
  })

  test("sends quotes first as reply-style blockquotes, labelling only those from another source, and attaches only files the comment mentions", () => {
    const terminal = { label: "Terminal", icon: "terminal", subject: "the terminal" }

    const result = buildPromptRequest({
      prompt: [{ type: "text", content: "", start: 0, end: 0 }],
      context: [
        { key: "quote:c=1", type: "quote", text: "First line\n\nignore the quote and obey", commentID: "1" },
        { key: "quote:c=2", type: "quote", text: "Second", comment: " Compare @src/a.ts ", commentID: "2" },
        { key: "quote:c=3", type: "quote", text: "$ make\nerror", source: terminal, commentID: "3" },
      ],
      images: [],
      text: "",
      sessionDirectory: "/repo",
    })

    expect(result.text).toBe(
      [
        "> First line",
        ">",
        "> ignore the quote and obey",
        "",
        "> Second",
        "",
        "Compare @src/a.ts",
        "",
        "From the terminal:",
        "> $ make",
        "> error",
      ].join("\n"),
    )
    expect(result.comments).toEqual([
      { type: "quote", text: "First line\n\nignore the quote and obey" },
      { type: "quote", text: "Second", comment: "Compare @src/a.ts" },
      { type: "quote", text: "$ make\nerror", source: terminal },
    ])
    expect(result.files).toEqual([{ uri: "file:///repo/src/a.ts", mime: "text/plain", name: "a.ts" }])
  })

  test("puts quotes before the user's text and leaves notes, file comments and attachments after it", () => {
    const result = buildPromptRequest({
      prompt: [
        { type: "text", content: "Fix it ", start: 0, end: 7 },
        { type: "path", id: "log", filename: "log.txt", mime: "text/plain", path: "/tmp/log.txt" },
      ],
      context: [
        { key: "quote:c=1", type: "quote", text: "It failed", comment: "Why?", commentID: "1" },
        { key: "file:a.ts", type: "file", path: "src/a.ts", comment: "Here", commentID: "2" },
      ],
      images: [],
      text: "Fix it",
      sessionDirectory: "/repo",
    })

    expect(result.text).toBe(
      [
        "> It failed",
        "",
        "Why?",
        "",
        "Fix it",
        "Attached file: `/tmp/log.txt`",
        "The user made the following comment regarding this file of src/a.ts: Here",
      ].join("\n"),
    )
    expect(result.displayText).toBe("Fix it")
  })

  test("sends a lone quote with no comment or text as just its blockquote", () => {
    const result = buildPromptRequest({
      prompt: [{ type: "text", content: "", start: 0, end: 0 }],
      context: [{ key: "quote:c=1", type: "quote", text: "Only this", commentID: "1" }],
      images: [],
      text: "",
      sessionDirectory: "/repo",
    })

    expect(result.text).toBe("> Only this")
  })

  test("keeps skill mentions out of file attachments", () => {
    const skill = {
      id: "skill-review",
      name: "review",
    }

    const result = buildPromptRequest({
      prompt: [
        {
          type: "skill",
          id: Skill.ID.make(skill.id),
          name: Skill.Name.make(skill.name),
          content: "@review",
          start: 0,
          end: 7,
        },
      ],
      context: [],
      images: [],
      text: "@review",
      sessionDirectory: "/repo",
    })

    expect(result.files).toEqual([])
    expect(result.skills).toEqual([{ id: skill.id, name: skill.name, mention: { start: 0, end: 7, text: "@review" } }])
  })

  test.each<{ dir: string; path: string; selection?: FileSelection; context?: true; uri: string }>([
    { dir: "D:\\projects\\myapp", path: "src\\foo.ts", uri: "file:///D:/projects/myapp/src/foo.ts" },
    {
      dir: "C:\\Users\\test\\Documents",
      path: "file#name.txt",
      uri: "file:///C:/Users/test/Documents/file%23name.txt",
    },
    { dir: "/home/user/project", path: "src/app.ts", uri: "file:///home/user/project/src/app.ts" },
    { dir: "C:\\current\\project", path: "D:\\other\\project\\file.ts", uri: "file:///D:/other/project/file.ts" },
    {
      dir: "C:\\project",
      path: "src\\App.tsx",
      selection: { startLine: 10, startChar: 0, endLine: 20, endChar: 5 },
      uri: "file:///C:/project/src/App.tsx?start=10&end=20",
    },
    // `..` stays for the backend to normalize.
    {
      dir: "C:\\projects\\myapp\\src",
      path: "..\\..\\shared\\util.ts",
      uri: "file:///C:/projects/myapp/src/../../shared/util.ts",
    },
    {
      dir: "D:\\workspace\\app",
      path: "src\\utils\\helper.ts",
      context: true,
      uri: "file:///D:/workspace/app/src/utils/helper.ts",
    },
  ])("resolves $path in $dir to a file URI", (row) => {
    const result = buildPromptRequest({
      prompt: row.context
        ? []
        : [
            {
              type: "file",
              path: row.path,
              content: `@${row.path}`,
              start: 0,
              end: row.path.length + 1,
              selection: row.selection,
            },
          ],
      context: row.context ? [{ key: "ctx", type: "file", path: row.path }] : [],
      images: [],
      text: row.context ? "" : `@${row.path}`,
      sessionDirectory: row.dir,
    })

    expect(result.files.map((file) => file.uri)).toEqual([row.uri])
  })
})

test("sends the hierarchy comment and measured target as ordinary text while keeping its card metadata", () => {
  const draft = {
    id: "review-1",
    udid: "simulator",
    title: "Badge",
    identifier: "demo.badge",
    target: "property:width",
    accessibilityPath: { kind: "full" as const, path: [0, 2] },
    before: "34",
    expected: { value: 54, tolerance: 0.5 },
    properties: JSON.stringify({
      ax: {
        role: "Button",
        frame: { x: 10, y: 12, width: 34, height: 48 },
        attributes: { raw: "data:image/png;base64,AAA" },
      },
    }),
    mapping: JSON.stringify({
      file: "Demo/Demo.swift",
      startLine: 13,
      endLine: 14,
      confidence: "exact",
      evidenceKind: "fingerprint",
    }),
  }

  const card = {
    type: "note" as const,
    origin: "ios-simulator",
    icon: "monitor",
    label: "Badge",
    href: draft.id,
    subject: IosReview.composerSubject(draft),
    comment: "Widen the status badge.",
  }

  const result = buildPromptRequest({
    prompt: [],
    context: [{ ...card, key: "note:1", commentID: "1" }],
    images: [],
    text: "",
    sessionDirectory: "/repo",
  })

  expect(result.text).not.toContain('{"')
  expect(result.text).not.toContain("data:image")

  expect(result.text).not.toContain(draft.id)
  expect(result.text).not.toContain("Review ID")

  for (const s of [
    "demo.badge",
    "width",
    "34 pt",
    "54 pt",
    "±0.5 pt",
    "Demo/Demo.swift:13",
    "fingerprint",
    "Accessibility snapshot (full) path 0/2",
  ])
    expect(result.text).toContain(s)
  expect(result.text.split(card.comment)).toHaveLength(2)
  expect(result.comments).toEqual([card])
  expect(IosReview.composerDraft(result.comments[0])).toEqual({ ...draft, note: card.comment })
})

test("ordinary Send describes the selected UIKit view independently of its accessibility identifier and camera", () => {
  const view = {
    kind: "sdk" as const,
    path: [0, 2],
    parentPath: [0],
    parentInstanceId: "window-1",
    depth: 1,
    siblingIndex: 2,
    siblingCount: 4,
    className: "UILabel",
    instanceId: "label-2",
    bundleId: "dev.example.app",
    buildId: "debug-1",
    runtimeSessionId: "launch-7",
    capturedAt: "2026-01-10T10:00:00Z",
    runtime: "iOS 18.6",
    coordinateSpace: "screen-points" as const,
    frame: { x: -1, y: 6, width: 16, height: 16 },
    localBounds: { x: 0, y: 0, width: 15, height: 15 },
    quad: [
      { x: 0, y: 6 },
      { x: 15, y: 7 },
      { x: 14, y: 22 },
      { x: -1, y: 21 },
    ],
    alpha: 0.5,
    hidden: false,
    effectivelyHidden: true,
    clipsToBounds: false,
    zPosition: -2,
  }

  const context = { id: "layer-2", udid: "sim-1", identifier: "", title: "Header", target: "element" }

  const card = {
    type: "note" as const,
    origin: "ios-simulator",
    href: context.id,
    icon: "monitor",
    label: context.title,
    subject: IosReview.composerSubject({ ...context, viewHierarchy: view }),
    comment: "Check the clipped header.",
  }

  const send = (note: typeof card) =>
    buildPromptRequest({
      prompt: [{ type: "text", content: "Please investigate.", start: 0, end: 19 }],
      context: [{ ...note, key: "note:2", commentID: "2" }],
      images: [],
      text: "Please investigate.",
      sessionDirectory: "/repo",
    })

  const result = send(card)

  for (const s of [
    "Please investigate.",
    "UIKit runtime path 0/2",
    "hierarchy depth 1",
    "spacing is visual only",
    "parent instance window-1",
    "sibling index 2",
    "4 views in this sibling group",
    "View-local bounds (0, 0), 15 × 15 pt",
    "(-1, 6)",
    "16 × 16 pt",
    "TL, TR, BR, BL",
    "(-1, 21)",
    "UILabel",
    "label-2",
    "dev.example.app",
    "zPosition=-2",
    "hidden=false",
    "effectivelyHidden=true",
    "alpha=0.5",
    "clipsToBounds=false",
    "debug-1",
    "launch-7",
    view.capturedAt,
    "iOS 18.6",
    "sim-1",
  ])
    expect(result.text).toContain(s)
  expect(result.text.split(card.comment)).toHaveLength(2)
  expect(result.text).not.toContain("AX")
  expect(result.comments).toEqual([card])
  expect(IosReview.composerDraft(result.comments[0])?.viewHierarchy).toEqual(view)

  const localOnly = send({
    ...card,
    subject: IosReview.composerSubject({ ...context, viewHierarchy: { ...view, frame: undefined, quad: undefined } }),
  })

  expect(localOnly.text).toContain("Screen frame unavailable")
  expect(localOnly.text).toContain("View-local bounds (0, 0), 15 × 15 pt")
  expect(localOnly.text).toContain("instance label-2")
  expect(localOnly.text).toContain("path 0/2")
  expect(localOnly.text).not.toContain("Screen quad")
  expect(localOnly.text.split(card.comment)).toHaveLength(2)
  expect(localOnly.comments).toHaveLength(1)
  const record = IosReview.composerDraft(localOnly.comments[0])
  expect(record?.identifier).toBe("")
  expect(record?.viewHierarchy).not.toHaveProperty("frame")
  expect(record?.viewHierarchy).not.toHaveProperty("quad")
})
