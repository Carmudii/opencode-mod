import { expect, test } from "bun:test"
import { HttpApi, OpenApi } from "effect/http-api"
import { GitWorkspaceGroup } from "../src/groups/git-workspace.js"

test("Git workspace OpenAPI preserves the group, location query encoding and typed errors", () => {
  expect(GitWorkspaceGroup.identifier).toBe("server.git")
  const document = OpenApi.fromApi(HttpApi.make("test").add(GitWorkspaceGroup))
  const operations = Object.values(document.paths).flatMap((item) =>
    [item.get, item.post, item.delete].filter((operation) => operation !== undefined),
  )
  expect(operations).toHaveLength(20)
  for (const operation of operations) {
    expect(operation.operationId).toStartWith("git.workspace.")
    expect(operation.parameters).toContainEqual(
      expect.objectContaining({
        in: "query",
        name: "location",
        style: "deepObject",
        explode: true,
      }),
    )
    expect(operation.responses["422"]).toMatchObject({
      content: { "application/json": { schema: { $ref: "#/components/schemas/GitWorkspaceOperationErrorEncoded" } } },
    })
  }
})
