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

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function controlledFetch() {
  const transports: Array<ReturnType<typeof deferred<Response>> & { signal: AbortSignal }> = [];
  const fetchMock = vi.fn<typeof fetch>((_input, init) => {
    const transport = { ...deferred<Response>(), signal: init!.signal! };
    transports.push(transport);
    return transport.promise;
  });
  vi.stubGlobal("fetch", fetchMock);
  return { fetchMock, transports };
}

function startFetch(...args: Parameters<typeof fetch>) {
  return runSaga({ onError: () => {} }, function* () { return yield* fetchSaga(...args); });
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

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
    const { transports } = controlledFetch();
    const result = runToCompletion(function* () {
      return passInit ? yield* fetchSaga(request, init) : yield* fetchSaga(request);
    });
    const outcome = result.catch((error: unknown) => error);
    const signal = transports[0].signal;
    const reason = new Error("caller aborted");

    caller.abort(reason);
    expect(signal.aborted).toBe(inherits);
    if (inherits) expect(signal.reason).toBe(reason);
    transports[0].resolve(response);
    expect(await outcome).toBe(inherits ? reason : response);
  });

  it("uses an init signal over the Request signal and preserves abort reasons", async () => {
    const requestController = new AbortController();
    const initController = new AbortController();
    const request = new Request("https://example.test/api/items", { signal: requestController.signal });
    const { transports } = controlledFetch();
    const task = startFetch(request, { signal: initController.signal });
    const outcome = task.toPromise().catch((error: unknown) => error);
    const signal = transports[0].signal;
    const reason = new Error("init signal aborted");

    requestController.abort(new Error("ignored"));
    expect(signal.aborted).toBe(false);
    initController.abort(reason);
    expect(signal.aborted).toBe(true);
    expect(signal.reason).toBe(reason);
    expect(await outcome).toBe(reason);
    transports[0].resolve(new Response(null));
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
      const { fetchMock, transports } = controlledFetch();
      const init = mode === "omitted" ? undefined : {
        signal: mode === "null" ? null : mode === "override" ? override.signal : undefined,
      };

      const task = startFetch(request, init);
      const outcome = task.toPromise().catch((error: unknown) => error);
      if (preAborted && inherits) {
        expect(await outcome).toBe(reason);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(request.signal).toBe(originalSignal);
        expect(request.bodyUsed).toBe(false);
        return;
      }
      const signal = transports[0].signal;
      expect(signal.aborted).toBe(false);
      caller.abort(reason);
      expect(signal.aborted).toBe(inherits);
      if (inherits) expect(signal.reason).toBe(reason);
      if (mode === "override") {
        const overrideReason = new Error("override aborted");
        override.abort(overrideReason);
        expect(signal.aborted).toBe(true);
        expect(signal.reason).toBe(overrideReason);
      }
      const response = new Response(null);
      transports[0].resolve(response);
      expect(await outcome).toBe(inherits ? reason : mode === "override" ? override.signal.reason : response);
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
    expect(fetchMock).not.toHaveBeenCalled();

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

  it("does not resume the caller after cancellation (skill example)", async () => {
    let signal!: AbortSignal;
    vi.stubGlobal("fetch", vi.fn<typeof fetch>((_input, init) => new Promise<Response>((resolve) => {
      signal = init!.signal!;
      signal.addEventListener("abort", () => resolve(new Response(null)), { once: true });
    })));
    const onError = vi.fn();
    let continued = false;
    const task = runSaga({ dispatch: () => {}, getState: () => ({}), onError }, function* () {
      const response = yield* fetchSaga("/api/items/42");
      if (!response.ok) {
        throw new Error(`Request failed with status ${response.status}`);
      }
      continued = true;
    });

    await vi.waitFor(() => expect(signal).toBeDefined());
    task.cancel();
    await task.toPromise();

    expect(continued).toBe(false);
    expect(onError).not.toHaveBeenCalled();
  });

  it.each(["GET", "POST"])("limits shared signals to delivery and retains independent %s body lifetime", async (method) => {
    const caller = new AbortController();
    const response = new Response("body");
    const fetchMock = stubFetch(response);
    let signal!: AbortSignal;
    let returned!: Response;
    const task = runSaga({ dispatch: () => {}, getState: () => ({}) }, function* () {
      returned = yield* fetchSaga("/api/items", { method, signal: caller.signal });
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
    expect(signal.aborted).toBe(method === "POST");
    if (method === "POST") expect(signal.reason).toBe(reason);
  });

  it.each(["GET", "HEAD"])("fans out pending %s Responses with independent bodies, without caching", async (method) => {
    const { fetchMock, transports } = controlledFetch();
    const tasks = Array.from({ length: 3 }, () => startFetch("/fan-out", { method }));
    expect(fetchMock).toHaveBeenCalledOnce();
    const response = new Response(method === "HEAD" ? null : "shared body", {
      status: 503, statusText: "Unavailable", headers: { "x-result": "shared" },
    });
    transports[0].resolve(response);
    const results = await Promise.all(tasks.map((task) => task.toPromise()));
    expect(new Set(results).size).toBe(3);
    for (const result of results) {
      expect(result).toBeInstanceOf(Response);
      expect(result.status).toBe(503);
      expect(result.statusText).toBe("Unavailable");
      expect(result.headers.get("x-result")).toBe("shared");
    }
    expect(await Promise.all(results.map((result) => result.text())))
      .toEqual(Array(3).fill(method === "HEAD" ? "" : "shared body"));
    const fresh = startFetch("/fan-out", { method });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    transports[1].resolve(new Response(null));
    await fresh.toPromise();
  });

  it("normalizes string/URL forms, methods, default options and header representations", async () => {
    const { fetchMock, transports } = controlledFetch();
    const headers = { Authorization: "Bearer one", "X-Mode": "test" };
    const init: RequestInit = { method: "get", credentials: "same-origin", headers };
    const original = { ...init };
    const tasks = [
      startFetch("https://EXAMPLE.test:443/a/../match", init),
      startFetch(new URL("https://example.test/match"), {
        headers: [["x-mode", "test"], ["authorization", "Bearer one"]],
      }),
      startFetch("https://example.test/match", { method: "GET", headers: new Headers(headers) }),
    ];
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0][0]).toBe("https://EXAMPLE.test:443/a/../match");
    expect(init).toEqual(original);
    expect(init.headers).toBe(headers);
    transports[0].resolve(new Response("ok"));
    expect(await Promise.all(tasks.map(async (task) => (await task.toPromise()).text())))
      .toEqual(["ok", "ok", "ok"]);
  });

  it("resolves relative URLs against the current base without changing the fetch input", async () => {
    vi.stubGlobal("document", { baseURI: "https://example.test/base/" });
    const { fetchMock, transports } = controlledFetch();
    const first = startFetch("../relative");
    const second = startFetch(new URL("https://example.test/relative"));
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0][0]).toBe("../relative");
    transports[0].resolve(new Response(null));
    await Promise.all([first.toPromise(), second.toPromise()]);
  });

  it("uses native base-relative resolution for same-scheme URLs and isolates changing bases", async () => {
    vi.stubGlobal("document", { baseURI: "http://example.test/base/" });
    const { fetchMock, transports } = controlledFetch();
    const tasks = [startFetch("http:relative"), startFetch("http://example.test/base/relative"), startFetch("http://relative")];
    vi.stubGlobal("document", { baseURI: "http://elsewhere.test/base/" });
    tasks.push(startFetch("http:relative"));
    expect(fetchMock).toHaveBeenCalledTimes(3);
    transports.forEach((transport) => transport.resolve(new Response(null)));
    await Promise.all(tasks.map((task) => task.toPromise()));
  });

  it("matches effective Request overrides while isolating distinct Request provenance", async () => {
    const request = new Request("https://example.test/request-match", {
      method: "HEAD", headers: { authorization: "original" }, credentials: "omit",
    });
    vi.stubGlobal("Request", class extends Request {});
    const { fetchMock, transports } = controlledFetch();
    const tasks = [
      startFetch(request, { method: "get", headers: { authorization: "override" }, credentials: "include" }),
      startFetch(request, { method: "GET", headers: new Headers({ authorization: "override" }), credentials: "include" }),
      startFetch(request),
      startFetch(new Request(request)),
    ];
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(request.headers.get("authorization")).toBe("original");
    expect(request.method).toBe("HEAD");
    expect(request.bodyUsed).toBe(false);
    transports.forEach((transport) => transport.resolve(new Response(null)));
    await Promise.all(tasks.map((task) => task.toPromise()));
  });

  it.each([
    ["method", { method: "HEAD" }],
    ["headers", { headers: { "x-mode": "other" } }],
    ["authorization", { headers: { authorization: "Bearer other" } }],
    ["credentials", { credentials: "include" }],
    ["cache", { cache: "no-store" }],
    ["integrity", { integrity: "sha256-AAAA" }],
    ["keepalive", { keepalive: true }],
    ["mode", { mode: "same-origin" }],
    ["redirect", { redirect: "manual" }],
    ["referrer", { referrer: "https://example.test/referrer" }],
    ["referrerPolicy", { referrerPolicy: "no-referrer" }],
    ["priority", { priority: "high" }],
    ["window", { window: null }],
  ] as const)("isolates different effective %s options", async (_name, init) => {
    const { fetchMock, transports } = controlledFetch();
    const first = startFetch("https://example.test/options");
    const second = startFetch("https://example.test/options", init);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    transports.forEach((transport) => transport.resolve(new Response(null)));
    await Promise.all([first.toPromise(), second.toPromise()]);
  });

  it("isolates URLs, inherited Request headers/credentials, and explicitly replaced headers", async () => {
    const { fetchMock, transports } = controlledFetch();
    const input = new Request("https://example.test/inheritance", {
      headers: { authorization: "private" }, credentials: "include",
    });
    const tasks = [
      startFetch(input),
      startFetch(input, { headers: {} }),
      startFetch(input, { credentials: "omit" }),
      startFetch("https://example.test/other"),
      startFetch("https://example.test/other?query=1"),
    ];
    expect(fetchMock).toHaveBeenCalledTimes(tasks.length);
    transports.forEach((transport) => transport.resolve(new Response(null)));
    await Promise.all(tasks.map((task) => task.toPromise()));
  });

  it("isolates changed authorization values on mutable Headers and Request inputs", async () => {
    const { fetchMock, transports } = controlledFetch();
    const headers = new Headers({ authorization: "Bearer first" });
    const first = startFetch("https://example.test/mutable", { headers });
    headers.set("authorization", "Bearer second");
    const second = startFetch("https://example.test/mutable", { headers });
    const joinsSecond = startFetch("https://example.test/mutable", { headers });
    const request = new Request("https://example.test/mutable", { headers });
    const third = startFetch(request);
    request.headers.set("authorization", "Bearer third");
    const fourth = startFetch(request);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(new Headers(fetchMock.mock.calls[0][1]!.headers).get("authorization")).toBe("Bearer first");
    transports.forEach((transport) => transport.resolve(new Response(null)));
    await Promise.all([first, second, joinsSecond, third, fourth].map((task) => task.toPromise()));
  });

  it("isolates inherited and explicitly overridden Request priority", async () => {
    const request = new Request("https://example.test/priority", { priority: "high" });
    const { fetchMock, transports } = controlledFetch();
    const tasks = [startFetch(request), startFetch(request, { priority: "auto" }), startFetch(request, { priority: "low" })];
    expect(fetchMock).toHaveBeenCalledTimes(3);
    transports.forEach((transport) => transport.resolve(new Response(null)));
    await Promise.all(tasks.map((task) => task.toPromise()));
  });

  it.each(["POST", "PUT", "PATCH", "DELETE", "OPTIONS"])("never shares %s or consumes its Request body for matching", async (method) => {
    const { fetchMock, transports } = controlledFetch();
    const request = new Request("https://example.test/mutation", { method, body: "untouched" });
    const tasks = [startFetch(request), startFetch(request)];
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(request.bodyUsed).toBe(false);
    expect(request.body!.locked).toBe(false);
    transports.forEach((transport) => transport.resolve(new Response(null)));
    await Promise.all(tasks.map((task) => task.toPromise()));
    expect(await request.text()).toBe("untouched");
  });

  it.each([
    ["extension", () => ({ dispatcher: {} })],
    ["object-valued extension", () => ({ attributionReporting: { eventSourceEligible: true } })],
    ["accessor", () => ({ get credentials() { return "include" as const; } })],
    ["inherited options", () => Object.create({ credentials: "include" }) as RequestInit],
    ["dynamic proxy options", () => new Proxy({}, { get: (_target, key) => key === "credentials" ? "include" : undefined })],
    ["coercible option", () => ({ method: { toString: (): string => "GET" } })],
    ["custom header iterator", () => ({ headers: { *[Symbol.iterator]() { yield ["x-mode", "test"]; } } })],
  ] as const)("bypasses unsafe key options: %s", async (_name, makeInit) => {
    const { fetchMock, transports } = controlledFetch();
    const init = makeInit() as RequestInit;
    const first = startFetch("/unsafe-options", init);
    const second = startFetch("/unsafe-options", init);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    transports.forEach((transport) => transport.resolve(new Response(null)));
    await Promise.all([first.toPromise(), second.toPromise()]);
  });

  it("preserves native validation and reads accessor options only in native fetch", async () => {
    const nativeFetch = fetch;
    const getter = vi.fn(() => "include" as const);
    const init = { get credentials() { return getter(); } };
    const fetchMock = vi.fn<typeof fetch>((input, options) => nativeFetch(input, options));
    vi.stubGlobal("fetch", fetchMock);
    const response = await startFetch("data:text/plain,native", init).toPromise();
    expect(await response.text()).toBe("native");
    expect(getter).toHaveBeenCalledOnce();
    await expect(startFetch("data:text/plain,invalid", { method: "GET", body: "invalid" }).toPromise())
      .rejects.toBeInstanceOf(TypeError);
    await expect(startFetch("/invalid-relative-in-node").toPromise()).rejects.toBeInstanceOf(TypeError);
  });

  it("leaves custom header iterators, header accessors and URL coercion to native fetch", async () => {
    const nativeFetch = fetch;
    const iterator = vi.fn(function* () { yield ["x-mode", "custom"]; });
    const headers = new Headers();
    Object.defineProperty(headers, Symbol.iterator, { value: iterator });
    const getHeader = vi.fn(() => "value");
    const pair: [string, string] = ["x-mode", "ignored"];
    Object.defineProperty(pair, "1", { get: getHeader });
    const url = new URL("https://example.test/unused");
    const toString = vi.fn(() => "data:text/plain,coerced");
    url.toString = toString;
    vi.stubGlobal("fetch", vi.fn<typeof fetch>((input, init) => nativeFetch(input, init)));
    const first = await startFetch("data:text/plain,headers", { headers }).toPromise();
    const second = await startFetch("data:text/plain,pair", { headers: [pair] }).toPromise();
    const third = await startFetch(url).toPromise();
    expect(await first.text()).toBe("headers");
    expect(await second.text()).toBe("pair");
    expect(await third.text()).toBe("coerced");
    expect(iterator).toHaveBeenCalledOnce();
    expect(getHeader).toHaveBeenCalledOnce();
    expect(toString).toHaveBeenCalledOnce();
  });

  it.each([0, 1])("cancels saga consumer %i without cancelling the remaining consumer", async (cancelIndex) => {
    const { fetchMock, transports } = controlledFetch();
    const caller = new AbortController();
    const tasks = [startFetch("/saga-consumers", { signal: caller.signal }), startFetch("/saga-consumers")];
    tasks[cancelIndex].cancel();
    await tasks[cancelIndex].toPromise();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(transports[0].signal.aborted).toBe(false);
    expect(caller.signal.aborted).toBe(false);
    transports[0].resolve(new Response("remaining"));
    expect(await (await tasks[1 - cancelIndex].toPromise()).text()).toBe("remaining");
  });

  it.each([0, 1])("detaches live caller signal %i with its original reason while the other waits", async (abortIndex) => {
    const { fetchMock, transports } = controlledFetch();
    const callers = [new AbortController(), new AbortController()];
    const tasks = callers.map((caller) => startFetch("/caller-consumers", { signal: caller.signal }));
    const reason = { cancelled: abortIndex };
    const rejection = expect(tasks[abortIndex].toPromise()).rejects.toBe(reason);
    callers[abortIndex].abort(reason);
    await rejection;
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(transports[0].signal.aborted).toBe(false);
    transports[0].resolve(new Response("remaining"));
    expect(await (await tasks[1 - abortIndex].toPromise()).text()).toBe("remaining");
    expect(transports[0].signal.aborted).toBe(false);
  });

  it("does not start or join for pre-aborted caller signals", async () => {
    const caller = new AbortController();
    const reason = new Error("pre-aborted");
    caller.abort(reason);
    const { fetchMock, transports } = controlledFetch();
    await expect(startFetch("/pre-abort", { signal: caller.signal }).toPromise()).rejects.toBe(reason);
    expect(fetchMock).not.toHaveBeenCalled();
    const active = startFetch("/pre-abort");
    await expect(startFetch("/pre-abort", { signal: caller.signal }).toPromise()).rejects.toBe(reason);
    expect(fetchMock).toHaveBeenCalledOnce();
    active.cancel();
    await active.toPromise();
    expect(transports[0].signal.aborted).toBe(true);
    transports[0].reject(new Error("ignored abandoned failure"));
  });

  it("shares Request consumers with distinct effective signals and cleans cancellation listeners", async () => {
    const requestCaller = new AbortController();
    const override = new AbortController();
    const request = new Request("https://example.test/shared-request", { signal: requestCaller.signal });
    const removeRequest = vi.spyOn(request.signal, "removeEventListener");
    const removeOverride = vi.spyOn(override.signal, "removeEventListener");
    const { fetchMock, transports } = controlledFetch();
    const inherited = startFetch(request, { signal: undefined });
    const overridden = startFetch(request, { signal: override.signal });
    const independent = startFetch(request, { signal: null });
    expect(fetchMock).toHaveBeenCalledOnce();
    const reason = new Error("request caller");
    const rejection = expect(inherited.toPromise()).rejects.toBe(reason);
    requestCaller.abort(reason);
    await rejection;
    expect(removeRequest).toHaveBeenCalledOnce();
    expect(transports[0].signal.aborted).toBe(false);
    overridden.cancel();
    await overridden.toPromise();
    expect(removeOverride).toHaveBeenCalledOnce();
    expect(override.signal.aborted).toBe(false);
    expect(transports[0].signal.aborted).toBe(false);
    transports[0].resolve(new Response("null-signal consumer"));
    expect(await (await independent.toPromise()).text()).toBe("null-signal consumer");
  });

  it("aborts only after all sagas cancel and allows an immediate replacement", async () => {
    const { fetchMock, transports } = controlledFetch();
    const first = startFetch("/all-sagas");
    const second = startFetch("/all-sagas");
    first.cancel();
    expect(transports[0].signal.aborted).toBe(false);
    second.cancel();
    expect(transports[0].signal.aborted).toBe(true);
    const fresh = startFetch("/all-sagas");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    transports[0].reject(new Error("abandoned saga transport"));
    transports[1].resolve(new Response(null));
    await Promise.all([first.toPromise(), second.toPromise(), fresh.toPromise()]);
  });

  it.each(["resolve", "reject"] as const)("preserves an abort-time Request replacement after abandoned %s", async (settlement) => {
    const { fetchMock, transports } = controlledFetch();
    const input = new Request("https://example.test/abort-time-replacement");
    const first = startFetch(input, { signal: null });
    const second = startFetch(input, { signal: null });
    const signal = transports[0].signal;
    let replacement!: ReturnType<typeof startFetch>;
    signal.addEventListener("abort", () => { replacement = startFetch(input, { signal: null }); }, { once: true });
    first.cancel();
    expect(signal.aborted).toBe(false);
    second.cancel();
    expect(signal.aborted).toBe(true);
    const reason = signal.reason;
    expect(reason.name).toBe("AbortError");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    if (settlement === "resolve") transports[0].resolve(new Response("abandoned"));
    else transports[0].reject(new Error("abandoned failure"));
    await Promise.all([first.toPromise(), second.toPromise()]);
    const joined = startFetch(input, { signal: null });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(transports[1].signal.aborted).toBe(false);
    expect(signal.reason).toBe(reason);
    transports[1].resolve(new Response("replacement"));
    expect(await Promise.all([replacement, joined].map(async (task) => (await task.toPromise()).text())))
      .toEqual(["replacement", "replacement"]);
  });

  it.each(["resolve", "reject"] as const)("evicts final cancellation before a stale %s and preserves its replacement", async (settlement) => {
    const { fetchMock, transports } = controlledFetch();
    const caller = new AbortController();
    const first = startFetch("/stale", { signal: caller.signal });
    const second = startFetch("/stale");
    const reason = new Error("last consumer");
    const rejection = expect(first.toPromise()).rejects.toBe(reason);
    second.cancel();
    await second.toPromise();
    expect(transports[0].signal.aborted).toBe(false);
    caller.abort(reason);
    await rejection;
    expect(transports[0].signal.aborted).toBe(true);
    expect(transports[0].signal.reason).toBe(reason);

    const replacement = startFetch("/stale");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    if (settlement === "resolve") transports[0].resolve(new Response("stale"));
    else transports[0].reject(new Error("stale failure"));
    await Promise.resolve();
    const joinsReplacement = startFetch("/stale");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(transports[1].signal.aborted).toBe(false);
    transports[1].resolve(new Response("fresh"));
    expect(await Promise.all([replacement, joinsReplacement].map(async (task) => (await task.toPromise()).text())))
      .toEqual(["fresh", "fresh"]);
  });

  it.each([new Error("original transport failure"), undefined, { failure: "original" }])("fans out the original failure %s, evicts it, and cleans caller listeners", async (error) => {
    const { fetchMock, transports } = controlledFetch();
    const callers = [new AbortController(), new AbortController()];
    const additions = callers.map((caller) => vi.spyOn(caller.signal, "addEventListener"));
    const removals = callers.map((caller) => vi.spyOn(caller.signal, "removeEventListener"));
    const tasks = callers.map((caller) => startFetch("/failure", { signal: caller.signal }));
    const outcomes = tasks.map((task) => expect(task.toPromise()).rejects.toBe(error));
    transports[0].reject(error);
    await Promise.all(outcomes);
    additions.forEach((addition) => expect(addition).toHaveBeenCalledOnce());
    removals.forEach((removal, index) => {
      expect(removal).toHaveBeenCalledOnce();
      expect(removal.mock.calls[0]).toEqual(additions[index].mock.calls[0].slice(0, 2));
    });
    callers.forEach((caller) => caller.abort());
    expect(transports[0].signal.aborted).toBe(false);
    const fresh = startFetch("/failure");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    transports[1].resolve(new Response(null));
    await fresh.toPromise();
  });

  it("handles synchronous throws without leaking entries or listeners", async () => {
    const caller = new AbortController();
    const add = vi.spyOn(caller.signal, "addEventListener");
    const remove = vi.spyOn(caller.signal, "removeEventListener");
    const error = new Error("synchronous fetch failure");
    const fetchMock = vi.fn<typeof fetch>(() => { throw error; });
    vi.stubGlobal("fetch", fetchMock);
    for (let index = 0; index < 2; index++) {
      await expect(startFetch("/sync-throw", { signal: caller.signal }).toPromise()).rejects.toBe(error);
    }
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(add).toHaveBeenCalledTimes(2);
    expect(remove).toHaveBeenCalledTimes(2);
    caller.abort();
    expect(fetchMock.mock.calls[0][1]!.signal!.aborted).toBe(false);
  });

  it("fans out synchronous throws to consumers joining during fetch invocation", async () => {
    const error = new Error("synchronous shared throw");
    let joined!: ReturnType<typeof startFetch>;
    let joinedOutcome!: Promise<unknown>;
    const fetchMock = vi.fn<typeof fetch>(() => {
      joined = startFetch("/reentrant-sync-throw");
      joinedOutcome = joined.toPromise().catch((reason: unknown) => reason);
      throw error;
    });
    vi.stubGlobal("fetch", fetchMock);
    await expect(startFetch("/reentrant-sync-throw").toPromise()).rejects.toBe(error);
    expect(await joinedOutcome).toBe(error);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each(["GET", "POST", "unsafe GET"])("keeps native %s body reads correct after delivery and caller abort", async (method) => {
    const caller = new AbortController();
    const encoder = new TextEncoder();
    let source!: ReadableStreamDefaultController<Uint8Array>;
    let signal!: AbortSignal;
    const fetchMock = vi.fn<typeof fetch>((_input, init) => {
      const transportSignal = init!.signal!;
      signal = transportSignal;
      let bodySource!: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>({ start(controller) { bodySource = source = controller; } });
      transportSignal.addEventListener("abort", () => bodySource.error(transportSignal.reason), { once: true });
      return Promise.resolve(new Response(body));
    });
    vi.stubGlobal("fetch", fetchMock);
    const remove = vi.spyOn(caller.signal, "removeEventListener");
    const init: RequestInit = method === "unsafe GET"
      ? { method: "GET", get credentials() { return "same-origin" as const; } } : { method };
    const callerInit = Object.create(init) as RequestInit;
    Object.defineProperty(callerInit, "signal", { value: caller.signal, enumerable: true, configurable: true });
    const tasks = method === "unsafe GET"
      ? [startFetch("/streaming", callerInit), startFetch("/streaming", init)]
      : [startFetch("/streaming", { ...init, signal: caller.signal }), startFetch("/streaming", init)];
    const responses = await Promise.all(tasks.map((task) => task.toPromise()));
    if (method !== "GET") expect(fetchMock).toHaveBeenCalledTimes(2);
    else {
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(remove).toHaveBeenCalledOnce();
    }
    const reads = responses.map((response) => response.text());
    const reason = new Error("after delivery");
    const outcome = method !== "GET" ? expect(reads[0]).rejects.toBe(reason) : Promise.resolve();
    caller.abort(reason);
    if (method !== "GET") {
      source.enqueue(encoder.encode("other"));
      source.close();
      await outcome;
      expect(await reads[1]).toBe("other");
    } else {
      expect(signal.aborted).toBe(false);
      source.enqueue(encoder.encode("shared"));
      source.close();
      expect(await Promise.all(reads)).toEqual(["shared", "shared"]);
    }
  });
});