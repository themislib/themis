import { describe, expect, it, vi } from "vitest";
import { runSaga } from "redux-saga";
import { put } from "typed-redux-saga";
import { callWithAbort } from "../../saga";

function runToCompletion<T>(saga: () => Generator<any, T, any>) {
  return runSaga({ dispatch: () => {}, getState: () => ({}) }, saga).toPromise();
}

describe("callWithAbort", () => {
  it("returns the operation's value without aborting its signal", async () => {
    const value = { items: ["one"] };
    let signal!: AbortSignal;

    const result = await runToCompletion(function* () {
      return yield* callWithAbort((receivedSignal) => {
        signal = receivedSignal;
        return Promise.resolve(value);
      });
    });

    expect(result).toBe(value);
    expect(signal.aborted).toBe(false);
  });

  it("preserves the operation's rejection without aborting its signal", async () => {
    const error = new Error("request failed");
    let signal!: AbortSignal;

    await expect(runToCompletion(function* () {
      return yield* callWithAbort((receivedSignal) => {
        signal = receivedSignal;
        return Promise.reject(error);
      });
    })).rejects.toBe(error);

    expect(signal.aborted).toBe(false);
  });

  it("aborts the signal when the saga is cancelled", async () => {
    let signal: AbortSignal | undefined;
    const onAbort = vi.fn();
    const task = runSaga({ dispatch: () => {}, getState: () => ({}) }, function* () {
      yield* callWithAbort((receivedSignal) => {
        signal = receivedSignal;
        return new Promise<void>((resolve) => {
          receivedSignal.addEventListener("abort", () => {
            onAbort();
            resolve();
          }, { once: true });
        });
      });
    });

    await vi.waitFor(() => expect(signal).toBeDefined());
    task.cancel();
    await task.toPromise();

    expect(signal?.aborted).toBe(true);
    expect(onAbort).toHaveBeenCalledOnce();
  });

  it("does not resume the caller after cancellation", async () => {
    const dispatched: unknown[] = [];
    let signal: AbortSignal | undefined;
    const task = runSaga(
      { dispatch: (action: unknown) => dispatched.push(action), getState: () => ({}) },
      function* () {
        const answer = yield* callWithAbort((receivedSignal) => {
          signal = receivedSignal;
          return new Promise<string>((resolve) => {
            receivedSignal.addEventListener("abort", () => resolve("aborted"), { once: true });
          });
        });
        yield* put({ type: "SUCCESS", answer });
      },
    );

    await vi.waitFor(() => expect(signal).toBeDefined());
    task.cancel();
    await task.toPromise();

    expect(dispatched).toEqual([]);
  });
});
