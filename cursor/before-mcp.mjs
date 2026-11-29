#!/usr/bin/env node
/**
 * Conscius beforeMCPExecution hook for Cursor (CL-2c): the same screen as
 * Claude Code's (../hooks/screen-proposal.mjs) on every conscius_propose.
 *
 * Cursor's beforeMCPExecution (cursor.com/docs/agent/hooks, checked
 * 2026-10-26) gives tool_name, tool_input (a JSON string), mcp_server_name
 * and workspace_roots, and reads {"permission": "allow" | "deny" | "ask",
 * "user_message", "agent_message"}. Invalid output blocks the call, so this
 * always answers: it allows everything that isn't a Conscius proposal, and
 * denies a proposal the screen couldn't check (RV-26).
 */
import { readFileSync } from "node:fs";
import { isMain } from "../hooks/reminder-core.mjs";
import { SCREEN_FAILED, screenSafely } from "../hooks/screen-proposal.mjs";

const isPropose = (event) => /conscius/i.test(event.mcp_server_name ?? "") && /(^|_)(conscius_)?propose$/.test(event.tool_name ?? "");
const denied = { permission: "deny", agent_message: SCREEN_FAILED, user_message: SCREEN_FAILED };

export async function beforeMcpAnswer(event) {
  if (!isPropose(event)) return { permission: "allow" };
  let input = event.tool_input;
  try {
    if (typeof input === "string") input = JSON.parse(input);
  } catch {
    return denied; // claims it can't read can't be checked
  }
  if (!input || typeof input !== "object") return denied;
  const v = await screenSafely({ ...event, tool_input: input, cwd: event.workspace_roots?.[0] ?? event.cwd, session_id: event.conversation_id }, { canAsk: true });
  if (!v) return { permission: "allow" };
  return { permission: v.decision, ...(v.decision === "deny" ? { agent_message: v.reason } : {}), user_message: v.reason };
}

if (isMain(import.meta.url)) {
  let event = {};
  try {
    event = JSON.parse(readFileSync(0, "utf8"));
  } catch {}
  process.stdout.write(JSON.stringify(await beforeMcpAnswer(event).catch(() => (isPropose(event) ? denied : { permission: "allow" }))));
}
