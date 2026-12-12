/**
 * Classification of raw HTTP responses from Skool's internal JSON API
 * (api2.skool.com). Pure functions: the network calls live in SkoolApi.
 *
 * Every failure gets a stable `kind`, so callers (and the agents that use
 * the CLI) can say what went wrong instead of guessing.
 */

export type ApiFailKind =
  /** No saved session on disk (never logged in on this machine) */
  | "no_session"
  /** Skool answered 401: the saved session is no longer accepted */
  | "session_expired"
  /** Logged in, but this account may not see or do that */
  | "no_access"
  /** Skool's firewall (AWS WAF) refused the request */
  | "blocked"
  /** Skool said: too many requests */
  | "rate_limited"
  /** The thing asked for does not exist (or is not visible) */
  | "not_found"
  /** DNS, TLS, timeout, offline */
  | "network"
  /** Any other HTTP error */
  | "http_error"
  /** HTTP 200 but the body is not the JSON expected */
  | "bad_response";

export interface ApiOk {
  ok: true;
  status: number;
  data: Record<string, unknown>;
}

export interface ApiFail {
  ok: false;
  kind: ApiFailKind;
  status?: number;
  detail: string;
}

export type ApiResult = ApiOk | ApiFail;

/** GET a path of Skool's API with the saved session. Never throws. */
export type ApiGetter = (path: string) => Promise<ApiResult>;
/** POST JSON to a path of Skool's API with the saved session. Never throws. */
export type ApiPoster = (path: string, body: Record<string, unknown>) => Promise<ApiResult>;

export interface RawApiResponse {
  status: number;
  text: string;
  /** Value of the x-amzn-waf-action response header, if any */
  wafAction?: string | null;
}

const WAF_MARKERS = /awsWafCookieDomainList|challenge\.js|captcha\.js|gokuProps/i;

function looksLikeJson(text: string): boolean {
  const t = text.trimStart();
  return t.startsWith("{") || t.startsWith("[");
}

/** Turn a raw API response into a classified result. */
export function classifyApiResponse(res: RawApiResponse): ApiResult {
  const { status, text } = res;
  // A challenge is a header, a 405, or a non-JSON body. A JSON answer is never read as one:
  // a member's text may well contain "captcha.js", and a comment that WAS published must
  // not be mistaken for a blocked request and sent again.
  const json = looksLikeJson(text);
  if (res.wafAction || status === 405 || (!json && (status === 202 || WAF_MARKERS.test(text)))) {
    return { ok: false, kind: "blocked", status, detail: `Skool's firewall refused the request (HTTP ${status})` };
  }
  if (status === 401) {
    return { ok: false, kind: "session_expired", status, detail: "Skool no longer accepts the saved session" };
  }
  if (status === 403) {
    // The firewall answers 403 with an HTML page; the API answers 403 with JSON
    return looksLikeJson(text)
      ? { ok: false, kind: "no_access", status, detail: "This account is not allowed to do that (HTTP 403)" }
      : { ok: false, kind: "blocked", status, detail: "Skool's firewall refused the request (HTTP 403)" };
  }
  if (status === 404) return { ok: false, kind: "not_found", status, detail: "Not found (HTTP 404)" };
  if (status === 429) return { ok: false, kind: "rate_limited", status, detail: "Skool said: too many requests (HTTP 429)" };
  if (status < 200 || status >= 300) {
    return { ok: false, kind: "http_error", status, detail: `HTTP ${status}` };
  }
  if (text.trim() === "") return { ok: true, status, data: {} };
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === "object") {
      return { ok: true, status, data: Array.isArray(parsed) ? { items: parsed } : (parsed as Record<string, unknown>) };
    }
  } catch {
    // Falls through
  }
  return { ok: false, kind: "bad_response", status, detail: "The answer was not the JSON expected (Skool may have changed it)" };
}
