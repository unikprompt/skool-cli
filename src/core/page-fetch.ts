/**
 * Classification of raw HTTP responses from Skool pages, and session
 * expiry info read from the saved auth state. Pure functions: the actual
 * network calls live in SkoolApi.
 */

export interface PageFetchOk {
  ok: true;
  data: Record<string, unknown>;
  finalUrl: string;
}

export type PageFetchFailKind =
  /** No saved session on disk (never logged in on this machine) */
  | "no_session"
  /** Skool's firewall (AWS WAF) or rate limiting refused the request */
  | "blocked"
  /** DNS, TLS, timeout, offline */
  | "network"
  /** Unexpected HTTP status */
  | "http_error"
  /** HTTP 200 but the page carries no __NEXT_DATA__ payload */
  | "no_next_data";

export interface PageFetchFail {
  ok: false;
  kind: PageFetchFailKind;
  status?: number;
  detail: string;
  finalUrl?: string;
}

export type PageFetch = PageFetchOk | PageFetchFail;

/** Fetches a Skool page and returns its __NEXT_DATA__ payload or a classified failure. */
export type PageFetcher = (url: string) => Promise<PageFetch>;

export interface RawPageResponse {
  status: number;
  html: string;
  finalUrl: string;
  /** Value of the x-amzn-waf-action response header, if any */
  wafAction?: string | null;
}

const NEXT_DATA_RE = /<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/;

/** True when the response is a firewall challenge rather than a Skool page. */
export function looksBlocked(res: RawPageResponse): boolean {
  if (res.wafAction) return true;
  if ([202, 403, 405, 429].includes(res.status)) return true;
  if (res.status === 200 && !NEXT_DATA_RE.test(res.html)) {
    return /awsWafCookieDomainList|challenge\.js|captcha\.js|gokuProps/i.test(res.html);
  }
  return false;
}

/** Turn a raw HTTP response into a classified page fetch result. */
export function classifyPageResponse(res: RawPageResponse): PageFetch {
  if (looksBlocked(res)) {
    return {
      ok: false,
      kind: "blocked",
      status: res.status,
      detail: `Skool's firewall refused the request (HTTP ${res.status})`,
      finalUrl: res.finalUrl,
    };
  }
  if (res.status !== 200) {
    return {
      ok: false,
      kind: "http_error",
      status: res.status,
      detail: `HTTP ${res.status}`,
      finalUrl: res.finalUrl,
    };
  }
  const match = res.html.match(NEXT_DATA_RE);
  if (!match) {
    return {
      ok: false,
      kind: "no_next_data",
      status: res.status,
      detail: "The page has no __NEXT_DATA__ payload (Skool may have changed the page)",
      finalUrl: res.finalUrl,
    };
  }
  try {
    const data = JSON.parse(match[1]) as Record<string, unknown>;
    return { ok: true, data, finalUrl: res.finalUrl };
  } catch {
    return {
      ok: false,
      kind: "no_next_data",
      status: res.status,
      detail: "The __NEXT_DATA__ payload is not valid JSON",
      finalUrl: res.finalUrl,
    };
  }
}

export interface SessionInfo {
  /** A Skool auth cookie exists in the saved state */
  hasAuthCookie: boolean;
  /** When the session expires, if the cookie or its token say so */
  expiresAt: Date | null;
}

/**
 * Read WHEN the saved Skool session expires. Only looks at expiry
 * metadata; the cookie value never leaves this function.
 */
export function sessionInfoFromAuthState(authState: unknown): SessionInfo {
  const cookies = (authState as { cookies?: unknown } | null)?.cookies;
  if (!Array.isArray(cookies)) return { hasAuthCookie: false, expiresAt: null };

  const auth = cookies.find(
    (c) =>
      c &&
      typeof c === "object" &&
      (c as { name?: unknown }).name === "auth_token" &&
      String((c as { domain?: unknown }).domain ?? "").includes("skool.com")
  ) as { value?: unknown; expires?: unknown } | undefined;
  if (!auth) return { hasAuthCookie: false, expiresAt: null };

  const candidates: number[] = [];
  if (typeof auth.expires === "number" && auth.expires > 0) {
    candidates.push(auth.expires * 1000);
  }
  if (typeof auth.value === "string") {
    const parts = auth.value.split(".");
    if (parts.length === 3) {
      try {
        const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf-8")) as {
          exp?: unknown;
        };
        if (typeof payload.exp === "number" && payload.exp > 0) candidates.push(payload.exp * 1000);
      } catch {
        // Not a JWT we can read: rely on the cookie expiry alone
      }
    }
  }
  return {
    hasAuthCookie: true,
    expiresAt: candidates.length > 0 ? new Date(Math.min(...candidates)) : null,
  };
}

/**
 * The user id of the account that owns the saved session, read from the
 * session token's payload. Only the id leaves this function, never the
 * token.
 */
export function selfIdFromAuthState(authState: unknown): string | null {
  const cookies = (authState as { cookies?: unknown } | null)?.cookies;
  if (!Array.isArray(cookies)) return null;
  const auth = cookies.find(
    (c) => c && typeof c === "object" && (c as { name?: unknown }).name === "auth_token"
  ) as { value?: unknown } | undefined;
  if (!auth || typeof auth.value !== "string") return null;
  const parts = auth.value.split(".");
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf-8")) as Record<string, unknown>;
    for (const key of ["user_id", "userId", "sub", "id"]) {
      const v = payload[key];
      if (typeof v === "string" && /^[a-f0-9]{32}$/.test(v)) return v;
    }
  } catch {
    // Not a token we can read
  }
  return null;
}
