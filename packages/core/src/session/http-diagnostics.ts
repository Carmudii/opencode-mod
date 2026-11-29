export * as SessionHttpDiagnostics from "./http-diagnostics.js"

import type { HttpHandler, HttpMiddleware } from "@opencode/ai/route"
import { Cause, Clock, Effect, Exit, Stream } from "effect"
import { HttpClientError, type HttpClientResponse } from "effect/http"

export interface Scope {
  readonly sessionID: string
  readonly agent: string
  readonly kind: string
  readonly model: {
    readonly id: string
    readonly providerID: string
  }
}

const REQUEST_IDS = ["x-request-id", "request-id", "x-correlation-id", "cf-ray", "traceparent"] as const

// Do not serialize the cause: Effect HTTP errors contain requests, headers and URLs.
const errorCode = (cause: Cause.Cause<unknown>) => {
  for (const reason of cause.reasons.slice(0, 8)) {
    let value: unknown = Cause.isFailReason(reason)
      ? reason.error
      : Cause.isDieReason(reason)
        ? reason.defect
        : undefined
    for (let depth = 0; depth < 8 && typeof value === "object" && value !== null; depth++) {
      if (Cause.isTimeoutError(value)) return "Timeout"
      if ("code" in value && typeof value.code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(value.code))
        return value.code
      value = HttpClientError.isHttpClientError(value)
        ? "cause" in value.reason
          ? value.reason.cause
          : undefined
        : "cause" in value
          ? value.cause
          : undefined
    }
  }
}

/** Observe the handler inside existing hooks, without changing the request or starting a body read. */
export const wrap =
  (scope: Scope, middleware?: HttpMiddleware): HttpMiddleware =>
  (request, handler) => {
    const trace: HttpHandler = (sent) =>
      Effect.gen(function* () {
        const clock = yield* Clock.Clock
        const started = clock.monotonicTimeNanosUnsafe()
        const elapsed = () => Math.max(0, Number(clock.monotonicTimeNanosUnsafe() - started) / 1_000_000)
        const url = URL.parse(sent.url)
        const fields = {
          diagnosticID: crypto.randomUUID(),
          sessionID: scope.sessionID,
          agent: scope.agent,
          kind: scope.kind,
          providerID: scope.model.providerID,
          modelID: scope.model.id,
          origin: url?.protocol === "https:" || url?.protocol === "http:" ? url.origin : undefined,
          method: sent.method,
        }
        let status: number | undefined
        let headerMs: number | undefined
        let firstByteMs: number | undefined
        let lastByteMs: number | undefined
        let bytes = 0
        let chunks = 0
        let actualEOF = false
        let ended = false

        const finish = (
          exit: Exit.Exit<unknown, unknown>,
          phase: "request" | "read",
          bodyMode?: "stream" | "buffered",
        ) =>
          Effect.gen(function* () {
            if (ended) return
            ended = true
            const failed = Exit.isFailure(exit)
            const outcome = failed
              ? Cause.hasInterruptsOnly(exit.cause)
                ? "cancelled"
                : "error"
              : actualEOF
                ? "complete"
                : "released"
            const elapsedMs = elapsed()
            const detail = {
              ...fields,
              event: "end",
              phase,
              outcome,
              bodyMode,
              bytes,
              chunks,
              elapsedMs,
              headerMs,
              firstByteMs,
              idleMs: Math.max(0, elapsedMs - (lastByteMs ?? headerMs ?? 0)),
              status,
              code: failed ? errorCode(exit.cause) : undefined,
            }
            yield* outcome === "error" || (status !== undefined && status >= 400)
              ? Effect.logWarning("llm.http", detail)
              : Effect.logInfo("llm.http", detail)
          })

        yield* Effect.logInfo("llm.http", { ...fields, event: "start" })
        const response = yield* Effect.suspend(() => handler(sent)).pipe(
          Effect.onExit((exit) => (Exit.isFailure(exit) ? finish(exit, "request") : Effect.void)),
        )
        status = response.status
        headerMs = elapsed()
        const headers = response.headers
        const requestIDs = Object.fromEntries(
          REQUEST_IDS.flatMap((name) => {
            const value = headers[name]
            return value !== undefined && /^[A-Za-z0-9._:-]{1,128}$/.test(value) ? [[name, value]] : []
          }),
        )
        const detail = { ...fields, event: "headers", status, headerMs, requestIDs }
        yield* status >= 400 ? Effect.logWarning("llm.http", detail) : Effect.logInfo("llm.http", detail)

        // Buffered accessors bypass stream. Observe their existing effects without inspecting
        // their values; byte counts and first-byte timing describe consumed stream chunks only.
        const buffered = <A>(read: Effect.Effect<A, HttpClientError.HttpClientError>) =>
          read.pipe(
            Effect.onExit((exit) => {
              if (Exit.isSuccess(exit)) actualEOF = true
              return finish(exit, "read", "buffered")
            }),
          )

        const observed: HttpClientResponse.HttpClientResponse = Object.create(response, {
          stream: {
            get: () =>
              response.stream.pipe(
                Stream.tap((chunk) =>
                  Effect.gen(function* () {
                    if (ended) return
                    chunks++
                    bytes += chunk.byteLength
                    if (chunk.byteLength === 0) return
                    lastByteMs = elapsed()
                    if (firstByteMs !== undefined) return
                    firstByteMs = lastByteMs
                    yield* Effect.logInfo("llm.http", {
                      ...fields,
                      event: "first_byte",
                      status,
                      headerMs,
                      firstByteMs,
                    })
                  }),
                ),
                Stream.onEnd(
                  Effect.sync(() => {
                    actualEOF = true
                  }),
                ),
                Stream.onExit((exit) => finish(exit, "read", "stream")),
              ),
          },
          text: { get: () => buffered(response.text) },
          arrayBuffer: { get: () => buffered(response.arrayBuffer) },
          json: { get: () => buffered(response.json) },
          urlParamsBody: { get: () => buffered(response.urlParamsBody) },
          formData: { get: () => buffered(response.formData) },
        })
        return observed
      })
    return middleware ? middleware(request, trace) : trace(request)
  }
