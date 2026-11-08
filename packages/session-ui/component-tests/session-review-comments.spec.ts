import { expect, story } from "../../stories/playwright/story"

story("panel code stays selectable without opening a comment", async ({ mount, page }) => {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"])
  const root = await mount("components-session-review--panel-comments")
  const line = root.locator('[data-line-type="change-addition"] [data-diff-span]')
  await line.click()
  await expect(root.getByRole("textbox")).toHaveCount(0)
  await root.locator('[data-column-number="1"]').click()
  await expect(root.getByRole("textbox")).toHaveCount(0)
  const first = root.getByText("export const first = 1", { exact: true })
  const last = root.getByText("export const last = 3", { exact: true })
  await first.dragTo(last)
  await expect.poll(() => page.evaluate(() => window.getSelection()?.toString())).toContain("export const value")
  await expect(root.getByRole("textbox")).toHaveCount(0)
  const selection = await page.evaluate(() => window.getSelection()?.toString())
  await page.keyboard.press("ControlOrMeta+C")
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(selection)
})

for (const input of [
  { split: false, side: "additions", reverse: false },
  { split: true, side: "additions", reverse: true },
  { split: true, side: "deletions", reverse: false },
] as const) {
  story(
    `panel comment drag selects a range (${input.split ? "split" : "unified"}, ${input.side}, ${input.reverse ? "up" : "down"})`,
    async ({ mount, page }) => {
      const root = await mount("components-session-review--panel-comments", { args: { split: input.split } })
      const code = input.split ? root.locator(`[data-code][data-${input.side}]`) : root
      const first = code.getByText("export const first = 1", { exact: true })
      const last = code.getByText("export const last = 3", { exact: true })
      await (input.reverse ? last : first).hover()
      const plus = root.getByRole("button", { name: "Comment", exact: true })
      await plus.hover()
      await page.mouse.down()
      await (input.reverse ? first : last).hover()
      await expect(root.getByRole("textbox")).toHaveCount(0)
      await expect(code.locator('[data-line="1"][data-selected-line]')).toHaveCount(1)
      await expect(code.locator('[data-line="3"][data-selected-line]')).toHaveCount(1)
      await page.mouse.up()
      const editor = root.locator('[data-component="line-comment-v2"][data-variant="editor"]')
      await expect(editor.getByRole("textbox")).toBeFocused()
      await expect(editor.locator('[data-slot="line-comment-v2-footer-meta"]')).toHaveText("lines 1-3")
      await editor.getByRole("textbox").fill("Review this range")
      await editor.getByRole("button", { name: "Comment", exact: true }).click()
      await expect(root.getByText("Review this range", { exact: true })).toBeVisible()
      await expect(root.getByRole("textbox")).toHaveCount(0)

      if (input.split) {
        await expect
          .poll(() =>
            code
              .locator("[data-line-annotation] slot")
              .evaluateAll((slots) =>
                slots
                  .flatMap((slot) =>
                    slot instanceof HTMLSlotElement ? slot.assignedElements().map((node) => node.textContent) : [],
                  )
                  .join(""),
              ),
          )
          .toContain("Review this range")
      }
    },
  )
}

story("panel plus opens one line by click or keyboard and cancels without losing text selection", async ({ mount }) => {
  const root = await mount("components-session-review--panel-comments")
  await root.locator('[data-line-type="change-deletion"] [data-diff-span]').hover()
  const plus = root.getByRole("button", { name: "Comment", exact: true })
  await plus.click()
  await expect(root.getByRole("textbox")).toBeVisible()
  await expect(root.locator('[data-slot="line-comment-v2-footer-meta"]')).toHaveText("line 2")
  await root.getByRole("textbox").fill("Unsubmitted draft")
  await root.getByRole("textbox").press("Escape")
  await expect(root.getByRole("textbox")).toHaveCount(0)
  await root.getByText("export const last = 3", { exact: true }).hover()
  await plus.focus()
  await plus.press("Enter")
  await expect(root.getByRole("textbox")).toBeFocused()
  await expect(root.locator('[data-slot="line-comment-v2-footer-meta"]')).toHaveText("line 3")
  await expect(root.getByRole("textbox")).toHaveValue("")
  await root.getByRole("button", { name: "Cancel", exact: true }).click()
  await root.getByText("export const last = 3", { exact: true }).dblclick()
  await expect(root.getByRole("textbox")).toHaveCount(0)
})

story("panel plus follows a new row after hovering a saved comment", async ({ mount }) => {
  const root = await mount("components-session-review--panel-comments")
  await expect(root.locator('[data-line] [style*="--syntax-"]')).not.toHaveCount(0)
  const plus = root.getByRole("button", { name: "Comment", exact: true })
  await root.getByText("export const first = 1", { exact: true }).hover()
  await plus.click()
  const editor = root.locator('[data-component="line-comment-v2"][data-variant="editor"]')
  await editor.getByRole("textbox").fill("Saved comment")
  await editor.getByRole("button", { name: "Comment", exact: true }).click()
  await root.getByText("Saved comment", { exact: true }).hover()
  await root.getByText("export const last = 3", { exact: true }).hover()
  await expect(root.locator('[data-column-number="3"] [data-utility-button]')).toBeVisible()
  await plus.click()
  await expect(editor.locator('[data-slot="line-comment-v2-footer-meta"]')).toHaveText("line 3")
})

story("panel upward cross-side comment anchors after the additions row", async ({ mount }) => {
  const root = await mount("components-session-review--panel-comments")
  const added = root.locator('[data-line="2"][data-line-type="change-addition"]')
  const deleted = root.locator('[data-line="2"][data-line-type="change-deletion"]')
  await expect(added.locator('[style*="--syntax-"]')).not.toHaveCount(0)
  await added.hover()
  await root.getByRole("button", { name: "Comment", exact: true }).dragTo(deleted)
  await expect(root.getByRole("textbox")).toBeVisible()
  await expect
    .poll(() =>
      root
        .locator("[data-content] [data-line-annotation]")
        .evaluate((node) => node.previousElementSibling?.getAttribute("data-line-type")),
    )
    .toBe("change-addition")
})

story("panel keeps plus under a stationary pointer when the diff refreshes", async ({ mount }) => {
  const root = await mount("components-session-review--panel-comments")
  await expect(root.locator('[data-line] [style*="--syntax-"]')).not.toHaveCount(0)
  await root.getByText("export const first = 1", { exact: true }).hover()
  const plus = root.getByRole("button", { name: "Comment", exact: true })
  await expect(plus).toBeVisible()
  await root.getByRole("button", { name: "Refresh diff", exact: true }).press("Enter")
  await expect(root.getByText("// Refreshed", { exact: true })).toBeVisible()
  await expect(plus).toBeVisible()
  await plus.click()
  await expect(root.locator('[data-slot="line-comment-v2-footer-meta"]')).toHaveText("line 1")
})

// Moved from packages/app/e2e/regression/review-line-comment.spec.ts
story("opens the comment editor when code is clicked", async ({ mount }) => {
  const root = await mount("components-session-review--interactive-comments")
  const review = root.locator('[data-component="session-review"]')
  await review.locator('[data-line-type="change-addition"] [data-diff-span]').click()
  await expect(review.getByRole("textbox")).toBeVisible()
  await expect(review.locator('[data-slot="line-comment-editor-label"]')).toHaveText("Commenting on line 2")
})

// Moved from packages/app/e2e/regression/review-line-comment.spec.ts
story("opens the comment editor when a line number is clicked", async ({ mount }) => {
  const root = await mount("components-session-review--interactive-comments")
  const review = root.locator('[data-component="session-review"]')
  await expect(review.getByText("export const first = 1", { exact: true })).toBeVisible()
  const number = review.locator('[data-column-number="1"]')
  await expect(number).toHaveCount(1)
  await number.click()
  await expect(review.getByRole("textbox")).toBeVisible()
  await expect(review.locator('[data-slot="line-comment-editor-label"]')).toHaveText("Commenting on line 1")
})

// Moved from packages/app/e2e/regression/review-line-comment.spec.ts
story("opens the comment editor for a line number range", async ({ mount }) => {
  const root = await mount("components-session-review--interactive-comments")
  const review = root.locator('[data-component="session-review"]')
  const first = review.locator('[data-column-number="1"]')
  const last = review.locator('[data-column-number="3"]')
  await expect(first).toHaveCount(1)
  await expect(last).toHaveCount(1)
  await first.dragTo(last)
  await expect(review.getByRole("textbox")).toBeVisible()
  await expect(review.locator('[data-slot="line-comment-editor-label"]')).toHaveText("Commenting on lines 1-3")
})

// Moved from packages/app/e2e/regression/review-line-comment.spec.ts
story("shows a comment button when a diff line is hovered", async ({ mount }) => {
  const root = await mount("components-session-review--interactive-comments")
  const review = root.locator('[data-component="session-review"]')
  const line = review.getByText("export const first = 1", { exact: true })
  const comment = review.getByRole("button", { name: "Comment", exact: true, includeHidden: true })
  await expect(comment).toHaveCount(1)
  await line.hover()
  await expect(comment).toBeVisible()
  await expect(comment).toHaveCSS("pointer-events", "auto")
  await comment.dispatchEvent("click")
  await expect(review.getByRole("textbox")).toBeVisible()
  await expect(review.locator('[data-slot="line-comment-editor-label"]')).toHaveText("Commenting on line 1")
})

story("keeps typed comment text while other lines and comments are used", async ({ mount, page }) => {
  const root = await mount("components-session-review--interactive-comments")
  const review = root.locator('[data-component="session-review"]')
  const textbox = review.getByRole("textbox")
  const firstLine = review.getByText("export const first = 1", { exact: true })

  await review.locator('[data-line-type="change-addition"] [data-diff-span]').click()
  await textbox.fill("first comment")
  await textbox.press("Enter")
  await expect(review.getByText("first comment", { exact: true })).toBeVisible()

  // The gutter button on another line used to replace the open edit with an empty draft.
  await review.getByRole("button", { name: "More options" }).click()
  await page.getByRole("menuitem", { name: "Edit" }).click()
  await expect(textbox).toHaveValue("first comment")
  await textbox.fill("edited comment")
  // A click on another line keeps the edit, and the highlight returns to the edited line.
  await firstLine.click()
  await expect(textbox).toHaveValue("edited comment")
  await expect(review.locator('[data-column-number="1"]')).not.toHaveAttribute("data-selected-line")
  await firstLine.hover()
  await review.getByRole("button", { name: "Comment", exact: true, includeHidden: true }).dispatchEvent("click")
  await expect(textbox).toHaveCount(1)
  await expect(textbox).toHaveValue("edited comment")
  await textbox.press("Enter")
  await expect(review.getByText("edited comment", { exact: true })).toBeVisible()

  // Deleting a comment used to discard the draft on another line.
  await firstLine.click()
  await expect(review.locator('[data-slot="line-comment-editor-label"]')).toHaveText("Commenting on line 1")
  await textbox.fill("draft text")
  await review.getByRole("button", { name: "More options" }).click()
  await page.getByRole("menuitem", { name: "Delete" }).click()
  await expect(review.getByText("edited comment", { exact: true })).toHaveCount(0)
  await expect(textbox).toHaveValue("draft text")
})

story("mentions in a diff comment pick a path, and Escape without a list cancels", async ({ mount }) => {
  const root = await mount("components-session-review--interactive-comments")
  const review = root.locator('[data-component="session-review"]')
  const textbox = review.getByRole("textbox")
  const items = review.locator('[data-slot="line-comment-mention-item"]')

  await review.locator('[data-line-type="change-addition"] [data-diff-span]').click()
  await textbox.pressSequentially("see @rev")
  await expect(items).toHaveCount(2)
  await textbox.press("ArrowDown")
  await expect(items.nth(1)).toHaveAttribute("data-active", "")
  await textbox.press("Enter")
  await expect(textbox).toHaveValue("see @src/review.test.ts ")
  await expect(items).toHaveCount(0)

  // A bare `@` shows no list, yet used to swallow the first Escape as if one were open.
  await textbox.pressSequentially("@")
  await textbox.press("Escape")
  await expect(textbox).toHaveCount(0)
})

story("a focus request opens the comment and clears once the comment shows", async ({ mount }) => {
  const root = await mount("components-session-review--focused-comment")
  const comment = root.locator('[data-comment-id="comment-1"]')
  const request = root.locator("output")

  await expect(comment).toBeVisible()
  await expect(comment).not.toHaveAttribute("data-open")
  await root.getByRole("button", { name: "Focus comment", exact: true }).click()
  await expect(comment).toHaveAttribute("data-open", "")
  await expect(request).toHaveText("none")
})

story("a focus request for a comment that never renders clears after the reveal times out", async ({ mount, page }) => {
  const root = await mount("components-session-review--focused-comment")
  const request = root.locator("output")

  await expect(root.locator('[data-comment-id="comment-1"]')).toBeVisible()
  await page.clock.install()
  await root.getByRole("button", { name: "Focus missing comment", exact: true }).click()

  // The request used to clear on the next frame, before the comment could render.
  await page.clock.runFor(1000)
  await expect(request).toHaveText("missing")

  await page.clock.runFor(1100)
  await expect(request).toHaveText("none")
})
