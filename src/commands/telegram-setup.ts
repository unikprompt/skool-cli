import { createInterface } from "node:readline";
import { saveTelegramConfig, sendTelegramMessage } from "../core/telegram.js";

function ask(rl: ReturnType<typeof createInterface>, question: string): Promise<string> {
  return new Promise((resolve) => rl.question(question, resolve));
}

/** Interactive Telegram bot setup. The token is typed by the user and stored with owner-only permissions. */
export async function setupTelegramInteractive(): Promise<void> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log("Telegram Bot Setup");
    console.log("==================\n");
    console.log("1. Open Telegram and message @BotFather");
    console.log("2. Send /newbot and follow the steps");
    console.log("3. Copy the bot token\n");

    const token = (await ask(rl, "Bot token: ")).trim();
    if (!token) {
      console.error("Token is required.");
      process.exit(1);
    }

    console.log("\n4. Send a message to your bot first");
    console.log("5. To get your chat_id, you can:");
    console.log("   - Message @userinfobot on Telegram");
    console.log("   - Or use a group chat ID (starts with -)\n");

    const chatId = (await ask(rl, "Chat ID: ")).trim();
    if (!chatId) {
      console.error("Chat ID is required.");
      process.exit(1);
    }

    saveTelegramConfig(token, chatId);
    console.log("\nConfig saved. Sending test message...");

    const result = await sendTelegramMessage(
      "skool-cli connected! Watcher alerts will arrive here.",
      { botToken: token, chatId }
    );

    if (result.success) {
      console.log("Test message sent! Check your Telegram.");
    } else {
      console.error(`Failed: ${result.message}`);
      console.log("Config saved anyway. You can retry later.");
    }
  } finally {
    rl.close();
  }
}
