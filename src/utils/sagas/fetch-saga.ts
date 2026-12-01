import { type SagaGenerator } from "typed-redux-saga";
import { callWithAbort } from "./call-with-abort";

function getRequestSignal(input: Parameters<typeof fetch>[0]): AbortSignal | undefined {
  try {
    return Reflect.get(Request.prototype, "signal", input) as AbortSignal;
  } catch {
    return undefined;
  }
}

export function* fetchSaga(...args: Parameters<typeof fetch>): SagaGenerator<Response> {
  const [input, init] = args;

  return yield* callWithAbort((sagaSignal) => {
    let signalRead = false;
    let fetchSignal = sagaSignal;
    const fetchInit = new Proxy(init ?? {}, {
      get(target, property) {
        if (property === "signal") {
          if (!signalRead) {
            signalRead = true;
            const callerSignal = Reflect.get(target, property, target) as AbortSignal | null | undefined;
            const effectiveCallerSignal = callerSignal === undefined
              ? getRequestSignal(input)
              : callerSignal ?? undefined;
            fetchSignal = effectiveCallerSignal === undefined
              ? sagaSignal
              : AbortSignal.any([effectiveCallerSignal, sagaSignal]);
          }
          return fetchSignal;
        }
        return Reflect.get(target, property, target);
      },
    });

    return fetch(input, fetchInit);
  });
}
