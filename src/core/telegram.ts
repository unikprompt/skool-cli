import { readFileSync, writeFileSync, existsSync, mkdirSync, chmodSync } from "node:fs";
import { dirname } from "node:path";
import { TELEGRAM_CONFIG_FILE } from "./config.js";

export interface TelegramConfig {
  botToken: string;
  chatId: string;
}

/** Load Telegram config from env vars or disk */
export function loadTelegramConfig(): TelegramConfig | null {
  // Env vars take precedence
  const envToken = process.env.SKOOL_TELEGRAM_BOT_TOKEN;
  const envChat = process.env.SKOOL_TELEGRAM_CHAT_ID;
  if (envToken && envChat) {
    return { botToken: envToken, chatId: envChat };
  }

  try {
    if (!existsSync(TELEGRAM_CONFIG_FILE)) return null;
    const raw = readFileSync(TELEGRAM_CONFIG_FILE, "utf-8");
    const data = JSON.parse(raw) as TelegramConfig;
    if (!data.botToken || !data.chatId) return null;
    return data;
  } catch {
    return null;
  }
}

/** Save Telegram config to disk */
export function saveTelegramConfig(botToken: string, chatId: string): void {
  const dir = dirname(TELEGRAM_CONFIG_FILE);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeFileSync(TELEGRAM_CONFIG_FILE, JSON.stringify({ botToken, chatId }, null, 2), {
    encoding: "utf-8",
    mode: 0o600,
  });
  try {
    // The mode above only applies to new files: tighten an existing one too
    chmodSync(TELEGRAM_CONFIG_FILE, 0o600);
  } catch {
    // Not fatal (e.g. filesystems without permissions)
  }
}

/** True when a Telegram config file with both values exists on disk (what a LaunchAgent can see). */
export function hasTelegramConfigOnDisk(): boolean {
  try {
    if (!existsSync(TELEGRAM_CONFIG_FILE)) return false;
    const data = JSON.parse(readFileSync(TELEGRAM_CONFIG_FILE, "utf-8")) as Partial<TelegramConfig>;
    return Boolean(data.botToken && data.chatId);
  } catch {
    return false;
  }
}

function toPlainText(html: string): string {
  return html
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/**
 * Send a message via Telegram Bot API.
 *
 * If Telegram refuses the text itself (HTTP 400, e.g. markup it cannot
 * parse), the message is sent again as plain text: a formatting problem
 * must never hold back the alert, or the ones queued behind it.
 */
export async function sendTelegramMessage(
  text: string,
  config?: TelegramConfig | null
): Promise<{ success: boolean; message: string; permanent?: boolean }> {
  const cfg = config ?? loadTelegramConfig();
  if (!cfg) {
    return {
      success: false,
      message: "Telegram not configured. Run: skool watch --setup-telegram",
    };
  }

  const url = `https://api.telegram.org/bot${cfg.botToken}/sendMessage`;
  const scrub = (t: string) => t.split(cfg.botToken).join("<token>");
  // Unpaired surrogates (half an emoji) are invalid text for Telegram
  const clean = text.replace(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
    "\uFFFD"
  );

  let plain = false;
  let lastError = "Telegram error: no response";
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: cfg.chatId,
          text: plain ? toPlainText(clean).slice(0, 4000) : clean,
          ...(plain ? {} : { parse_mode: "HTML" }),
          disable_web_page_preview: true,
        }),
        signal: AbortSignal.timeout(15_000),
      });

      if (res.ok) return { success: true, message: "Message sent to Telegram" };

      const body = await res.text();
      lastError = scrub(`Telegram API error: ${res.status} ${body.slice(0, 200)}`);

      // Rate limited: Telegram says how long to wait. Retry if it is short.
      if (res.status === 429) {
        const wait = Number((body.match(/"retry_after"\s*:\s*(\d+)/) ?? [])[1] ?? 0);
        if (wait > 0 && wait <= 20) {
          await new Promise((r) => setTimeout(r, wait * 1000));
          continue;
        }
        return { success: false, message: lastError };
      }
      // The text was refused: try once more without markup
      if (res.status === 400 && !plain) {
        plain = true;
        continue;
      }
      // Refused even as plain text, and not because of the chat: this
      // particular message will never be accepted
      if (res.status === 400 && plain && !/chat/i.test(body)) {
        return { success: false, message: lastError, permanent: true };
      }
      return { success: false, message: lastError };
    } catch (error) {
      lastError = scrub(`Telegram error: ${(error as Error).message}`);
    }
  }
  return { success: false, message: lastError };
}

/** Format a new member notification for Telegram */
export function formatNewMemberMessage(
  memberName: string,
  groupName: string,
  joinedAt: string
): string {
  const timeAgo = getTimeAgo(joinedAt);
  return [
    `<b>New member in ${escapeHtml(groupName)}</b>`,
    `${escapeHtml(memberName)}`,
    `Joined ${timeAgo}`,
  ].join("\n");
}

/** Format a pending member request notification for Telegram */
export function formatPendingMemberMessage(
  memberName: string,
  groupName: string,
  requestedAt: string,
  questions?: { question: string; answer: string }[]
): string {
  const timeAgo = getTimeAgo(requestedAt);
  const lines = [
    `<b>Pending request in ${escapeHtml(groupName)}</b>`,
    `${escapeHtml(memberName)}`,
    `Requested ${timeAgo}`,
  ];
  if (questions && questions.length > 0) {
    lines.push("");
    for (const qa of questions) {
      lines.push(`<b>Q:</b> ${escapeHtml(qa.question)}`);
      lines.push(`<b>A:</b> ${escapeHtml(qa.answer)}`);
    }
  }
  return lines.join("\n");
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function getTimeAgo(isoDate: string): string {
  if (!isoDate) return "just now";
  const diff = Date.now() - new Date(isoDate).getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}
