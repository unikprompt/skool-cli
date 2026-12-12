import { SkoolClient } from "../core/skool-client.js";
import { DEFAULT_BUDGET, DEFAULT_MIN_GAP_MS, Pacer } from "../core/pacer.js";
import { pacedTransport, type CommunityTransport } from "../core/thread-reader.js";

/** Exit codes shared by thread, inbox and reply */
export const EXIT = {
  ok: 0,
  usage: 1,
  /** Could not read (session, firewall, network, changed page) */
  readFailed: 2,
  /** A comment was not published */
  notSent: 3,
} as const;

/** A paced, read-only door to Skool for one command run */
export function openTransport(
  client: SkoolClient,
  options: { minGapMs?: number; budget?: number } = {}
): { transport: CommunityTransport; pacer: Pacer } {
  const pacer = new Pacer({
    minGapMs: options.minGapMs ?? DEFAULT_MIN_GAP_MS,
    budget: options.budget ?? DEFAULT_BUDGET,
  });
  const transport = pacedTransport(
    {
      fetchPage: (url) => client.fetchPageData(url),
      apiGet: (path) => client.apiGet(path),
      checkSession: () => client.checkSessionStatus(),
    },
    pacer
  );
  return { transport, pacer };
}

/** Write to stdout and wait until the pipe has taken it all (exiting right after a write truncates large outputs). */
export function writeOut(text: string): Promise<void> {
  return new Promise((resolve) => process.stdout.write(text.endsWith("\n") ? text : `${text}\n`, () => resolve()));
}

export function requireGroup(group: string | undefined): string {
  if (!group) {
    console.error("Group is required. Use -g <slug> or set SKOOL_GROUP env var.");
    process.exit(EXIT.usage);
  }
  return group;
}

/** "90m", "24h", "3d" -> milliseconds */
export function parseDuration(text: string): number {
  const m = /^(\d+)\s*([mhd])$/i.exec(text.trim());
  if (!m) throw new Error(`Invalid duration "${text}". Use e.g. 90m, 24h or 3d.`);
  const unit = { m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2].toLowerCase() as "m" | "h" | "d"];
  return Number(m[1]) * unit;
}

export function intOption(value: string | undefined, name: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`${name} must be a whole number between ${min} and ${max}.`);
  }
  return n;
}
