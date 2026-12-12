import { Command } from "commander";
import { SkoolClient } from "../core/skool-client.js";

/** Ask for the password without echoing it, so it never lands in shell history. */
function promptHidden(question: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    if (!stdin.isTTY) {
      reject(new Error("No terminal to ask for the password. Pass --password or set SKOOL_PASSWORD."));
      return;
    }
    process.stdout.write(question);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    let value = "";
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n" || ch === "\u0004") {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.removeListener("data", onData);
          process.stdout.write("\n");
          resolve(value);
          return;
        }
        if (ch === "\u0003") {
          stdin.setRawMode(false);
          process.stdout.write("\n");
          process.exit(130);
        }
        if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
        else value += ch;
      }
    };
    stdin.on("data", onData);
  });
}

export const loginCommand = new Command("login")
  .description("Login to your Skool account")
  .option("-e, --email <email>", "Skool account email")
  .option("-p, --password <password>", "Skool account password")
  .action(async (opts) => {
    const email =
      opts.email || process.env.SKOOL_EMAIL;
    let password: string | undefined =
      opts.password || process.env.SKOOL_PASSWORD;

    // Email given but no password: ask for it here instead of on the command line
    if (email && !password) {
      try {
        password = await promptHidden("Skool password (hidden): ");
      } catch (error) {
        console.error((error as Error).message);
        process.exit(1);
      }
    }

    if (!email || !password) {
      console.error(
        "Error: Email and password required.\n\n" +
          "Usage:\n" +
          "  skool login --email you@email.com          (asks for the password, hidden)\n" +
          "  skool login --email you@email.com --password yourpass\n\n" +
          "Or set environment variables:\n" +
          "  export SKOOL_EMAIL=you@email.com\n" +
          "  export SKOOL_PASSWORD=yourpass"
      );
      process.exit(1);
    }

    const client = new SkoolClient();
    try {
      console.log("Logging in to Skool...");
      const result = await client.login(email, password);
      console.log(result.success ? `OK: ${result.message}` : `FAIL: ${result.message}`);
      process.exit(result.success ? 0 : 1);
    } finally {
      await client.close();
    }
  });
