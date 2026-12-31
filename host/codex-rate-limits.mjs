// Asking Codex for its usage the way the Claude side asks OAuth: every 5 minutes, free.
//
// `codex app-server` speaks JSON lines over stdio, and `account/rateLimits/read` returns
// the signed-in account's windows. MEASURED 2026-12-22 on codex-cli 0.179.0: ~0.6s, exit
// 0, no model turn, no rollout written (151 before and after), 86MB peak while it runs,
// works on launchd's bare PATH, and `accountId` equals auth.json's.
//
// Before this the only source was a rollout Codex had already written, so the figure
// froze between turns and vanished when its 5h window reset; a paid `codex exec` turn
// refreshed it after 24h (codex-refresh.mjs). That turn is now only the fallback for a
// CLI that cannot answer this.
import { spawn } from "node:child_process";
import { rateLimitsHaveWindow } from "./codex-refresh.mjs";

export const CODEX_POLL_MS = 5 * 60_000;          // the same cadence as OAUTH_POLL_INTERVAL_MS
export const CODEX_POLL_BACKOFF_MS = 15 * 60_000; // after a failure, like OAuth's 429
export const CODEX_POLL_RESTART_MS = 60_000;      // a restarted host asks again no sooner than this
export const CODEX_READ_TIMEOUT_MS = 20_000;

/// Is a read due? `lastAttemptMs` is persisted (0 = never); `firstOfRun` is a host that
/// has not asked yet and so holds no figure - it waits a minute, not five. A stamp in the
/// future (a clock correction) or an unreadable one must not hold the figure for ever:
/// unlike the paid turn, asking costs nothing, so the safe direction here is to ask.
export function codexPollDue({ lastAttemptMs, failed, firstOfRun, now }) {
  const since = now - lastAttemptMs;
  if (!Number.isFinite(since) || since < 0) return true;
  if (firstOfRun) return since >= CODEX_POLL_RESTART_MS;
  return since >= (failed ? CODEX_POLL_BACKOFF_MS : CODEX_POLL_MS);
}

/// The reply in the shape a rollout's `rate_limits` has, so everything downstream
/// (codexUsage(), splitCodexAccounts()) reads one shape. The `codex` limit by name when
/// the reply lists several. Null when it carries no window: not a reading.
export function toRateLimits(result) {
  const snap = result?.rateLimitsByLimitId?.codex ?? result?.rateLimits;
  if (!snap || typeof snap !== "object") return null;
  const win = (w) =>
    w && typeof w.usedPercent === "number"
      ? { used_percent: w.usedPercent, window_minutes: w.windowDurationMins ?? null, resets_at: w.resetsAt ?? null }
      : null;
  const rl = {
    limit_id: snap.limitId ?? null,
    primary: win(snap.primary),
    secondary: win(snap.secondary),
    plan_type: snap.planType ?? null,
  };
  return rateLimitsHaveWindow(rl) ? rl : null;
}

/// One read: { rl, account }. Rejects with a named cause; the child never outlives it.
/// `account` is a raw id - callers must not log it.
export function readCodexRateLimits({ bin, args = ["app-server"], cwd, home, timeoutMs = CODEX_READ_TIMEOUT_MS }) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd, env: home ? { ...process.env, CODEX_HOME: home } : process.env, stdio: ["pipe", "pipe", "ignore"] });
    let buf = "";
    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdin.end(); // its own way out; SIGKILL if it has not taken it
      setTimeout(() => child.kill("SIGKILL"), 2000).unref();
      err ? reject(err) : resolve(value);
    };
    const timer = setTimeout(() => finish(new Error(`no answer in ${timeoutMs / 1000}s`)), timeoutMs);
    const send = (o) => child.stdin.write(JSON.stringify(o) + "\n");
    child.on("error", (e) => finish(e));
    child.on("exit", (code, sig) => finish(new Error(`app-server exited (${sig ?? code}) before answering`)));
    child.stdin.on("error", () => {}); // EPIPE: the exit handler names the cause
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      buf += d;
      const lines = buf.split("\n");
      buf = lines.pop();
      for (const line of lines) {
        let m;
        try { m = JSON.parse(line); } catch { continue; }
        if (m.id !== 1 && m.id !== 2) continue; // notifications
        if (m.error) return finish(new Error(String(m.error.message ?? "error").slice(0, 120)));
        if (m.id === 1) {
          send({ method: "initialized" });
          send({ id: 2, method: "account/rateLimits/read" });
          continue;
        }
        const rl = toRateLimits(m.result);
        return finish(rl ? null : new Error("the reply carries no usage window"),
          { rl, account: typeof m.result?.accountId === "string" ? m.result.accountId : null });
      }
    });
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "usage-reader", version: "1" } } });
  });
}
