import { runSaga } from "redux-saga";
import { delay } from "typed-redux-saga";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchSaga } from "../../saga";

type Equal<Left, Right> = (<Value>() => Value extends Left ? 1 : 2) extends
  (<Value>() => Value extends Right ? 1 : 2) ? true : false;
type Assert<Value extends true> = Value;
type FetchSagaArgumentsMatchFetch = Assert<Equal<Parameters<typeof fetchSaga>, Parameters<typeof fetch>>>;

function runToCompletion<T>(saga: () => Generator<any, T, any>) {
  return runSaga({ dispatch: () => {}, getState: () => ({}) }, saga).toPromise();
}

function stubFetch(response: Response) {
  const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(response);
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => vi.unstubAllGlobals());

describe("fetchSaga", () => {
  it.each([
    ["string", () => "/api/items"],
    ["URL", () => new URL("https://example.test/api/items")],
    ["Request", () => new Request("https://example.test/api/items")],
  ])("passes through %s input and returns the Response", async (_name, makeInput) => {
    const input = makeInput();
    const response = new Response("ok", { status: 503 });
    const fetchMock = stubFetch(response);

    const result = await runToCompletion(function* () {
      return yield* fetchSaga(input);
    });

    expect(result).toBe(response);
    expect(result.status).toBe(503);
    expect(fetchMock.mock.calls[0][0]).toBe(input);
    expect(fetchMock.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);
    expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(false);
  });

  it("preserves init options and native Request overrides without mutating inputs", async () => {
    const requestController = new AbortController();
    const input = new Request("https://example.test/api/items", { signal: requestController.signal });
    const callerController = new AbortController();
    const init: RequestInit = {
      method: "POST",
      headers: new Headers({ "x-mode": "test" }),
      credentials: "include",
      signal: callerController.signal,
    };
    const originalKeys = Reflect.ownKeys(init);
    const response = new Response(null);
    const fetchMock = stubFetch(response);

    const result = await runToCompletion(function* () {
      return yield* fetchSaga(input, init);
    });

    const [receivedInput, receivedInit] = fetchMock.mock.calls[0];
    const normalizedRequest = new Request(receivedInput, receivedInit);
    expect(result).toBe(response);
    expect(normalizedRequest.method).toBe("POST");
    expect(normalizedRequest.headers.get("x-mode")).toBe("test");
    expect(normalizedRequest.credentials).toBe("include");
    expect(receivedInit?.signal).not.toBe(callerController.signal);
    expect(receivedInput).toBe(input);
    expect(init.signal).toBe(callerController.signal);
    expect(Reflect.ownKeys(init)).toEqual(originalKeys);
    expect(requestController.signal.aborted).toBe(false);
    expect(callerController.signal.aborted).toBe(false);
  });

  it.each([
    { name: "omitted init", init: undefined, passInit: false, inherits: true },
    { name: "undefined init signal", init: { signal: undefined }, passInit: true, inherits: true },
    { name: "null init signal", init: { signal: null }, passInit: true, inherits: false },
  ])("uses Request signal precedence for $name", async ({ init, passInit, inherits }) => {
    const caller = new AbortController();
    const request = new Request("https://example.test/api/items", { signal: caller.signal });
    const response = new Response(null);
    const fetchMock = stubFetch(response);
    const result = await runToCompletion(function* () {
      return passInit ? yield* fetchSaga(request, init) : yield* fetchSaga(request);
    });
    const signal = fetchMock.mock.calls[0][1]!.signal!;
    const reason = new Error("caller aborted");

    expect(result).toBe(response);
    caller.abort(reason);
    expect(signal.aborted).toBe(inherits);
    if (inherits) expect(signal.reason).toBe(reason);
  });

  it("uses an init signal over the Request signal and preserves abort reasons", async () => {
    const requestController = new AbortController();
    const initController = new AbortController();
    const request = new Request("https://example.test/api/items", { signal: requestController.signal });
    const fetchMock = stubFetch(new Response(null));
    await runToCompletion(function* () {
      return yield* fetchSaga(request, { signal: initController.signal });
    });
    const signal = fetchMock.mock.calls[0][1]!.signal!;
    const reason = new Error("init signal aborted");

    requestController.abort(new Error("ignored"));
    expect(signal.aborted).toBe(false);
    initController.abort(reason);
    expect(signal.aborted).toBe(true);
    expect(signal.reason).toBe(reason);
  });

  it.each([
    { name: "omitted", mode: "omitted", inherits: true },
    { name: "undefined", mode: "undefined", inherits: true },
    { name: "null", mode: "null", inherits: false },
    { name: "override", mode: "override", inherits: false },
  ].flatMap((testCase) => [false, true].map((preAborted) => ({ ...testCase, preAborted }))))(
    "preserves Request signals outside the ambient constructor: $name, pre-aborted=$preAborted",
    async ({ mode, inherits, preAborted }) => {
      const caller = new AbortController();
      const override = new AbortController();
      const request = new Request("https://example.test/api/items", { signal: caller.signal });
      const originalSignal = request.signal;
      const reason = new Error("request aborted");
      if (preAborted) caller.abort(reason);
      vi.stubGlobal("Request", class extends Request {});
      expect(request).not.toBeInstanceOf(Request);
      const fetchMock = stubFetch(new Response(null));
      const init = mode === "omitted" ? undefined : {
        signal: mode === "null" ? null : mode === "override" ? override.signal : undefined,
      };

      await runToCompletion(function* () {
        return yield* fetchSaga(request, init);
      });
      const signal = fetchMock.mock.calls[0][1]!.signal!;
      expect(signal.aborted).toBe(preAborted && inherits);
      caller.abort(reason);
      expect(signal.aborted).toBe(inherits);
      if (inherits) expect(signal.reason).toBe(reason);
      if (mode === "override") {
        const overrideReason = new Error("override aborted");
        override.abort(overrideReason);
        expect(signal.aborted).toBe(true);
        expect(signal.reason).toBe(overrideReason);
      }
      expect(request.signal).toBe(originalSignal);
      expect(fetchMock.mock.calls[0][0]).toBe(request);
      expect(request.bodyUsed).toBe(false);
    }
  );

  it("cancels Requests outside the ambient constructor without aborting the caller", async () => {
    const caller = new AbortController();
    const request = new Request("https://example.test/api/items", { signal: caller.signal });
    const originalSignal = request.signal;
    vi.stubGlobal("Request", class extends Request {});
    expect(request).not.toBeInstanceOf(Request);
    let signal!: AbortSignal;
    vi.stubGlobal("fetch", vi.fn<typeof fetch>((_input, init) => new Promise<Response>((resolve) => {
      signal = init!.signal!;
      signal.addEventListener("abort", () => resolve(new Response(null)), { once: true });
    })));
    const task = runSaga({ dispatch: () => {}, getState: () => ({}) }, function* () {
      yield* fetchSaga(request);
    });

    await vi.waitFor(() => expect(signal).toBeDefined());
    task.cancel();
    await task.toPromise();
    expect(signal.aborted).toBe(true);
    expect(caller.signal.aborted).toBe(false);
    expect(request.signal).toBe(originalSignal);
    expect(request.signal.aborted).toBe(false);
  });

  it("preserves pre-abort and fetch rejection identity", async () => {
    const reason = new Error("already aborted");
    const caller = new AbortController();
    caller.abort(reason);
    const fetchMock = vi.fn<typeof fetch>((_input, init) =>
      init?.signal?.aborted ? Promise.reject(init.signal.reason) : Promise.resolve(new Response(null))
    );
    vi.stubGlobal("fetch", fetchMock);
    await expect(runToCompletion(function* () {
      return yield* fetchSaga("/api/items", { signal: caller.signal });
    })).rejects.toBe(reason);

    const error = new Error("fetch failed");
    let rejectionSignal!: AbortSignal;
    vi.stubGlobal("fetch", vi.fn<typeof fetch>((_input, init) => {
      rejectionSignal = init!.signal!;
      return Promise.reject(error);
    }));
    await expect(runToCompletion(function* () {
      return yield* fetchSaga("/api/items");
    })).rejects.toBe(error);
    expect(rejectionSignal.aborted).toBe(false);
  });

  it("aborts a pending fetch when the saga is cancelled", async () => {
    let signal!: AbortSignal;
    const fetchMock = vi.fn<typeof fetch>((_input, init) => new Promise<Response>((resolve) => {
      signal = init!.signal!;
      signal.addEventListener("abort", () => resolve(new Response(null)), { once: true });
    }));
    vi.stubGlobal("fetch", fetchMock);
    const task = runSaga({ dispatch: () => {}, getState: () => ({}) }, function* () {
      yield* fetchSaga("/api/items");
    });

    await vi.waitFor(() => expect(signal).toBeDefined());
    task.cancel();
    await task.toPromise();

    expect(signal.aborted).toBe(true);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("keeps caller body abort behavior after fetch returns, not saga cancellation", async () => {
    const caller = new AbortController();
    const response = new Response("body");
    const fetchMock = stubFetch(response);
    let signal!: AbortSignal;
    let returned!: Response;
    const task = runSaga({ dispatch: () => {}, getState: () => ({}) }, function* () {
      returned = yield* fetchSaga("/api/items", { signal: caller.signal });
      signal = fetchMock.mock.calls[0][1]!.signal!;
      yield* delay(60_000);
    });

    await vi.waitFor(() => expect(returned).toBe(response));
    task.cancel();
    await task.toPromise();
    expect(response.bodyUsed).toBe(false);
    expect(signal.aborted).toBe(false);

    const reason = new Error("body aborted by caller");
    caller.abort(reason);
    expect(signal.aborted).toBe(true);
    expect(signal.reason).toBe(reason);
  });
});