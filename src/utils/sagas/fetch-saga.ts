import { type SagaGenerator } from "typed-redux-saga";
import { callWithAbort } from "./call-with-abort";

type FetchInput = Parameters<typeof fetch>[0];
type Consumer = { resolve: (response: Response) => void; reject: (error: unknown) => void };
type PendingFetch = { controller?: AbortController; consumers: Set<Consumer>; pending: boolean };

const pendingFetches = new Map<string, PendingFetch>();
const requestIds = new WeakMap<object, number>();
let nextRequestId = 0;
const initFields = new Set([
  "method", "headers", "body", "signal", "cache", "credentials", "integrity", "keepalive",
  "mode", "redirect", "referrer", "referrerPolicy", "priority", "duplex", "window",
]);
const requestFields = [
  "method", "cache", "credentials", "integrity", "keepalive", "mode", "redirect",
  "referrer", "referrerPolicy", "destination", "isHistoryNavigation",
];

function getRequestSignal(input: Parameters<typeof fetch>[0]): AbortSignal | undefined {
  try {
    return Reflect.get(Request.prototype, "signal", input) as AbortSignal;
  } catch {
    return undefined;
  }
}

function plainData(value: object): Record<string, unknown> | undefined {
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype) return;
  const result: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
    if (typeof key !== "string" || !("value" in descriptor)) return;
    result[key] = descriptor.value;
  }
  return result;
}

function dataArray(value: unknown): value is unknown[] {
  return Array.isArray(value) && Object.getPrototypeOf(value) === Array.prototype
    && Reflect.ownKeys(value).every((key) => typeof key === "string"
      && (key === "length" || /^[0-9]+$/.test(key))
      && "value" in Object.getOwnPropertyDescriptor(value, key)!);
}

function safeHeaders(value: unknown): boolean {
  if (value === undefined) return true;
  if (value === null || typeof value !== "object") return false;
  if (Object.getPrototypeOf(value) === Headers.prototype) return !Object.hasOwn(value, Symbol.iterator);
  if (Array.isArray(value)) {
    return dataArray(value)
      && value.every((pair) => dataArray(pair) && pair.length === 2
        && pair.every((item) => typeof item === "string"));
  }
  const record = plainData(value);
  return record !== undefined && Object.values(record).every((item) => typeof item === "string");
}

function shareableRequest(input: FetchInput, init: RequestInit | undefined) {
  try {
    const options = init == null ? {} : plainData(init);
    if (!options) return;
    for (const field of initFields) {
      if (init && field in init && !Object.hasOwn(options, field)) return;
      if (init && !Object.is(Reflect.get(init, field, init), options[field])) return;
    }
    for (const [field, value] of Object.entries(options)) {
      if (!initFields.has(field)) return;
      if (field === "headers" || field === "signal") continue;
      if ((value !== null && typeof value === "object") || typeof value === "function" || typeof value === "symbol") return;
    }
    if (options.body != null || !safeHeaders(options.headers)) return;
    const requestSignal = getRequestSignal(input);
    const method = options.method === undefined
      ? requestSignal ? Reflect.get(Request.prototype, "method", input) : "GET"
      : options.method;
    if (typeof method !== "string" || !["GET", "HEAD"].includes(method.toUpperCase())) return;
    if (requestSignal && Reflect.get(Request.prototype, "body", input) !== null) return;
    const callerSignal = (options.signal === undefined ? requestSignal : options.signal ?? undefined) as AbortSignal | undefined;
    if (callerSignal !== undefined) Reflect.get(AbortSignal.prototype, "aborted", callerSignal);

    let normalizedInput = input;
    let relativeUrl: string | undefined;
    if (typeof input === "string") {
      const base = typeof document !== "undefined" ? document.baseURI
        : typeof location !== "undefined" ? location.href : undefined;
      if (base) {
        normalizedInput = new URL(input, base).href;
      } else {
        try {
          normalizedInput = new URL(input).href;
        } catch {
          normalizedInput = new URL(input, "http://fetch-saga.invalid").href;
          relativeUrl = input;
        }
      }
    } else if (!requestSignal) {
      if (Object.getPrototypeOf(input) !== URL.prototype || ["toString", Symbol.toPrimitive].some((key) => Object.hasOwn(input, key))) return;
      normalizedInput = Reflect.get(URL.prototype, "href", input) as string;
    }
    const fetchInit = { ...options } as RequestInit;
    if (options.headers !== undefined) fetchInit.headers = new Headers(options.headers as HeadersInit);
    const normalized = new Request(normalizedInput, { ...fetchInit, signal: null });
    let requestId: number | undefined;
    if (requestSignal) {
      requestId = requestIds.get(input as object);
      if (requestId === undefined) {
        requestId = nextRequestId++;
        requestIds.set(input as object, requestId);
      }
    }
    const key = JSON.stringify([
      requestId, relativeUrl === undefined ? ["url", normalized.url] : ["relative", relativeUrl],
      requestFields.map((field) => Reflect.get(normalized, field)), [...normalized.headers],
      Reflect.get(normalized, "duplex") ?? options.duplex,
      Reflect.get(normalized, "priority") ?? (options.priority === undefined
        ? requestSignal ? ["inherited"] : "auto" : options.priority),
      options.window === undefined ? ["default"] : options.window,
    ]);
    return { key, fetchInit, callerSignal };
  } catch {
    return undefined;
  }
}

function evict(key: string, entry: PendingFetch) {
  if (pendingFetches.get(key) === entry) pendingFetches.delete(key);
}

function settle(key: string, entry: PendingFetch, outcome: { response: Response } | { error: unknown }) {
  entry.pending = false;
  evict(key, entry);
  const consumers = [...entry.consumers];
  if ("error" in outcome) {
    consumers.forEach((consumer) => consumer.reject(outcome.error));
  } else {
    try {
      const responses = consumers.map((_consumer, index) => index === consumers.length - 1
        ? outcome.response : outcome.response.clone());
      consumers.forEach((consumer, index) => consumer.resolve(responses[index]));
    } catch (error) {
      consumers.forEach((consumer) => consumer.reject(error));
    }
  }
}

function observeTransport(key: string, entry: PendingFetch, transport: Promise<Response>) {
  transport.then(
    (response) => settle(key, entry, { response }),
    (error: unknown) => settle(key, entry, { error }),
  );
}

function sharedFetch(input: FetchInput, shared: NonNullable<ReturnType<typeof shareableRequest>>, sagaSignal: AbortSignal) {
  const { key, fetchInit, callerSignal } = shared;
  if (callerSignal?.aborted) return Promise.reject(callerSignal.reason);
  const existing = pendingFetches.get(key);
  const entry = existing ?? { controller: new AbortController(), consumers: new Set<Consumer>(), pending: true };
  if (!existing) pendingFetches.set(key, entry);
  const promise = new Promise<Response>((resolve, reject) => {
    const cleanup = () => {
      entry.consumers.delete(consumer);
      callerSignal?.removeEventListener("abort", callerAbort);
      sagaSignal.removeEventListener("abort", sagaAbort);
    };
    const consumer: Consumer = {
      resolve(response) { cleanup(); resolve(response); },
      reject(error) { cleanup(); reject(error); },
    };
    const abandon = (reason: unknown) => {
      if (!entry.consumers.has(consumer)) return;
      consumer.reject(reason);
      if (entry.pending && entry.consumers.size === 0) {
        evict(key, entry);
        const controller = entry.controller!;
        delete entry.controller;
        controller.abort(reason);
      }
    };
    const callerAbort = () => abandon(callerSignal!.reason);
    const sagaAbort = () => abandon(sagaSignal.reason);
    entry.consumers.add(consumer);
    callerSignal?.addEventListener("abort", callerAbort, { once: true });
    sagaSignal.addEventListener("abort", sagaAbort, { once: true });
    if (callerSignal?.aborted) callerAbort();
    if (sagaSignal.aborted) sagaAbort();
  });
  if (!existing && entry.consumers.size > 0) {
    try {
      observeTransport(key, entry, Promise.resolve(fetch(input, { ...fetchInit, signal: entry.controller!.signal })));
    } catch (error) {
      settle(key, entry, { error });
    }
  }
  return promise;
}

function independentFetch(input: FetchInput, init: RequestInit | undefined, sagaSignal: AbortSignal) {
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
}

export function* fetchSaga(...args: Parameters<typeof fetch>): SagaGenerator<Response> {
  const [input, init] = args;
  return yield* callWithAbort((sagaSignal) => {
    const shared = shareableRequest(input, init);
    return shared ? sharedFetch(input, shared, sagaSignal) : independentFetch(input, init, sagaSignal);
  });
}
