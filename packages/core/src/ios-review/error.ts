import { Data } from "effect"

export class ReviewError extends Data.TaggedError("ReviewError")<{ message: string; conflict?: boolean }> {}
