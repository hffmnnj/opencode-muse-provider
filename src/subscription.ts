import {
  resolveMuseSubscriptionKey,
  type SubscriptionAccessTokenSource,
} from "./auth.js";
import { CONTRIBUTOR_MODE_HEADER, isContributorModel } from "./contributor.js";
import { MUSE_RESPONSES_URL, setMuseRequestHeaders } from "./request.js";

export interface MuseSubscriptionHeadersOptions {
  readonly url: string;
  /** Only Content-Type is carried over from the input headers. */
  readonly headers?: HeadersInit;
  /** The selected subscription model ID, before any wire alias. */
  readonly modelId: string;
  /** Read the app-owned subscription OAuth token, not a model API key. */
  readonly readSubscriptionAccessToken: SubscriptionAccessTokenSource;
  /** Override fetch for the fixed key-mint endpoint only. */
  readonly fetch?: typeof globalThis.fetch;
  readonly signal?: AbortSignal;
}

/** Prepare headers only. Dispatch the model request to the same URL with redirects disabled. */
export async function prepareMuseSubscriptionHeaders({
  url,
  headers,
  modelId,
  readSubscriptionAccessToken,
  fetch,
  signal,
}: MuseSubscriptionHeadersOptions): Promise<Headers> {
  if (url !== MUSE_RESPONSES_URL) {
    throw new Error(
      `Refusing to send Muse credentials to an unexpected endpoint. Expected ${MUSE_RESPONSES_URL}.`,
    );
  }
  checkAborted(signal);
  if (typeof readSubscriptionAccessToken !== "function") {
    throw new Error(
      "An application Muse subscription credential source is required.",
    );
  }

  const prepared = new Headers();
  let subscriptionKey: string | undefined;
  try {
    prepared.set(
      "content-type",
      new Headers(headers).get("content-type") ?? "application/json",
    );
    subscriptionKey = await resolveMuseSubscriptionKey({
      readSubscriptionAccessToken,
      fetch,
      signal,
    });
    checkAborted(signal);
    if (subscriptionKey) setMuseRequestHeaders(prepared, subscriptionKey);
  } catch {
    checkAborted(signal);
    // The application callback, injected transport and Headers validation can
    // throw details containing credentials. Never pass them through.
    throw new Error("Unable to prepare Muse Code subscription credentials.");
  }
  if (!subscriptionKey) {
    throw new Error("Configured Muse subscription credential is unavailable.");
  }
  if (isContributorModel(modelId)) prepared.set(CONTRIBUTOR_MODE_HEADER, "1");
  return prepared;
}

function checkAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException(
      "Muse subscription request was aborted.",
      "AbortError",
    );
  }
}
