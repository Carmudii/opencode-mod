import { expect, test } from "bun:test"
import type { SessionInfo } from "@opencode/client/promise"
import { createSessionMutations } from "./data"

// SAFETY: mutation filtering reads only the ID; other SessionInfo fields are not accessed.
const session = { id: "ses_test" } as SessionInfo

test("keeps a successful removal applied to stale snapshots after its event arrives", async () => {
  const release = Promise.withResolvers<void>()
  const mutation = createSessionMutations(async () => release.promise)

  const request = mutation.remove(session.id)
  expect(mutation.apply([session])).toEqual([])
  release.resolve()
  await request
  expect(mutation.apply([session])).toEqual([])

  mutation.deleted(session.id)
  expect(mutation.apply([session])).toEqual([])
})

test("rolls back a failed removal", async () => {
  const release = Promise.withResolvers<void>()

  const mutation = createSessionMutations(async () => {
    await release.promise
    throw new Error("offline")
  })

  const request = mutation.remove(session.id)
  expect(mutation.apply([session])).toEqual([])
  release.resolve()
  await expect(request).rejects.toThrow("offline")
  expect(mutation.apply([session])).toEqual([session])
})

test("a confirmed deletion survives a late failure of its request", async () => {
  const release = Promise.withResolvers<void>()

  const mutation = createSessionMutations(async () => {
    await release.promise
    throw new Error("connection lost after deletion")
  })

  const request = mutation.remove(session.id)
  mutation.deleted(session.id)
  release.resolve()
  await expect(request).rejects.toThrow("connection lost after deletion")
  expect(mutation.apply([session])).toEqual([])
})

test("a deletion from another client filters later stale snapshots", () => {
  const mutation = createSessionMutations(async () => {})
  mutation.deleted(session.id)
  expect(mutation.apply([session])).toEqual([])
})
