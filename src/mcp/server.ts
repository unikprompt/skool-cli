#!/usr/bin/env node
/**
 * skool-mcp-server — MCP Server for Skool.com
 *
 * Wraps skool-cli's SkoolClient as MCP tools for Claude Code, Cursor, etc.
 *
 *   skool-mcp-server                              every tool
 *   skool-mcp-server --read-only                  only tools that read; writing tools do not exist
 *   skool-mcp-server --read-only --allow-reply    reading tools plus `skool_reply`, nothing else that writes
 *
 * The same with SKOOL_MCP_READ_ONLY=1 and SKOOL_MCP_ALLOW_REPLY=1.
 */

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { buildServer } from "./tools.js";

const on = (value: string | undefined): boolean => /^(1|true|yes|on)$/i.test(value ?? "");

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const known = ["--read-only", "--allow-reply"];
  const unknown = args.filter((a) => !known.includes(a));
  if (unknown.length > 0) {
    // A mistyped --read-only must never fall back to every tool
    console.error(`[skool-mcp-server] Unknown option: ${unknown.join(" ")}. Options: ${known.join(", ")}`);
    process.exit(1);
  }
  const readOnly = args.includes("--read-only") || on(process.env.SKOOL_MCP_READ_ONLY);
  const allowReply = args.includes("--allow-reply") || on(process.env.SKOOL_MCP_ALLOW_REPLY);
  if (allowReply && !readOnly) {
    console.error("[skool-mcp-server] --allow-reply only makes sense with --read-only (without it every tool is already there)");
    process.exit(1);
  }
  const { server, tools, mode } = buildServer({ readOnly, allowReply });
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`[skool-mcp-server] Running (${mode}, ${tools.length} tools)`);
}

main().catch((error) => {
  console.error("[skool-mcp-server] Fatal:", error);
  process.exit(1);
});
