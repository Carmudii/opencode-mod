import { expect, type Page } from "@playwright/test"
import { IosReview } from "@opencode/schema/ios-review"
import { InvalidRequestError } from "../../../protocol/src/errors"
import { Schema } from "effect"

export async function mockIosReview(page: Page, sessionID: string) {
  const records = new Map<string, IosReview.Comment>()
  const list = () => ({ comments: [...records.values()] })
  await page.route("**/api/experimental/ios-review?*", (route) => {
    expect(new URL(route.request().url()).searchParams.get("sessionID")).toBe(sessionID)

    return route.fulfill({ json: list() })
  })
  await page.route("**/api/experimental/ios-review/comment", (route) => {
    const body = route.request().postDataJSON()
    expect(body.sessionID).toBe(sessionID)
    const { id, revision, action } = Schema.decodeUnknownSync(IosReview.Mutation)(body)
    const row = records.get(id)

    if (!row || revision !== row.revision)
      return route.fulfill({ status: 409, json: { message: "Conflicting review revision" } })
    expect(action).toEqual({ type: "verify" })
    records.set(id, {
      ...row,
      revision: revision + 1,
      status: "AWAITING_REVIEW",
      verification: {
        at: new Date().toISOString(),
        outcome: "passed",
        actual: 64,
        reason: "Runtime width measured",
      },
    })

    return route.fulfill({ json: list() })
  })

  const pictures = new Map<string, string>()
  const reads: string[] = []
  await page.route("**/api/experimental/ios-review/capture", (route) => {
    const { sessionID: session, id, revision, kind } = route.request().postDataJSON()
    expect(session).toBe(sessionID)
    expect(records.get(id)?.revision).toBe(revision)
    expect(kind).toBe("after")
    pictures.set(id + kind, pictures.get(id + "before")!)

    return route.fulfill({ json: { id, kind } })
  })
  await page.route("**/api/experimental/ios-review/evidence*", async (route) => {
    if (route.request().method() === "POST") {
      const body = route.request().postDataJSON()
      expect(body.sessionID).toBe(sessionID)
      const { id, revision, kind, image } = Schema.decodeUnknownSync(IosReview.Attach)(body)
      expect(revision).toBe(records.get(id)?.revision)
      pictures.set(id + kind, image)

      return route.fulfill({ json: { id, kind } })
    }

    const query = new URL(route.request().url()).searchParams
    expect(query.get("sessionID")).toBe(sessionID)
    const id = query.get("id")!
    const kind = query.get("kind")!
    reads.push(id + kind)
    const image = pictures.get(id + kind)

    return image
      ? route.fulfill({
          json: {
            id,
            kind,
            image,
            attachedAt: "2026-11-29T05:06:00Z",
            source: kind === "after" ? "simulator" : "attachment",
            ...(kind === "after" && {
              capture: {
                capturedAt: "2026-11-29T05:05:00Z",
                buildId: "native-build",
                runtimeSessionId: "native-runtime",
              },
            }),
          },
        })
      : route.fulfill({ status: 400, json: new InvalidRequestError({ message: "Missing evidence" }) })
  })

  return { records, pictures, reads }
}

export async function mockReviewPhones(page: Page) {
  const devices = [
    { udid: "a", name: "Phone A" },
    { udid: "b", name: "Phone B" },
  ]

  const image =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAGQAAADICAAAAAA7VxsdAAAAKklEQVR4nO3BMQEAAADCoPVPbQlPoAAAAAAAAAAAAAAAAAAAAAAAAADgZ07oAAFuUb5aAAAAAElFTkSuQmCC"

  await page.route("**/ios-simulator/devices", (route) => route.fulfill({ json: { devices } }))
  await page.route("**/ios-simulator/frame?*", (route) =>
    route.fulfill({
      json: {
        image,
        pixelWidth: 100,
        pixelHeight: 200,
        logicalWidth: 100,
        logicalHeight: 200,
        capturedAt: new Date().toISOString(),
      },
    }),
  )
  await page.route("**/ios-simulator/capabilities?*", (route) => route.fulfill({ json: { capabilities: {} } }))
  await page.route("**/ios-simulator/snapshot?*", (route) =>
    route.fulfill({
      json: {
        image,
        width: 100,
        height: 200,
        elements: ["Badge", "Title", "Repeated", "Repeated", ""].map((label, i) => ({
          identifier: label,
          label,
          role: "Button",
          x: i === 0 ? 10 : 5,
          y: 10 + i * 55,
          width: i === 0 ? 34 : 48,
          height: 48,
          path: [i],
        })),
      },
    }),
  )

  return image
}
