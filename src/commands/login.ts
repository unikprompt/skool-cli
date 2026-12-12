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

function when(date: Date | null): string {
  return date ? date.toISOString().slice(0, 10) : "an unknown date";
}

export const loginCommand = new Command("login")
  .description("Login to your Skool account (keeps the saved session unless the new sign-in works)")
  .option("-e, --email <email>", "Skool account email")
  .option("-p, --password <password>", "Skool account password")
  .option("--force", "Sign in again even if the saved session is still active")
  .action(async (opts: { email?: string; password?: string; force?: boolean }) => {
    const client = new SkoolClient();
    let code = 1;
    try {
      // A session that still works needs no new sign-in (and no password typed)
      if (!opts.force && client.getSessionInfo().hasAuthCookie) {
        const status = await client.checkSessionStatus();
        const expires = client.getSessionInfo().expiresAt;
        if (status === "valid") {
          console.log(
            `OK: A session is already active (it expires on ${when(expires)}). Nothing was changed.\n` +
              "Use --force to sign in again (for example, with another account: `skool whoami -g GROUP` tells whether this one can see your group)."
          );
          code = 0;
          return;
        }
        console.log(
          status === "expired"
            ? "The saved session is no longer accepted by Skool. Signing in again..."
            : "Could not check whether the saved session still works. Signing in again (it is kept unless the new sign-in works)..."
        );
      }

      const email = opts.email || process.env.SKOOL_EMAIL;
      let password: string | undefined = opts.password || process.env.SKOOL_PASSWORD;

      // Email given but no password: ask for it here instead of on the command line
      if (email && !password) {
        try {
          password = await promptHidden("Skool password (hidden): ");
        } catch (error) {
          console.error((error as Error).message);
          return;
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
        return;
      }

      console.log("Logging in to Skool...");
      const result = await client.login(email, password);
      if (result.success) {
        console.log(`OK: ${result.message}`);
        code = 0;
      } else {
        console.error(`FAIL: ${result.message}`);
      }
    } catch (error) {
      // One line, never a stack trace
      console.error(`FAIL: Login failed (${(error as Error).message.split("\n")[0]}). The saved session was not changed.`);
    } finally {
      await client.close();
      process.exit(code);
    }
  });
