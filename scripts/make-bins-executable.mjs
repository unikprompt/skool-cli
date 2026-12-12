#!/usr/bin/env node
/**
 * Runs after every build. `npm run build` deletes dist/ and the compiler
 * writes plain files, so the programs named in package.json "bin" come
 * out without permission to execute. With the package linked into the
 * system (`npm install -g .`, `npm link`) the `skool` command then answers
 * "permission denied". This gives them that permission back.
 *
 * Usage: node scripts/make-bins-executable.mjs [package folder]
 * Works the same on macOS, Linux and Windows (where it changes nothing).
 */

import { chmodSync, existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), ".."));
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf-8"));
const bins = typeof pkg.bin === "string" ? { [pkg.name]: pkg.bin } : (pkg.bin ?? {});

let failed = false;
for (const [name, relative] of Object.entries(bins)) {
  const file = join(root, relative);
  if (!existsSync(file)) {
    console.error(`make-bins-executable: "${name}" points at ${relative}, which the build did not produce`);
    failed = true;
    continue;
  }
  if (!readFileSync(file, "utf-8").startsWith("#!")) {
    console.error(`make-bins-executable: ${relative} does not start with a #! line, so it cannot run as a command`);
    failed = true;
    continue;
  }
  // Keep what is there and add execute for everyone who can already read it
  const mode = statSync(file).mode & 0o777;
  chmodSync(file, mode | ((mode & 0o444) >> 2));
}
process.exit(failed ? 1 : 0);
