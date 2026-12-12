/** Parse "90s", "5m", "1h" into milliseconds. Minimum one minute. Throws on anything else. */
export function parseInterval(input: string): number {
  const match = /^(\d+)(s|m|h)$/.exec(String(input).trim());
  if (!match) {
    throw new Error(`Invalid interval "${input}". Use a number plus s, m or h (e.g. 5m, 1h).`);
  }
  const value = parseInt(match[1], 10);
  const ms = match[2] === "s" ? value * 1000 : match[2] === "m" ? value * 60_000 : value * 3_600_000;
  return Math.max(ms, 60_000);
}
