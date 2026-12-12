/**
 * Pure parsers for Skool's members pages (__NEXT_DATA__ payloads).
 *
 * No I/O here: everything takes already-fetched JSON so it can be tested
 * with made-up fixtures. Skool has no public API and can change these
 * payloads at any time, so every parser reports what it could NOT read
 * instead of guessing.
 */

/** A member as the watcher tracks it. */
export interface WatchedMember {
  id: string;
  /** Skool username (the @handle in profile URLs) */
  handle: string;
  firstName: string;
  lastName: string;
  /** Display name: "First Last", falling back to the handle */
  name: string;
  role: string;
  /** Membership tier (e.g. "standard", "premium", "vip"); null when Skool's payload does not expose it */
  tier: string | null;
  /** ISO date the membership started; null when absent */
  joinedAt: string | null;
}

/** A pending membership request. */
export interface WatchedPending {
  id: string;
  handle: string;
  firstName: string;
  lastName: string;
  name: string;
  /** ISO date of the request; null when absent */
  requestedAt: string | null;
  answers: { question: string; answer: string }[];
}

/** How to read the tier of a member out of Skool's user object. */
export interface TierConfig {
  /** Dot path inside the user object, e.g. "member.metadata.someField" */
  field: string;
  /** Maps raw values (as strings) to tier names. Unmapped values are kept as-is, lowercased. */
  map?: Record<string, string>;
  /** Tier to assume when the field is absent or empty (e.g. "standard" if Skool only marks paid tiers) */
  whenMissing?: string | null;
}

export type ParsedMembersPage =
  | {
      kind: "members";
      users: Record<string, unknown>[];
      /** Next.js route template, e.g. "/[group]/-/members" */
      route: string;
      /** Total declared by the page, when a known field carries it */
      declaredTotal: number | null;
      declaredTotalField: string | null;
      /**
       * Admins the page says the group has (`totalAdmins`), or null. On the
       * real site the total above leaves them out.
       */
      declaredAdmins: number | null;
      groupName: string | null;
    }
  | {
      kind: "not_members";
      route: string;
      /** Best guess of what Skool served instead */
      looksLike: "login" | "about" | "other";
    };

const TOTAL_FIELDS = ["totalUsers", "totalMembers", "total", "usersTotal", "numMembers"];

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function str(v: unknown): string {
  return typeof v === "string" ? v : typeof v === "number" ? String(v) : "";
}

function isoOrNull(v: unknown): string | null {
  if (typeof v === "string" && v.trim() !== "") {
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : new Date(t).toISOString();
  }
  if (typeof v === "number" && Number.isFinite(v) && v > 0) {
    // Seconds, milliseconds or nanoseconds since epoch
    const ms = v > 1e17 ? v / 1e6 : v > 1e11 ? v : v * 1000;
    return new Date(ms).toISOString();
  }
  return null;
}

/** Read a dot path ("member.metadata.x") from an object. JSON strings along the path are parsed. */
export function getPath(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const key of path.split(".")) {
    if (typeof cur === "string") {
      try {
        cur = JSON.parse(cur);
      } catch {
        return undefined;
      }
    }
    if (!cur || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

/** Classify a __NEXT_DATA__ payload fetched from a members URL. */
export function parseMembersPage(nextData: unknown): ParsedMembersPage {
  const root = asRecord(nextData);
  const route = str(root.page);
  const pageProps = asRecord(asRecord(root.props).pageProps);
  const users = pageProps.users;

  if (!Array.isArray(users)) {
    const looksLike = /login|signup/i.test(route)
      ? "login"
      : /about/i.test(route)
        ? "about"
        : "other";
    return { kind: "not_members", route, looksLike };
  }

  let declaredTotal: number | null = null;
  let declaredTotalField: string | null = null;
  for (const f of TOTAL_FIELDS) {
    const v = pageProps[f];
    if (typeof v === "number" && Number.isInteger(v) && v >= 0) {
      declaredTotal = v;
      declaredTotalField = f;
      break;
    }
  }

  const admins = pageProps.totalAdmins;
  const declaredAdmins = typeof admins === "number" && Number.isInteger(admins) && admins >= 0 ? admins : null;

  const group = asRecord(pageProps.currentGroup);
  const groupMeta = asRecord(group.metadata);
  const groupName = str(groupMeta.displayName) || str(groupMeta.display_name) || null;

  return {
    kind: "members",
    users: users.filter((u) => u && typeof u === "object") as Record<string, unknown>[],
    route,
    declaredTotal,
    declaredTotalField,
    declaredAdmins,
    groupName,
  };
}

/** Resolve the tier of one user. Returns null unless a tier field is configured and readable. */
export function extractTier(user: Record<string, unknown>, cfg?: TierConfig | null): string | null {
  if (!cfg || !cfg.field) return null;
  const raw = getPath(user, cfg.field);
  if (raw === undefined || raw === null || raw === "") {
    return cfg.whenMissing ?? null;
  }
  if (typeof raw === "object") return null;
  const key = String(raw);
  const mapped = cfg.map?.[key] ?? cfg.map?.[key.toLowerCase()];
  return (mapped ?? key).toLowerCase();
}

function displayName(first: string, last: string, handle: string): string {
  return `${first} ${last}`.trim() || handle || "(no name)";
}

/** Convert one raw Skool user into a watched member. Returns null if it has no id. */
export function toWatchedMember(
  user: Record<string, unknown>,
  tier?: TierConfig | null
): WatchedMember | null {
  const id = str(user.id);
  if (!id) return null;
  const member = asRecord(user.member);
  const firstName = str(user.firstName) || str(user.first_name);
  const lastName = str(user.lastName) || str(user.last_name);
  const handle = str(user.name);
  return {
    id,
    handle,
    firstName,
    lastName,
    name: displayName(firstName, lastName, handle),
    role: str(member.role) || "member",
    tier: extractTier(user, tier),
    joinedAt: isoOrNull(member.approvedAt) ?? isoOrNull(member.createdAt),
  };
}

/** Membership question answers come in more than one shape; accept the ones seen. */
function extractAnswers(member: Record<string, unknown>): { question: string; answer: string }[] {
  const meta = asRecord(member.metadata);
  const candidates: unknown[] = [meta.answers, meta.survey, meta.questions];
  for (let c of candidates) {
    if (typeof c === "string") {
      try {
        c = JSON.parse(c);
      } catch {
        continue;
      }
    }
    if (c && typeof c === "object" && !Array.isArray(c)) {
      const inner = (c as Record<string, unknown>).survey ?? (c as Record<string, unknown>).answers;
      if (inner) c = inner;
    }
    if (Array.isArray(c)) {
      const out = c
        .map((qa) => asRecord(qa))
        .map((qa) => ({ question: str(qa.question), answer: str(qa.answer) }))
        .filter((qa) => qa.question || qa.answer);
      if (out.length > 0) return out;
    }
  }
  return [];
}

/** Convert one raw Skool user into a pending request. Returns null if it has no id. */
export function toWatchedPending(user: Record<string, unknown>): WatchedPending | null {
  const id = str(user.id);
  if (!id) return null;
  const member = asRecord(user.member);
  const firstName = str(user.firstName) || str(user.first_name);
  const lastName = str(user.lastName) || str(user.last_name);
  const handle = str(user.name);
  return {
    id,
    handle,
    firstName,
    lastName,
    name: displayName(firstName, lastName, handle),
    requestedAt: isoOrNull(member.createdAt),
    answers: extractAnswers(member),
  };
}

// ------------------------------------------------------------------
// Structure probe: describes WHAT fields exist without printing values
// ------------------------------------------------------------------

export interface ProbeField {
  path: string;
  /** How many of the users carry this field */
  present: number;
  /** Number of distinct values */
  distinct: number;
  /** Value shapes seen, never the values themselves */
  shapes: string[];
}

function shapeOf(v: unknown): string {
  if (v === null) return "null";
  if (typeof v === "boolean") return "boolean";
  if (typeof v === "number") return Number.isInteger(v) ? "integer" : "number";
  if (typeof v === "string") {
    if (v === "") return "empty-string";
    if (/^\d{4}-\d{2}-\d{2}T/.test(v)) return "iso-date";
    if (/^[a-f0-9]{32}$/i.test(v)) return "id-hex32";
    if (/^https?:\/\//i.test(v)) return "url";
    if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v)) return "email";
    if (/^-?\d+(\.\d+)?$/.test(v)) return "numeric-string";
    return v.length <= 24 ? "short-text" : "text";
  }
  return typeof v;
}

function walkProbe(
  value: unknown,
  path: string,
  visit: (path: string, leaf: unknown) => void,
  depth = 0
): void {
  if (depth > 6) return;
  if (typeof value === "string" && /^[[{]/.test(value.trim())) {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (parsed && typeof parsed === "object") {
        walkProbe(parsed, `${path}(json)`, visit, depth + 1);
        return;
      }
    } catch {
      // plain string, fall through
    }
  }
  if (Array.isArray(value)) {
    visit(`${path}[]`, `array(${value.length})`);
    for (const item of value.slice(0, 20)) walkProbe(item, `${path}[]`, visit, depth + 1);
    return;
  }
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      walkProbe(v, path ? `${path}.${k}` : k, visit, depth + 1);
    }
    return;
  }
  visit(path, value);
}

/**
 * Describe the structure of a list of Skool user objects: which field paths
 * exist, how many users carry them, how many distinct values and what the
 * values look like. Never returns the values, so the output is safe to share.
 */
export function probeUsers(users: Record<string, unknown>[]): ProbeField[] {
  const acc = new Map<string, { users: Set<number>; values: Set<string>; shapes: Set<string> }>();
  users.forEach((u, i) => {
    walkProbe(u, "", (path, leaf) => {
      let entry = acc.get(path);
      if (!entry) {
        entry = { users: new Set(), values: new Set(), shapes: new Set() };
        acc.set(path, entry);
      }
      entry.users.add(i);
      const isArrayMarker = typeof leaf === "string" && /^array\(\d+\)$/.test(leaf) && path.endsWith("[]");
      entry.values.add(isArrayMarker ? "array" : JSON.stringify(leaf));
      entry.shapes.add(isArrayMarker ? "array" : shapeOf(leaf));
    });
  });
  return [...acc.entries()]
    .map(([path, e]) => ({
      path,
      present: e.users.size,
      distinct: e.values.size,
      shapes: [...e.shapes].sort(),
    }))
    .sort((a, b) => a.path.localeCompare(b.path));
}

/** Distinct values (with counts) of one path across users. Opt-in: this DOES return values. */
export function probeValues(
  users: Record<string, unknown>[],
  path: string
): { value: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const u of users) {
    const v = getPath(u, path);
    const key = v === undefined ? "(absent)" : typeof v === "object" ? JSON.stringify(v) : String(v);
    const short = key.length > 60 ? `${key.slice(0, 57)}...` : key;
    counts.set(short, (counts.get(short) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([value, count]) => ({ value, count }))
    .sort((a, b) => b.count - a.count);
}

/** Field paths whose name suggests billing or tier information. */
export function tierCandidates(fields: ProbeField[]): ProbeField[] {
  const re = /tier|plan|price|billing|subscri|membership|product|paid|premium|vip|cancel|churn|renew|trial|amount|mbs|mmb/i;
  return fields.filter((f) => re.test(f.path));
}
