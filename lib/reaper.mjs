import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";

export const MARKER_ENV = "DOUBAO_MAGPIE_OWNER_PID";

/**
 * Signal a POSIX process group (falling back to single pid on Windows or EPERM).
 * @param {number | undefined} pid
 * @param {NodeJS.Signals} signal
 */
export function signalProcessGroup(pid, signal) {
  if (!pid || pid <= 0) return;
  try {
    if (process.platform !== "win32") {
      process.kill(-pid, signal);
      return;
    }
  } catch (err) {
    if (err && err.code === "ESRCH") return;
  }
  try {
    process.kill(pid, signal);
  } catch {
    // Already gone
  }
}

/**
 * Check if a PID is still alive.
 * @param {number} pid
 */
export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code !== "ESRCH");
  }
}

/**
 * Sweep orphaned child processes marked with `DOUBAO_MAGPIE_OWNER_PID` whose
 * owning host process has already exited (Linux `/proc` + macOS `ps -axww -E`).
 * @param {number} [selfPid]
 */
export function reapStaleChildren(selfPid = process.pid) {
  let reaped = 0;
  try {
    const candidates = process.platform === "linux"
      ? scanLinuxProc()
      : process.platform === "darwin"
        ? scanMacPs()
        : [];
    for (const { pid, ownerPid } of candidates) {
      if (pid === selfPid || ownerPid === selfPid) continue;
      if (isPidAlive(ownerPid)) continue;
      signalProcessGroup(pid, "SIGTERM");
      reaped++;
    }
  } catch {
    // Best-effort sweep only
  }
  if (reaped > 0) {
    console.warn(`[doubao-magpie] reaped ${reaped} stale doubao child process(es) from a previous host`);
  }
  return reaped;
}

function scanLinuxProc() {
  const out = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    try {
      const environ = readFileSync(`/proc/${pid}/environ`, "utf8");
      const m = new RegExp(`(?:^|\\0)${MARKER_ENV}=(\\d+)(?:\\0|$)`).exec(environ);
      if (m) out.push({ pid, ownerPid: Number(m[1]) });
    } catch {
      // Process exited or unreadable
    }
  }
  return out;
}

function scanMacPs() {
  const out = [];
  const raw = execFileSync("ps", ["-axww", "-E", "-o", "pid=,command="], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  const re = new RegExp(`\\b${MARKER_ENV}=(\\d+)\\b`);
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    const sp = trimmed.indexOf(" ");
    if (sp <= 0) continue;
    const pid = Number(trimmed.slice(0, sp));
    const m = re.exec(trimmed.slice(sp + 1));
    if (pid > 0 && m) out.push({ pid, ownerPid: Number(m[1]) });
  }
  return out;
}
