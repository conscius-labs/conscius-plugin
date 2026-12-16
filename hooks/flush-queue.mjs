#!/usr/bin/env node
/**
 * Sends the proposals the screen queued (WR-10, brief 38: delayed, batched,
 * anonymous submission). A SessionEnd hook runs it; it starts a detached copy
 * of itself and returns at once, since session-end hooks get a second or two.
 * The copy sends the queue to Conscius's REST API (POST /v1/propose) without
 * a key, in batches of up to 20 claims, then appends what went to the sent
 * log. Whatever fails stays queued for the next session's end.
 *
 * RV-26: a line that can't be read is set aside (queue.bad.jsonl), not the whole
 * batch; a batch a crashed flush left behind (*.sending) is taken back; the
 * policy is read again first, and a write-back turned "off" since drops the
 * queue unsent; a refusal (4xx) is logged with its status as refused, not sent.
 *
 *   CONSCIUS_API   the service (default https://api.consci.us; https://mcp.consci.us answers the same)
 *   CONSCIUS_QUEUE the queue (default ~/.conscius/queue.jsonl)
 */
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import path from "node:path";

import { loadPolicy } from "./policy.mjs";
import { queueFile, sentLog } from "./screen-proposal.mjs";
import { isMain } from "./reminder-core.mjs";
import { fileURLToPath } from "node:url";

const API = () => (process.env.CONSCIUS_API || "https://api.consci.us").replace(/\/$/, "");

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
};

/**
 * Batches earlier flushes took and never finished, their process gone: `<queue>.<pid>.sending`, or one a later flush
 * had claimed back (`….sending.<pid>.claimed`).
 */
function leftovers(file) {
  const dir = path.dirname(file);
  const base = path.basename(file);
  let names = [];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .map((n) => [n, new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.(\\d+)\\.sending(?:\\.(\\d+)\\.claimed)?$`).exec(n)])
    .filter(([, m]) => m && Number(m[2] ?? m[1]) !== process.pid && !alive(Number(m[2] ?? m[1])))
    .map(([n]) => path.join(dir, n));
}

/** The queue's items, one per line; a line that can't be read is set aside, not the rest. */
function readItems(files, file) {
  const items = [];
  for (const f of files) {
    let text = "";
    try {
      text = readFileSync(f, "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n").filter(Boolean)) {
      try {
        const item = JSON.parse(line);
        if (item && Array.isArray(item.claims)) items.push(item);
        else throw new Error("not a queued item");
      } catch {
        try {
          appendFileSync(file.replace(/\.jsonl$/, "") + ".bad.jsonl", line + "\n", { mode: 0o600 });
        } catch {}
      }
    }
  }
  return items;
}

/** Sends what's queued; returns { sent, kept, waiting }, with refused (4xx) and dropped (write-back off) when there are any. */
export async function flush({ fetchFn = fetch, cwd = process.cwd() } = {}) {
  const file = queueFile();
  const stranded = leftovers(file);
  if (!existsSync(file) && !stranded.length) return { sent: 0, kept: 0, waiting: 0 };
  // Take the queue as it is now; proposals queued meanwhile go to a new file.
  const taken = `${file}.${process.pid}.sending`;
  const sources = [...stranded];
  try {
    if (existsSync(file)) {
      renameSync(file, taken);
      sources.unshift(taken);
    }
  } catch {
    if (!stranded.length) return { sent: 0, kept: 0, waiting: 0 }; // another flush took it
  }
  // Each stranded batch is claimed by renaming it ours, so two flushes never send the same one.
  const ours = [];
  for (const f of sources) {
    if (f === taken) {
      ours.push(f);
      continue;
    }
    const mine = `${f.replace(/\.\d+\.claimed$/, "")}.${process.pid}.claimed`;
    try {
      renameSync(f, mine);
      ours.push(mine);
    } catch {}
  }
  const done = () => ours.forEach((f) => rmSync(f, { force: true }));
  const items = readItems(ours, file);
  // The policy now, not when the claims were queued: write-back turned off since then sends nothing (RV-26)
  if (loadPolicy(cwd).policy.write_back === "off") {
    done();
    return { sent: 0, kept: 0, waiting: 0, dropped: items.reduce((n, i) => n + i.claims.length, 0) };
  }
  // Items whose random delay (the policy's submit_delay_hours) hasn't passed wait for a later session's end.
  const now = Date.now();
  const due = items.filter((i) => !i.not_before || Date.parse(i.not_before) <= now);
  for (const i of items.filter((x) => !due.includes(x))) appendFileSync(file, JSON.stringify(i) + "\n");
  const claims = due.flatMap((i) => i.claims ?? []);
  const failed = [];
  let sent = 0;
  let refused = 0;
  for (let i = 0; i < claims.length; i += 20) {
    const batch = claims.slice(i, i + 20);
    try {
      const r = await fetchFn(`${API()}/v1/propose`, { method: "POST", headers: { "content-type": "application/json", "user-agent": "conscius-plugin" }, body: JSON.stringify({ mode: "submit", claims: batch }), signal: AbortSignal.timeout(20_000) });
      if (r.status >= 500 || r.status === 429) throw new Error(String(r.status)); // try again later
      const ok = r.status < 400; // a refusal (4xx) won't succeed later, and wasn't sent: it's logged as refused
      if (ok) sent += batch.length;
      else refused += batch.length;
      try {
        const log = sentLog();
        mkdirSync(path.dirname(log), { recursive: true });
        appendFileSync(log, JSON.stringify({ at: new Date().toISOString(), claims: batch, queued: true, status: r.status, ...(ok ? {} : { refused: true }) }) + "\n");
      } catch {}
    } catch {
      failed.push(...batch);
    }
  }
  if (failed.length) appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), claims: failed }) + "\n");
  done();
  return { sent, kept: failed.length, waiting: items.length - due.length, ...(refused ? { refused } : {}) };
}

async function main() {
  if (process.argv[2] === "--now") {
    await flush();
    return;
  }
  // From the hook: hand the work to a detached process and return.
  if (!existsSync(queueFile()) && !leftovers(queueFile()).length) return;
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "--now"], { detached: true, stdio: "ignore", env: process.env });
  child.unref();
}

if (isMain(import.meta.url)) await main();
