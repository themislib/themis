import { call, type SagaGenerator } from "typed-redux-saga";
import { CANCEL } from "redux-saga";

export function* callWithAbort<T>(operation: (signal: AbortSignal) => Promise<T>): SagaGenerator<T> {
  const controller = new AbortController();
  const promise = operation(controller.signal);
  // Abort through the promise's redux-saga [CANCEL] hook rather than a
  // `finally { if (yield* cancelled()) }` block: yielding inside a `finally`
  // breaks the generator's `return` completion, so a cancelled caller would
  // otherwise resume after `yield* callWithAbort(...)` with TASK_CANCEL.
  (promise as unknown as Record<string, unknown>)[CANCEL] = () => controller.abort();
  return yield* call(() => promise);
}
