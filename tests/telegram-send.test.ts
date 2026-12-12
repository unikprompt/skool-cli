import { describe, it, expect, afterEach, vi } from "vitest";
import { sendTelegramMessage } from "../src/core/telegram.js";

const config = { botToken: "000000:TOKEN-FALSO-DE-PRUEBA", chatId: "12345" };

/** Telegram replaced by a scripted list of answers; records what was sent. */
function fakeTelegram(answers: (Response | Error)[]) {
  const bodies: Record<string, unknown>[] = [];
  vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    const next = answers.shift() ?? new Response('{"ok":true}', { status: 200 });
    if (next instanceof Error) throw next;
    return next;
  });
  return bodies;
}

const refuse = (description: string) =>
  new Response(JSON.stringify({ ok: false, error_code: 400, description }), { status: 400 });

describe("sendTelegramMessage", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("sends HTML once when Telegram accepts it", async () => {
    const bodies = fakeTelegram([]);
    const result = await sendTelegramMessage("<b>Hola</b>", config);
    expect(result.success).toBe(true);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({ chat_id: "12345", parse_mode: "HTML", text: "<b>Hola</b>" });
  });

  it("falls back to plain text when the markup is refused", async () => {
    const bodies = fakeTelegram([refuse("Bad Request: can't parse entities")]);
    const result = await sendTelegramMessage("<b>Ana &amp; Luis</b> &lt;3", config);
    expect(result.success).toBe(true);
    expect(bodies).toHaveLength(2);
    expect(bodies[1].parse_mode).toBeUndefined();
    expect(bodies[1].text).toBe("Ana & Luis <3");
  });

  it("marks a message refused even as plain text as permanent", async () => {
    fakeTelegram([refuse("Bad Request: can't parse entities"), refuse("Bad Request: message text is empty")]);
    const result = await sendTelegramMessage("<b></b>", config);
    expect(result).toMatchObject({ success: false, permanent: true });
  });

  it("a wrong chat id is an account problem, never a reason to drop the message", async () => {
    fakeTelegram([refuse("Bad Request: chat not found"), refuse("Bad Request: chat not found")]);
    const result = await sendTelegramMessage("hola", config);
    expect(result.success).toBe(false);
    expect(result.permanent).toBeUndefined();
  });

  it("retries a network error and never leaks the bot token in the error text", async () => {
    const leaky = new Error(`request to https://api.telegram.org/bot${config.botToken}/sendMessage failed`);
    const bodies = fakeTelegram([leaky, leaky, leaky]);
    const result = await sendTelegramMessage("hola", config);
    expect(bodies).toHaveLength(3);
    expect(result.success).toBe(false);
    expect(result.permanent).toBeUndefined();
    expect(result.message).not.toContain(config.botToken);
  });

  it("replaces half an emoji, which Telegram would refuse", async () => {
    const bodies = fakeTelegram([]);
    await sendTelegramMessage("hola \uD83D", config);
    expect(bodies[0].text).toBe("hola �");
  });

  it("says so when Telegram is not configured", async () => {
    const prev = { ...process.env };
    delete process.env.SKOOL_TELEGRAM_BOT_TOKEN;
    delete process.env.SKOOL_TELEGRAM_CHAT_ID;
    process.env.SKOOL_CLI_DATA_DIR = "/no/existe/en/la/prueba";
    vi.resetModules();
    const fresh = await import("../src/core/telegram.js");
    const result = await fresh.sendTelegramMessage("hola");
    process.env = prev;
    expect(result.success).toBe(false);
    expect(result.message).toContain("--setup-telegram");
  });
});
