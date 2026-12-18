import { observeRealtimeAccessResponse, realtimeAccessAccount } from "./realtime-access-status";
import { authChallengeHeaders } from "./public-challenge-token";
import { createAuthClient } from "better-auth/react";

import { twoFactorClient } from "better-auth/client/plugins";
import { passkeyClient } from "@better-auth/passkey/client";
import { observeWorkerResponse, reportClientError } from "../browser/telemetry";
import { retainPendingWork } from "../browser/pending-work";
import { currentAuthorizationAttempt, type AuthorizationAttempt } from "./authorization-lifecycle";

export const authClient = createAuthClient({
  baseURL: window.location.origin,
  plugins: [twoFactorClient(), passkeyClient()],
  fetchOptions: {
    customFetchImpl: (input, init) =>
      fetch(input, {
        ...init,
        headers: authChallengeHeaders(
          input instanceof Request ? input.url : String(input),
          init?.headers ?? (input instanceof Request ? input.headers : undefined),
        ),
      }),
  },
});

export type ApiResponseBodyFailure = "empty" | "read" | "parse";

export interface ApiClientErrorDiagnostics {
  notSent?: boolean;
  requestPath?: string;
  responseUrl?: string | null;
  contentType?: string | null;
  responseBodyFailure?: ApiResponseBodyFailure | undefined;
  cause?: unknown;
  requestId?: string | null;
  workerVersion?: string | null;
}

export interface EmptyApiResponseDiagnostics {
  requestPath: string;
  responseUrl: string | null;
  contentType: string | null;
  requestId?: string | null;
  workerVersion?: string | null;
}

export interface SuccessfulApiResponseDiagnostics extends EmptyApiResponseDiagnostics {
  cause: unknown;
}

type ApiErrorPayload = {
  code?: unknown;
  message?: unknown;
  error?: { code?: unknown; message?: unknown };
};

export class ApiClientError extends Error {
  readonly notSent: boolean;
  readonly requestPath: string | null;
  readonly responseUrl: string | null;
  readonly contentType: string | null;
  readonly responseBodyFailure: ApiResponseBodyFailure | null;
  readonly requestId: string | null;
  readonly workerVersion: string | null;

  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly messageFromFallback = false,
    diagnostics: ApiClientErrorDiagnostics = {},
  ) {
    super(message, diagnostics.cause === undefined ? undefined : { cause: diagnostics.cause });
    this.name = "ApiClientError";
    this.notSent = diagnostics.notSent === true;
    this.requestPath = diagnostics.requestPath ?? null;
    this.responseUrl = diagnostics.responseUrl ?? null;
    this.contentType = diagnostics.contentType ?? null;
    this.responseBodyFailure = diagnostics.responseBodyFailure ?? null;
    this.requestId = diagnostics.requestId ?? null;
    this.workerVersion = diagnostics.workerVersion ?? null;
  }
}

export function isPageNotFoundError(cause: unknown): cause is ApiClientError {
  return (
    cause instanceof ApiClientError && cause.code === "page_not_found" && (cause.status === 404 || cause.status === 410)
  );
}

function isJsonContentType(contentType: string | null) {
  const mediaType = contentType?.split(";", 1)[0]?.trim().toLowerCase();
  return mediaType === "application/json" || mediaType?.endsWith("+json") === true;
}

function isDeliberateAbort(cause: unknown, signal: AbortSignal | null | undefined) {
  return (
    signal?.aborted === true &&
    typeof cause === "object" &&
    cause !== null &&
    "name" in cause &&
    cause.name === "AbortError"
  );
}

/**
 * A 2xx response whose body could not be decoded into the API contract.
 * @expected-unused -- Exported as the base type of the public concrete response errors.
 */
export abstract class SuccessfulApiResponseError extends Error {
  readonly hasJsonContentType: boolean;
  readonly requestPath: string;
  readonly responseUrl: string | null;
  readonly contentType: string | null;
  readonly requestId: string | null;
  readonly workerVersion: string | null;

  constructor(
    readonly status: number,
    diagnostics: EmptyApiResponseDiagnostics & { cause?: unknown },
    readonly responseBodyFailure: ApiResponseBodyFailure,
  ) {
    const hasJsonContentType = isJsonContentType(diagnostics.contentType);
    const message =
      responseBodyFailure === "empty"
        ? "The successful response body was empty."
        : responseBodyFailure === "read"
          ? "The successful response body could not be read."
          : hasJsonContentType
            ? "The server returned malformed JSON in a successful response."
            : "The server returned an unexpected non-JSON response.";
    super(message, diagnostics.cause === undefined ? undefined : { cause: diagnostics.cause });
    this.requestPath = diagnostics.requestPath;
    this.responseUrl = diagnostics.responseUrl;
    this.contentType = diagnostics.contentType;
    this.hasJsonContentType = hasJsonContentType;
    this.requestId = diagnostics.requestId ?? null;
    this.workerVersion = diagnostics.workerVersion ?? null;
  }
}

export class InvalidApiResponseError extends SuccessfulApiResponseError {
  constructor(status: number, diagnostics: SuccessfulApiResponseDiagnostics) {
    super(status, diagnostics, "parse");
    this.name = "InvalidApiResponseError";
  }
}

export class UnreadableApiResponseError extends SuccessfulApiResponseError {
  constructor(status: number, diagnostics: SuccessfulApiResponseDiagnostics) {
    super(status, diagnostics, "read");
    this.name = "UnreadableApiResponseError";
  }
}

export class EmptyApiResponseError extends SuccessfulApiResponseError {
  constructor(status: number, diagnostics: EmptyApiResponseDiagnostics) {
    super(status, diagnostics, "empty");
    this.name = "EmptyApiResponseError";
  }
}

export function isSuccessfulJsonResponseBodyError(cause: unknown): cause is SuccessfulApiResponseError {
  return cause instanceof SuccessfulApiResponseError && cause.hasJsonContentType;
}

export type UnauthorizedResolution = "ready" | "transitioned" | "obsolete" | "failed";
export type UnauthorizedHandler = (
  error: ApiClientError,
) => void | UnauthorizedResolution | Promise<void | UnauthorizedResolution>;
const unauthorizedResolutions = new WeakMap<ApiClientError, Promise<UnauthorizedResolution>>();
const unauthorizedAttempts = new WeakMap<ApiClientError, AuthorizationAttempt>();
export function unauthorizedAttempt(error: ApiClientError) {
  return unauthorizedAttempts.get(error);
}
export function unauthorizedResolution(error: ApiClientError) {
  return unauthorizedResolutions.get(error);
}

const unauthorizedHandlers = new Set<UnauthorizedHandler>();
let unauthorizedRequestEpoch = 0;

function apiResponseFailureCause(cause: unknown) {
  if (cause === undefined) return { causeName: null, causeType: null };
  if (cause === null) return { causeName: null, causeType: "null" };
  if (typeof cause === "object" && "name" in cause && typeof cause.name === "string") {
    return { causeName: cause.name, causeType: "object" };
  }
  return { causeName: null, causeType: typeof cause };
}

function reportApiResponseFailure(error: ApiClientError | SuccessfulApiResponseError) {
  const cause = error.cause;
  const { causeName, causeType } = apiResponseFailureCause(cause);
  console.error("API response could not be processed", {
    name: error.name,
    message: error.message,
    stack: error.stack ?? null,
    status: error.status,
    code: error instanceof ApiClientError ? error.code : null,
    requestPath: error.requestPath,
    responseUrl: error.responseUrl,
    contentType: error.contentType,
    responseBodyFailure: error.responseBodyFailure,
    causeName,
    causeType,
  });
  const event =
    error.responseBodyFailure === "empty"
      ? "client.api_response_empty"
      : error.responseBodyFailure === "read"
        ? "client.api_response_unreadable"
        : "client.api_response_invalid";
  void reportClientError(event, error, { requestId: error.requestId, release: error.workerVersion });
}

function errorChainIncludesTimeout(cause: unknown) {
  const seen = new Set<object>();
  let current = cause;
  while (typeof current === "object" && current !== null && !seen.has(current)) {
    if ("name" in current && current.name === "TimeoutError") return true;
    seen.add(current);
    current = "cause" in current ? current.cause : undefined;
  }
  return false;
}

export function apiErrorMessage(cause: unknown, fallback: string) {
  if (!(cause instanceof ApiClientError) || cause.messageFromFallback || errorChainIncludesTimeout(cause)) {
    return fallback;
  }
  return cause.message.trim() || fallback;
}

export function onApiUnauthorized(handler: UnauthorizedHandler) {
  unauthorizedHandlers.add(handler);
  return () => {
    unauthorizedHandlers.delete(handler);
  };
}

export function invalidateUnauthorizedRequests() {
  unauthorizedRequestEpoch += 1;
}

export function apiRequestEpoch() {
  return unauthorizedRequestEpoch;
}
export function notifyApiUnauthorized(failure: ApiClientError, requestEpoch: number) {
  if (failure.status !== 401) return;
  const account = realtimeAccessAccount();
  const before = currentAuthorizationAttempt(account);
  if (requestEpoch !== unauthorizedRequestEpoch) {
    unauthorizedResolutions.set(failure, Promise.resolve("obsolete"));
    return;
  }
  const outcomes: Array<Promise<void | UnauthorizedResolution>> = [];
  const failed = (handlerError: unknown): UnauthorizedResolution => {
    console.error("API unauthorized handler failed", handlerError);
    void reportClientError("client.api_unauthorized_handler_failed", handlerError, {
      requestId: failure.requestId,
      release: failure.workerVersion,
    });
    return "failed";
  };
  for (const handler of unauthorizedHandlers) {
    try {
      outcomes.push(Promise.resolve(handler(failure)).catch(failed));
    } catch (handlerError) {
      outcomes.push(Promise.resolve(failed(handlerError)));
    }
  }
  const attempt = currentAuthorizationAttempt(account);
  if (attempt && attempt !== before) unauthorizedAttempts.set(failure, attempt);
  if (outcomes.length)
    unauthorizedResolutions.set(
      failure,
      Promise.all(outcomes).then((values) => {
        if (values.includes("transitioned")) return "transitioned";
        if (values.includes("ready")) return "ready";
        if (values.includes("obsolete")) return "obsolete";
        return "failed";
      }),
    );
}

export type ApiInit = RequestInit & {
  readOnly?: boolean;
  /** Sees the response headers of an answered request, successful or not. */
  onResponseHeaders?: (headers: Headers) => void;
};
export async function api<T>(path: string, init?: ApiInit): Promise<T> {
  const { readOnly, onResponseHeaders, ...requestInit } = init ?? {};
  const method = (requestInit.method ?? "GET").toUpperCase();
  const mutation = !readOnly && !["GET", "HEAD", "OPTIONS"].includes(method);
  if (mutation && !navigator.onLine) {
    throw new ApiClientError(
      503,
      "offline_read_only",
      "Connect to make changes. Your cached copy is available for reading.",
      false,
      { notSent: true },
    );
  }
  const release = mutation ? retainPendingWork() : () => undefined;
  try {
    return await apiRequest<T>(path, requestInit, onResponseHeaders);
  } finally {
    release();
  }
}

async function apiRequest<T>(
  path: string,
  init?: RequestInit,
  onResponseHeaders?: (headers: Headers) => void,
): Promise<T> {
  const requestEpoch = unauthorizedRequestEpoch;
  const requestAccount = realtimeAccessAccount();
  const headers = new Headers(init?.headers);
  if (init?.body && !(init.body instanceof FormData)) headers.set("content-type", "application/json");
  const response = await fetch(path, { ...init, headers });
  observeWorkerResponse(response.headers);
  observeRealtimeAccessResponse(response.headers, requestAccount);
  onResponseHeaders?.(response.headers);
  const responseUrl = response.url || null;
  const contentType = response.headers.get("content-type");
  const requestId = response.headers.get("x-request-id");
  const workerVersion = response.headers.get("x-worker-version");
  if (!response.ok) {
    const fallback = { code: "request_failed", message: `Request failed (${response.status}).` };
    let payload: ApiErrorPayload | null = null;
    let responseBodyFailure: ApiResponseBodyFailure | undefined;
    let responseBodyCause: unknown;
    try {
      const body = await response.text();
      if (body.trim()) {
        try {
          payload = JSON.parse(body) as ApiErrorPayload | null;
        } catch (cause) {
          responseBodyFailure = "parse";
          responseBodyCause = cause;
        }
      }
    } catch (cause) {
      if (isDeliberateAbort(cause, init?.signal)) throw cause;
      responseBodyFailure = "read";
      responseBodyCause = cause;
    }
    const error = payload?.error ?? payload;
    const normalizedCode = typeof error?.code === "string" ? error.code.trim() : "";
    const normalizedMessage = typeof error?.message === "string" ? error.message.trim() : "";
    const code = normalizedCode || fallback.code;
    const message = normalizedMessage || fallback.message;
    const clientError = new ApiClientError(response.status, code, message, !normalizedMessage, {
      requestPath: path,
      responseUrl,
      contentType,
      responseBodyFailure,
      cause: responseBodyCause,
      requestId,
      workerVersion,
    });
    if (responseBodyFailure) reportApiResponseFailure(clientError);
    notifyApiUnauthorized(clientError, requestEpoch);
    throw clientError;
  }
  if (response.status === 204) return undefined as T;
  let payload: string;
  try {
    payload = await response.text();
  } catch (cause) {
    if (isDeliberateAbort(cause, init?.signal)) throw cause;
    const error = new UnreadableApiResponseError(response.status, {
      requestPath: path,
      responseUrl,
      contentType,
      cause,
      requestId,
      workerVersion,
    });
    reportApiResponseFailure(error);
    throw error;
  }
  if (!payload.trim()) {
    const error = new EmptyApiResponseError(response.status, {
      requestPath: path,
      responseUrl,
      contentType,
      requestId,
      workerVersion,
    });
    reportApiResponseFailure(error);
    throw error;
  }
  try {
    return JSON.parse(payload) as T;
  } catch (cause) {
    const error = new InvalidApiResponseError(response.status, {
      requestPath: path,
      responseUrl,
      contentType,
      cause,
      requestId,
      workerVersion,
    });
    reportApiResponseFailure(error);
    throw error;
  }
}

export function json(value: unknown) {
  return JSON.stringify(value);
}
