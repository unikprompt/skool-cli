import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { commandFileWarnings, commandFiles, runnableProblem } from "../src/core/launchd.js";

const ROOT = join(__dirname, "..");
const SCRIPT = join(ROOT, "scripts", "make-bins-executable.mjs");
const posix = process.platform !== "win32";
const mode = (path: string) => statSync(path).mode & 0o777;

describe("the build leaves the commands executable", () => {
  let dir: string;
  const run = () => {
    try {
      execFileSync(process.execPath, [SCRIPT, dir], { stdio: "pipe" });
      return { code: 0, err: "" };
    } catch (error) {
      const e = error as { status: number; stderr: Buffer };
      return { code: e.status, err: String(e.stderr) };
    }
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "skool-bins-"));
    mkdirSync(join(dir, "dist", "mcp"), { recursive: true });
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: "paquete-de-prueba", bin: { uno: "dist/cli.js", dos: "dist/mcp/server.js" } })
    );
    // What the compiler leaves behind: readable, not executable
    writeFileSync(join(dir, "dist", "cli.js"), "#!/usr/bin/env node\n", { mode: 0o644 });
    writeFileSync(join(dir, "dist", "mcp", "server.js"), "#!/usr/bin/env node\n", { mode: 0o644 });
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it.runIf(posix)("gives every program named in package.json permission to execute", () => {
    expect(runnableProblem(join(dir, "dist", "cli.js"))).toBe("not_executable");
    expect(run().code).toBe(0);
    expect(mode(join(dir, "dist", "cli.js"))).toBe(0o755);
    expect(mode(join(dir, "dist", "mcp", "server.js"))).toBe(0o755);
    expect(runnableProblem(join(dir, "dist", "cli.js"))).toBeNull();
    // Running it again changes nothing
    expect(run().code).toBe(0);
    expect(mode(join(dir, "dist", "cli.js"))).toBe(0o755);
  });

  it.runIf(posix)("does not open a private file to other users", () => {
    chmodSync(join(dir, "dist", "cli.js"), 0o600);
    run();
    expect(mode(join(dir, "dist", "cli.js"))).toBe(0o700);
  });

  it("fails the build when a program is missing or cannot run as a command", () => {
    rmSync(join(dir, "dist", "mcp", "server.js"));
    const missing = run();
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("dist/mcp/server.js");

    writeFileSync(join(dir, "dist", "mcp", "server.js"), "console.log('sin primera línea')\n");
    const noShebang = run();
    expect(noShebang.code).toBe(1);
    expect(noShebang.err).toContain("#!");
  });

  it("is wired into this package: postbuild runs it, and every program starts with a #! line", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf-8"));
    expect(pkg.scripts.postbuild).toBe("node scripts/make-bins-executable.mjs");
    expect(Object.values(pkg.bin)).toEqual(["dist/cli.js", "dist/mcp/server.js"]);
    for (const file of Object.values(pkg.bin) as string[]) {
      const source = join(ROOT, file.replace(/^dist\//, "src/").replace(/\.js$/, ".ts"));
      expect(readFileSync(source, "utf-8").startsWith("#!/usr/bin/env node")).toBe(true);
    }
  });

  it.runIf(posix)("watch-service status and watch-doctor can tell a program that exists but cannot be executed", () => {
    const cli = join(dir, "dist", "cli.js");
    expect(commandFiles(cli)).toEqual([cli, join(dir, "dist", "mcp", "server.js")]);
    expect(runnableProblem(join(dir, "no-existe.js"))).toBe("missing");

    const warnings = commandFileWarnings(cli);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain("permission denied");
    expect(warnings[0]).toContain(`chmod +x "${cli}"`);

    chmodSync(cli, 0o755);
    expect(commandFileWarnings(cli)).toHaveLength(1);
    run();
    expect(commandFileWarnings(cli)).toEqual([]);
  });
});
