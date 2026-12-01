import { call, cancelled, type SagaGenerator } from "typed-redux-saga";

export function* callWithAbort<T>(operation: (signal: AbortSignal) => Promise<T>): SagaGenerator<T> {
  const controller = new AbortController();

  try {
    return yield* call(operation, controller.signal);
  } finally {
    if (yield* cancelled()) {
      controller.abort();
    }
  }
}