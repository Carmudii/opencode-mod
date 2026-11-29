import { expect, sourceURL, story } from "../../stories/playwright/story"

const fixture = sourceURL(new URL("./timeline-row-replacement.fixture.tsx", import.meta.url))

for (const mode of ["signal", "reconcile"] as const) {
  story(`replaces a streaming Thinking row with AssistantPart through ${mode}`, async ({ mount, page }, testInfo) => {
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text())
    })
    await mount("ui-text-shimmer--inactive")

    const controls = await page.evaluateHandle(
      async ({ fixture, mode }) => {
        const { mountTimelineRowReplacement } = await import(fixture)

        return mountTimelineRowReplacement(mode)
      },
      { fixture, mode },
    )

    try {
      const root = page.getByTestId("timeline-row-replacement")
      const thinking = root.locator('[data-timeline-row="Thinking"]')
      const content = root.locator('[data-component="markdown"]')
      await expect(thinking).toHaveCount(1)
      await expect(root.getByTestId("row-key")).toHaveText("thinking:row-user")
      await expect(content).toHaveText("Inspecting the streaming row.")
      await expect(thinking.locator('[data-slot="collapsible-trigger"]')).toHaveAttribute("aria-expanded", "true")

      await root.getByRole("button", { name: "Stream reasoning", exact: true }).click()
      // Streaming Markdown can withhold trailing punctuation until completion.
      await expect(content).toContainText("Inspecting the streaming row. The result is ready")
      await expect(thinking).toHaveCount(1)

      await root.getByRole("button", { name: "Finish reasoning", exact: true }).click()
      expect(errors).toEqual([])
      await expect(thinking).toHaveCount(0)
      await expect(root.locator('[data-timeline-row="AssistantPart"]')).toHaveCount(1)
      await expect(root.getByTestId("row-key")).toHaveText(/^assistant-part:part:/)
      await expect(content).toHaveText("Inspecting the streaming row. The result is ready.")

      const trigger = root.locator('[data-slot="collapsible-trigger"]')
      await expect(trigger).toHaveAttribute("aria-expanded", "true")
      await trigger.click()
      await expect(trigger).toHaveAttribute("aria-expanded", "false")
      await expect(content).toBeHidden()
      await trigger.click()
      await expect(content).toBeVisible()
      await expect(content).toHaveText("Inspecting the streaming row. The result is ready.")
      expect(errors).toEqual([])

      if (testInfo.repeatEachIndex === 0)
        await testInfo.attach("completed-row", {
          body: await root.screenshot({ path: testInfo.outputPath("completed-row.png") }),
          contentType: "image/png",
        })
    } finally {
      await controls.evaluate((fixture) => fixture.dispose())
      await controls.dispose()
    }
  })
}

story("updates a Thinking reference without replacing the keyed row", async ({ mount, page }, testInfo) => {
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text())
  })
  await mount("ui-text-shimmer--inactive")

  const controls = await page.evaluateHandle(async (fixture) => {
    const { mountTimelineRowReplacement } = await import(fixture)

    return mountTimelineRowReplacement("signal")
  }, fixture)

  try {
    const root = page.getByTestId("timeline-row-replacement")
    const thinking = root.locator('[data-timeline-row="Thinking"]')
    const content = thinking.locator('[data-component="markdown"]')
    const trigger = thinking.locator('[data-slot="collapsible-trigger"]')
    await expect(content).toHaveText("Inspecting the streaming row.")
    await expect(trigger).toHaveAttribute("aria-expanded", "true")
    await thinking.evaluate((element) => element.setAttribute("data-fixture-marker", "retained"))

    await root.getByRole("button", { name: "Replace reasoning reference", exact: true }).click()
    await expect(root.getByTestId("row-key")).toHaveText("thinking:row-user")
    await expect(thinking).toHaveAttribute("data-fixture-marker", "retained")
    await expect(thinking.locator('[data-timeline-part-id="row-next-assistant:reasoning:0"]')).toHaveCount(1)
    await expect(thinking.locator('[data-timeline-part-id="row-assistant:reasoning:0"]')).toHaveCount(0)
    await expect(content).toContainText("Inspecting a different reasoning part")
    await expect(content).not.toContainText("Inspecting the streaming row")
    await trigger.click()
    await expect(trigger).toHaveAttribute("aria-expanded", "false")
    await expect(content).toBeHidden()
    await trigger.click()
    await expect(trigger).toHaveAttribute("aria-expanded", "true")
    await expect(content).toBeVisible()
    await expect(content).toContainText("Inspecting a different reasoning part")
    await expect(thinking).toHaveAttribute("data-fixture-marker", "retained")
    expect(errors).toEqual([])

    if (testInfo.repeatEachIndex === 0)
      await testInfo.attach("updated-thinking-row", {
        body: await root.screenshot({ path: testInfo.outputPath("updated-thinking-row.png") }),
        contentType: "image/png",
      })
  } finally {
    await controls.evaluate((fixture) => fixture.dispose())
    await controls.dispose()
  }
})
