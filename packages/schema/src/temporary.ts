export * as Temporary from "./temporary.js"

import { Schema } from "effect"

export const ID = Schema.String.check(Schema.isUUID()).annotate({ identifier: "Temporary.ID" })
export type ID = typeof ID.Type

export const Capabilities = Schema.Struct({
  history: Schema.Literal("memory"),
  artifacts: Schema.Literal("temporary-disk"),
  providerPrivacy: Schema.Literal(false),
}).annotate({ identifier: "Temporary.Capabilities" })
export interface Capabilities extends Schema.Schema.Type<typeof Capabilities> {}

export const Lease = Schema.Struct({
  id: ID,
  basePath: Schema.String,
  expiresAt: Schema.Number,
  heartbeatIntervalMs: Schema.Number,
  idleTimeoutMs: Schema.Number,
  capabilities: Capabilities,
}).annotate({ identifier: "Temporary.Lease" })
export interface Lease extends Schema.Schema.Type<typeof Lease> {}
