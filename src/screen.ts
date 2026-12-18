/**
 * GNU screen session management.
 *
 * Agents run inside named screen sessions. Screen provides:
 * - Persistent processes that survive terminal crashes
 * - Detach/reattach without interrupting the process
 * - Headless I/O via screen -X stuff (send keystrokes) and screen -X hardcopy (read output)
 */

import { $ } from "bun";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "path";

// Resolve screen binary: prefer homebrew 5.x (color support) over macOS built-in 4.0.
// macOS screen 4.0 and homebrew screen 5.x use DIFFERENT default socket directories
// (`/var/folders/.../T/.screen` vs `~/.screen`), so if PATH resolution differs across
// bun MCP instances, one instance may create sessions invisible to another instance's
// `screen -ls`. The reconciler then treats live agents as dead and deletes their DB
// rows. Pinning a known path eliminates that drift.
async function findScreen(): Promise<string> {
  const preferred = ["/opt/homebrew/bin/screen", "/usr/local/bin/screen"];
  for (const path of preferred) {
    if (existsSync(path)) return path;
  }
  try {
    const result = await $`command -v screen`.quiet();
    return result.stdout.toString().trim() || "screen";
  } catch {
    return "screen";
  }
}
// Exported so terminal backends type the SAME binary into pane shells: a pane
// whose PATH resolves Apple screen 4 attaches against the wrong socket dir and
// reports "no screen session found" for a live agent (task #29).
export const SCREEN = await findScreen();

export type ScreenSession = {
  name: string;
  pid: number;
  /**
   * Raw state from `screen -ls`: "Attached", "Detached", "Remote or dead".
   * Captured because the parser used to DISCARD it -- see isAlive.
   */
  state?: string;
};

/**
 * Create a detached screen session running a command.
 * Returns the screen session name and PID.
 */
export async function createSession(
  name: string,
  command: string,
): Promise<ScreenSession> {
  // Create detached screen session with login shell (loads profile, PATH, env)
  // Write command to a self-deleting temp script to avoid quoting issues.
  // Bun's $ escapes interpolated values, but screen passes remaining args
  // as argv to the child — so "zsh -lc 'cd /a && cmd'" gets split at &&.
  const shell = process.env.SHELL ?? "/bin/zsh";
  const wireDir = join(process.env.HOME ?? "/tmp", ".wire");
  const screenrc = join(wireDir, "screenrc");
  // Defensive: `screen -c <missing-file>` fails silently. Ensure the screenrc
  // exists (empty is fine) so a fresh install — where the wire installer
  // hasn't yet written this file — doesn't break agent launches.
  // Plain fs, NOT `$\`touch -a\``: Bun shell's builtin touch rejects -a
  // ("unsupported option", exit 1) and the old .nothrow() swallowed that,
  // so the guard silently never created the file (herald/vacherin sidecar
  // launches all failed on fresh homes, 2026-07-29).
  mkdirSync(wireDir, { recursive: true });
  if (!existsSync(screenrc)) writeFileSync(screenrc, "");
  const scriptFile = `/tmp/crew-launch-${name}-${Date.now()}.sh`;
  await Bun.write(scriptFile, `#!/usr/bin/env -S ${shell} -l\nrm -f '${scriptFile}'\n${command}\n`);
  // 0700, NOT world-readable: the launch chain embeds AGENT_PRIVATE_KEY, so a
  // 0755 script in shared /tmp leaks the key to every local user until the
  // self-rm runs (and it doesn't always — see the remote path). Same uid writes
  // and execs here, so owner-only is sufficient.
  await $`chmod 700 ${scriptFile}`.quiet();
  // -U forces UTF-8 so box-drawing / symbols in a TUI (claude/codex) render
  // clean on attach instead of â/Â mojibake. The screenrc on a fresh install
  // doesn't set defutf8, so the flag is load-bearing (2026-06-30).
  await $`${SCREEN} -U -c ${screenrc} -dmS ${name} ${scriptFile}`.quiet();

  // `screen -dmS` forks; the session can lag a beat before `screen -ls` lists
  // it. A single immediate getSessionPid() loses that race and spuriously
  // throws "failed to start" (the kouign/palmier spawn failures, 2026-06-30).
  // Poll instead.
  const pid = await pollSessionPid(name);
  if (pid === null) {
    throw new Error(`screen session '${name}' failed to start`);
  }
  return { name, pid };
}

// --- Cross-machine (remote) screen sessions ---
//
// A remote agent runs in a screen session on ANOTHER machine, owned by a
// different UID (the per-UID `_ephemeral` pool). We reach it over SSH and
// `sudo -u <uid>`. Two load-bearing gotchas, both proven 2026-06-25:
//   1. macOS `sudo -H/-u <uid>` does NOT deliver HOME — screen then uses the
//      SSH user's `~/.screen` and dies 'Cannot opendir … Permission denied'.
//      We set HOME + SCREENDIR explicitly via `env` (allowed by the box's broad
//      NOPASSWD sudo for tim; the personae→_ephemeral screen-only rule isn't
//      enough on its own).
//   2. The launch command (cd && export && agent prompt) is full of &&, quotes
//      and shell metachars — base64 the launch SCRIPT so it crosses SSH cleanly.

/**
 * Where a cross-UID screen lives. `sshHost: "local"` is the SAME-HOST case:
 * the command runs through a local login shell instead of ssh, but still
 * `sudo -n -u <runAsUid>` — used by a machine-resident service (crew-service)
 * spawning agents under the per-UID account without an ssh loopback.
 */
export type RemoteTarget = { sshHost: string; runAsUid: string };

export const LOCAL_SUDO_HOST = "local";

/** `sudo -n -u <uid> env HOME=… SCREENDIR=… LANG/LC_ALL <screen>` — remote screen prefix. */
// Exported for screen.test.ts's precondition probe: it must exercise the SAME sudo/env/binary string the product
// runs, or the probe can answer for a different path than the one under test (it did: CI, 2026-10-02..22).
export function remoteScreen(t: RemoteTarget): string {
  const home = `/Users/${t.runAsUid}`;
  // `sudo` strips the locale → screen runs in the C/POSIX locale and mangles
  // UTF-8 (box-drawing chars become â/Â). Force UTF-8 in the env so BOTH session
  // creation (-U below) AND hardcopy reads (readRemoteOutput) come back clean
  // (the 2026-06-29 cross-machine-attach mojibake; same class hit herald's read).
  return `sudo -n -u ${t.runAsUid} env HOME=${home} SCREENDIR=${home}/.screen LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8 ${SCREEN}`;
}

/** Run a command on the target's login shell (pipes/&& work). Returns stdout.
 *  `sshHost: "local"` executes through a local `/bin/zsh -lc` — identical shell
 *  semantics to the ssh path (login shell), minus the network hop. */
export async function sshRun(t: RemoteTarget, remoteCommand: string): Promise<string> {
  return (await sshRunStatus(t, remoteCommand)).stdout;
}

/** What `sshRun` throws away. A command that FAILED and one that succeeded with no
 *  output both return "" from sshRun, so a caller deciding presence/absence on stdout
 *  alone cannot tell "nothing there" from "could not look". */
export type SshRunResult = { stdout: string; stderr: string; exitCode: number };

/** `sshRun`, retaining exit status and stderr. `sshRun` delegates here, so existing
 *  callers are unaffected; use this one wherever empty output would otherwise be read
 *  as a fact about the subject. */
export async function sshRunStatus(t: RemoteTarget, remoteCommand: string): Promise<SshRunResult> {
  const r = t.sshHost === LOCAL_SUDO_HOST
    ? await $`/bin/zsh -lc ${remoteCommand}`.quiet().nothrow()
    : await $`ssh -o BatchMode=yes -o ConnectTimeout=15 ${t.sshHost} ${remoteCommand}`.quiet().nothrow();
  return { stdout: r.stdout.toString(), stderr: r.stderr.toString(), exitCode: r.exitCode };
}

/** Create a detached screen session on a remote host, owned by `runAsUid`. */
export async function createRemoteSession(
  name: string,
  command: string,
  t: RemoteTarget,
): Promise<ScreenSession> {
  const scriptFile = `/tmp/crew-launch-${name}-${Date.now()}.sh`;
  const body = `#!/usr/bin/env -S /bin/zsh -l\nrm -f '${scriptFile}'\n${command}\n`;
  const b64 = Buffer.from(body).toString("base64");
  // The launch script embeds AGENT_PRIVATE_KEY. It's written by the SSH/service
  // user (tim) but exec'd by the ephemeral UID via sudo, so it can't be
  // owner-only-tim. The OLD form (chmod 755) left it WORLD-READABLE in sticky
  // /tmp — and the in-script self-rm runs as the ephemeral UID, which can't
  // delete a tim-owned file in sticky /tmp, so every spawn leaked a readable
  // key at rest (profiterole, 2026-07-06). Fix: chmod 600 while tim owns it,
  // then chown to the ephemeral UID — now ONLY that UID (and root) can read it,
  // AND the self-rm succeeds because the runner owns the file. chown needs root;
  // the box's NOPASSWD sudo (same grant the spawn itself rides) provides it.
  const remote =
    `printf %s ${b64} | base64 -d > ${scriptFile}; chmod 700 ${scriptFile}; ` +
    `sudo -n chown ${t.runAsUid} ${scriptFile}; ` +
    `${remoteScreen(t)} -U -dmS ${name} ${scriptFile}`;
  await sshRun(t, remote);
  // Poll — same forked-screen race as the local path, but over SSH (slower), so
  // a longer deadline. A single check would intermittently false-fail a healthy
  // cross-machine spawn.
  const pid = await pollRemoteSessionPid(name, t);
  if (pid === null) {
    throw new Error(`remote screen session '${name}' on ${t.sshHost} failed to start`);
  }
  return { name, pid };
}

/** Target-aware isAlive — a session under another UID (and/or another host). */
export async function isRemoteAlive(name: string, t: RemoteTarget): Promise<boolean> {
  // ⛔ FAIL CLOSED. A probe that could not look must never read as "dead" — that is
  // the misdiagnosis that lets a caller delete a live row. UNKNOWN reports ALIVE here;
  // callers that need to distinguish must use isRemoteAliveChecked and handle ok:false.
  return aliveFromProbe(await getRemoteSessionPidChecked(name, t), name);
}

/** `isRemoteAlive`, propagating UNKNOWN instead of folding it to a boolean. Any
 *  caller whose next step DELETES a row or SPAWNS a process must use this one. */
export async function isRemoteAliveChecked(name: string, t: RemoteTarget): Promise<{ ok: true; alive: boolean } | { ok: false; reason: string }> {
  const probe = await getRemoteSessionPidChecked(name, t);
  return probe.ok ? { ok: true, alive: probe.pid !== null } : probe;
}

/**
 * Reap the agent's REAL process tree and report how many processes survive.
 *
 * The login shell, the runtime (claude/codex), and every MCP subprocess share
 * ONE process group — the screen child's pgid. `screen` starts each window in
 * a fresh session, so the child shell and its whole subtree get a pgid
 * distinct from screen's own. The old `pkill -P <screenPid>` reaped only the
 * DIRECT child (the login shell) and orphaned the runtime + MCP procs into
 * init — the "closed but 430MB alive" zombie (madeleine/profiterole/fraisier,
 * 2026-07-06). Killing the whole process group takes the subtree down at once.
 *
 * `killPrefix` is "" for a same-uid local kill, or `sudo -n -u <uid>` for a
 * cross-uid target. `run` executes a POSIX-sh string and returns its stdout.
 * Returns the count of live processes still in the group or the snapshotted
 * descendant set after SIGKILL and a recheck window; 0 = tree confirmed dead.
 * NOTE: does NOT quit the screen wrapper itself — screen sits in its own pgid,
 * so the caller still runs `screen -X quit` after.
 */
async function reapTree(
  screenPid: number,
  killPrefix: string,
  run: (cmd: string) => Promise<string>,
): Promise<number> {
  const out = await run(shWrap(reapTreeSnippet(screenPid, killPrefix)));
  return parseSurvivors(out);
}

/**
 * POSIX-sh fragments shared by reapTree and terminateTree. Exported for the real-process test only.
 *
 * ⛔ THE PROCESS GROUP IS NOT THE TREE. A runtime may start a child in its OWN session/group
 * (setsid, detached spawn): Codex's app-server and the playwright-mcp it starts did exactly that on
 * EC2 (rv-7309, Baguette 1047271), so `kill -<pgid>` missed them and they outlived agent_stop. So
 * before any signal the snippet snapshots every DESCENDANT of the screen child by a ppid walk
 * (`$d`), signals the group AND each snapshotted pid, and counts both. A grandchild that was
 * already reparented to init before the snapshot is out of reach of this walk; that is a known
 * limit, stated here rather than hidden.
 *
 * ⛔ A ZOMBIE IS NOT A SURVIVOR, AND ONE LOOK IS NOT A VERDICT. `pgrep -g` lists zombies, and a
 * killed process can take longer than a fixed settle to be reaped, so the old single count after
 * 0.3 s reported "survived kill" for trees that a recheck a moment later found empty. The count
 * now excludes state Z and is re-taken for up to ~3 s; only a count that stays non-zero is reported.
 */
export function descendantsSnippet(): string {
  // $c = screen child. Breadth-first ppid walk; $d ends as a space-separated pid list incl. $c.
  return (
    `d=""; q="$c"; ` +
    `while [ -n "$q" ]; do d="$d $q"; n=""; ` +
    `for p in $q; do n="$n $(pgrep -P "$p" 2>/dev/null)"; done; ` +
    `q=$(echo $n); done; `
  );
}

/** Sets $s = live (non-zombie) members of group $g plus live snapshotted pids in $d, each counted once. */
export function liveCountSnippet(): string {
  return (
    `s=$(ps -A -o pid= -o pgid= -o stat= 2>/dev/null | awk -v g="$g" -v d="$d" ` +
    `'BEGIN{n=split(d,a," "); for(i=1;i<=n;i++) w[a[i]]=1} ` +
    `$3 !~ /^Z/ && ($2==g || ($1 in w)) {c++} END{print c+0}'); `
  );
}

export function reapTreeSnippet(screenPid: number, killPrefix: string): string {
  return (
    `c=$(pgrep -P ${screenPid} | head -1); ` +
    `if [ -z "$c" ]; then echo "SURV=0"; else ` +
    `g=$(ps -o pgid= -p "$c" | tr -d " "); ` +
    `if [ -z "$g" ]; then echo "SURV=0"; else ` +
    descendantsSnippet() +
    `${killPrefix} env kill -TERM -- -"$g" $d 2>/dev/null; sleep 0.5; ` +
    `${killPrefix} env kill -KILL -- -"$g" $d 2>/dev/null; ` +
    `i=0; while :; do sleep 0.3; ` + liveCountSnippet() +
    `if [ "$s" = "0" ] || [ "$i" -ge 10 ]; then break; fi; i=$((i + 1)); done; ` +
    `echo "SURV=$s"; ` +
    `fi; fi`
  );
}

export function terminateTreeSnippet(screenPid: number, killPrefix: string, timeoutMs: number): string {
  const polls = Math.max(1, Math.ceil(timeoutMs / 250));
  return (
    `c=$(pgrep -P ${screenPid} | head -1); ` +
    `if [ -z "$c" ]; then echo "SURV=0"; else ` +
    `g=$(ps -o pgid= -p "$c" | tr -d " "); ` +
    `if [ -z "$g" ]; then echo "SURV=0"; else ` +
    descendantsSnippet() +
    // SIGTERM goes to the group only: a bridge runtime's own handler is the clean path for its
    // children. The detached descendants are COUNTED, so a handler that leaves them alive makes
    // the caller escalate to reapTree, which signals them directly.
    `${killPrefix} env kill -TERM -- -"$g" 2>/dev/null; ` +
    `i=0; while [ "$i" -lt ${polls} ]; do ` + liveCountSnippet() +
    `if [ "$s" = "0" ]; then echo "SURV=0"; exit 0; fi; ` +
    `sleep 0.25; i=$((i + 1)); ` +
    `done; ` + liveCountSnippet() +
    // The TERM window expired. Descendants OUTSIDE the group are killed HERE, while this snapshot
    // still names them: once the group dies they are reparented to init and the caller's reap,
    // which walks from the screen pid, can no longer find them. Any that outlive KILL are named.
    `x=""; for p in $d; do pg=$(ps -o pgid= -p "$p" 2>/dev/null | tr -d " "); ` +
    `if [ -n "$pg" ] && [ "$pg" != "$g" ]; then x="$x $p"; fi; done; ` +
    `u=""; if [ -n "$x" ]; then ${killPrefix} env kill -KILL $x 2>/dev/null; j=0; while :; do sleep 0.3; u=""; ` +
    `for p in $x; do st=$(ps -o stat= -p "$p" 2>/dev/null | tr -d " "); ` +
    `case "$st" in ""|Z*) ;; *) u="$u $p";; esac; done; ` +
    `if [ -z "$u" ] || [ "$j" -ge 10 ]; then break; fi; j=$((j + 1)); done; fi; ` +
    `echo "SURV=$s UNREACH=$(echo $u)"; ` +
    `fi; fi`
  );
}

/** Run a snippet under /bin/sh whatever the outer shell is: the local-sudo path runs zsh -lc,
 *  which does not word-split `$q`/`$d`, and a remote login shell is whatever that host says. */
export function shWrap(snippet: string): string {
  return `/bin/sh -c '${snippet.replace(/'/g, `'\\''`)}'`;
}

function parseSurvivors(out: string): number {
  const m = out.match(/SURV=(\d+)/);
  // No SURV line = the snippet did not run to its end. That is UNKNOWN, never "0 survivors".
  if (!m) throw new Error(`process-tree reap printed no SURV line (could not observe the tree): ${JSON.stringify(out.slice(0, 300))}`);
  return parseInt(m[1], 10);
}

/**
 * Send SIGTERM to the agent process group and wait for a clean exit. Unlike
 * reapTree, this gives runtimes with real signal handlers (notably Codex Wire
 * bridge launchers) time to shut down their own app-server children before the
 * caller decides whether to escalate to SIGKILL.
 */
async function terminateTree(
  screenPid: number,
  killPrefix: string,
  timeoutMs: number,
  run: (cmd: string) => Promise<string>,
): Promise<number> {
  const out = await run(shWrap(terminateTreeSnippet(screenPid, killPrefix, timeoutMs)));
  const unreach = out.match(/UNREACH=([\d ]*\d)/);
  if (unreach) {
    // Fail closed: these pids left the agent's process group, survived SIGKILL, and no later
    // step can find them from the screen pid. Throwing keeps the agent row for a manual reap.
    throw new Error(`detached descendant(s) of screen pid ${screenPid} survived SIGKILL and are no longer reachable from the agent's process group: ${unreach[1]}`);
  }
  return parseSurvivors(out);
}

/**
 * Kill a screen session owned by another UID (and/or on another host) — the
 * target-aware analogue of killSession. Reaps the whole agent process group,
 * then quits the screen wrapper. Returns surviving-process count (0 = clean).
 */
export async function killRemoteSession(name: string, t: RemoteTarget): Promise<number> {
  // A failed probe must not certify ZERO SURVIVORS. There is no number that means
  // "I could not look", so this throws and the caller escalates (fail closed).
  const pid = requireObserved(await getRemoteSessionPidChecked(name, t));
  let survivors = 0;
  if (pid) {
    survivors = await reapTree(pid, `sudo -n -u ${t.runAsUid}`, (cmd) => sshRun(t, cmd));
  }
  await sshRun(t, `${remoteScreen(t)} -S ${name} -X quit; true`);
  return survivors;
}

/**
 * Gracefully terminate a remote/cross-UID agent process group via SIGTERM.
 * Does not quit the screen wrapper; callers should follow with killRemoteSession
 * once the tree is confirmed dead or escalation is required.
 */
export async function terminateRemoteSessionTree(
  name: string,
  t: RemoteTarget,
  timeoutMs = 10_000,
): Promise<number> {
  // Same rule: a failed probe must not be reported as "nothing to terminate".
  const pid = requireObserved(await getRemoteSessionPidChecked(name, t));
  if (!pid) return 0;
  return terminateTree(pid, `sudo -n -u ${t.runAsUid}`, timeoutMs, (cmd) => sshRun(t, cmd));
}

/**
 * PID of a named screen session on a remote host, or null.
 *
 * @deprecated ⛔ RETURNS `null` FOR BOTH "no such session" AND "I could not look".
 * That conflation is the defect `getRemoteSessionPidChecked` exists to eliminate — a
 * failed probe reported as absence is what lets a caller delete a live row. No
 * production code in this repo calls this any more, but it remains exported through
 * `index.ts`, so an out-of-repo consumer can still reach it, and it sits next to a
 * longer-named function that is the correct one. Use `getRemoteSessionPidChecked`.
 */
export async function getRemoteSessionPid(name: string, t: RemoteTarget): Promise<number | null> {
  const out = await sshRun(t, `${remoteScreen(t)} -ls`);
  for (const line of out.split("\n")) {
    const match = line.match(/^\t(\d+)\.(\S+)\t/);
    if (match && match[2] === name) return parseInt(match[1]);
  }
  return null;
}

/** Outcome of a remote screen-list probe. `ok:false` means UNKNOWN — the caller
 *  must not report absence, zero survivors, or success. */
export type RemotePidProbe = { ok: true; pid: number | null } | { ok: false; reason: string };

/** Raised where a numeric return cannot express "I could not look". Callers must
 *  treat it as fail-closed (escalate / abort), never as a clean result. */
export class ScreenProbeUnavailable extends Error {
  constructor(public readonly reason: string) {
    super(`screen probe unavailable: ${reason}`);
    this.name = "ScreenProbeUnavailable";
  }
}

/**
 * Decide, from a completed `screen -ls` run, whether we OBSERVED the namespace.
 *
 * ⛔ Extracted as a PURE function precisely so it can be tested. Its previous form
 * lived inline inside the probe and had no test of its own: replacing the
 * discriminator with `true` passed the entire 354-test suite, which is to say the
 * repository could not tell the difference between this heuristic working and not
 * existing. It is a heuristic over ANOTHER PROGRAM'S OUTPUT — wording, stream and
 * locale — which is exactly what drifts between screen versions while a regex
 * quietly stops matching. Mirrors the shape `parseScreenList` already uses here.
 *
 * ⓘ Exit status is NOT the discriminator: `screen -ls` exits 1 for a legitimately
 * EMPTY list and prints `No Sockets found …` to STDOUT (observed on 4.00.03 and
 * 5.0.1). So "rc != 0" would classify every empty namespace as unreadable.
 *
 * ⚠️ KNOWN GAP, MEASURED: a NONEXISTENT SCREENDIR also prints `No Sockets found …` to
 * stdout, so a directory screen could not read classifies as ABSENT, not unobservable —
 * the exact conflation this exists to prevent, arriving through a door the fixtures do
 * not model. It is bounded: the ok/not-ok decision reads STDOUT ONLY, so the synthetic
 * stderr fixtures pin the category STRING, not the classification.
 *
 * ⚠️ PRECONDITION: this assumes ENGLISH screen output. The locale that guarantees it
 * (`LANG`/`LC_ALL=en_US.UTF-8`) is pinned by `remoteScreen`, i.e. by the CALLER — not
 * here. A caller that builds its own command without that env breaks this silently.
 */
export function classifyRemotePidProbe(r: SshRunResult, name: string, runAsUid: string): RemotePidProbe {
  const looksLikeScreenOutput = /No Sockets found|Sockets? in |^\t\d+\./m.test(r.stdout);
  if (!looksLikeScreenOutput) {
    const err = r.stderr.trim().split("\n")[0] ?? "";
    // Categorise; never echo an arbitrary stderr line back to a caller that may log it.
    const reason = /sudo|password|not permitted|not allowed/i.test(err)
      ? `sudo refused for uid '${runAsUid}'`
      : /screendir|permission denied|cannot open/i.test(err)
        ? `SCREENDIR unreadable for uid '${runAsUid}'`
        : `no parseable screen output, exit ${r.exitCode}`;
    return { ok: false, reason };
  }
  for (const line of r.stdout.split("\n")) {
    const match = line.match(/^\t(\d+)\.(\S+)\t/);
    if (match && match[2] === name) return { ok: true, pid: parseInt(match[1]) };
  }
  return { ok: true, pid: null };
}

/**
 * UNKNOWN ⇒ ALIVE. The fail-closed mapping, extracted so it is testable.
 *
 * ⛔ Flipping this to `false` is the original defect: a probe that could not look
 * reports "not running", and the caller prunes a live row. Callers that must
 * distinguish use the checked probe directly; this is for those that cannot.
 */
export function aliveFromProbe(probe: RemotePidProbe, name: string): boolean {
  if (!probe.ok) {
    console.error(`[crew] isRemoteAlive: ${probe.reason} — reporting '${name}' ALIVE because liveness is UNKNOWN, not disproved`);
    return true;
  }
  return probe.pid !== null;
}

/**
 * Unwrap a probe where the return type is a NUMBER and therefore cannot express
 * "I could not look". Throws rather than letting a failed observation be counted
 * as zero survivors, nothing to terminate, or a session that has not appeared yet.
 */
export function requireObserved(probe: RemotePidProbe): number | null {
  if (!probe.ok) throw new ScreenProbeUnavailable(probe.reason);
  return probe.pid;
}

/** A remote-pid lookup that can report ITS OWN failure. Thin wrapper: run, then
 *  classify. The decision lives in `classifyRemotePidProbe`, which is tested. */
export async function getRemoteSessionPidChecked(name: string, t: RemoteTarget): Promise<RemotePidProbe> {
  return classifyRemotePidProbe(await sshRunStatus(t, `${remoteScreen(t)} -ls`), name, t.runAsUid);
}

/**
 * Poll for a remote screen session's PID (the cross-machine analogue of
 * pollSessionPid). Longer default deadline since each check is an SSH round-trip.
 */
export async function pollRemoteSessionPid(
  name: string,
  t: RemoteTarget,
  timeoutMs = 8000,
): Promise<number | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    // A probe that cannot look does not become true by repetition — stop, do not
    // spend the whole window turning one unreadable namespace into "not there yet".
    const pid = requireObserved(await getRemoteSessionPidChecked(name, t));
    if (pid !== null) return pid;
    if (Date.now() >= deadline) return null;
    await new Promise((r) => setTimeout(r, 400));
  }
}

// Exit codes the remote read uses to say WHICH step failed (distinct from ssh's 255 and a shell's 1/2/126/127).
export const REMOTE_HC_FAILED = 73;
export const REMOTE_CAT_FAILED = 74;
export const REMOTE_HC_EMPTY = 75;

export type RemoteRead = { ok: true; text: string } | { ok: false; reason: string };

/**
 * Decide what a remote hardcopy+cat run means. Pure, so it is tested.
 *
 * ⛔ WHY (Baguette 632402, 2026-09-25): the old read was `hardcopy; sudo -n cat 2>/dev/null` and returned stdout.
 * For a caller WITHOUT the `(<uid>) NOPASSWD: screen` grant, sudo refused the hardcopy, no file was written, the cat
 * failed silently, and agent_read returned "" — byte-identical to a blank screen. An unreadable screen must never
 * come back as an empty one. Like classifyRemotePidProbe, stderr is CATEGORISED, never echoed to the caller.
 */
export function classifyRemoteRead(r: SshRunResult, name: string, runAsUid: string): RemoteRead {
  if (r.exitCode === 0) return { ok: true, text: r.stdout.trimEnd() };
  const err = r.stderr;
  if (r.exitCode === REMOTE_HC_FAILED) {
    if (/password is required|not allowed|not permitted|may not run sudo/i.test(err)) {
      return { ok: false, reason: `this uid has no passwordless sudo to run screen as '${runAsUid}' (the "(${runAsUid}) NOPASSWD: screen" grant). ` +
        `Read cross-uid screens through crew-service instead: the crew-fleet MCP's crew_agent_read.` };
    }
    if (/No screen session found/i.test(err)) return { ok: false, reason: `no screen session '${name}' under uid '${runAsUid}'` };
    return { ok: false, reason: `screen hardcopy as '${runAsUid}' failed` };
  }
  if (r.exitCode === REMOTE_HC_EMPTY) return { ok: false, reason: `screen as '${runAsUid}' wrote an empty hardcopy of '${name}' (the write was refused or has not landed yet), not a blank screen` };
  if (r.exitCode === REMOTE_CAT_FAILED) return { ok: false, reason: `the hardcopy of '${name}' could not be read back (neither cat nor sudo -n cat)` };
  if (r.exitCode === 255) return { ok: false, reason: `ssh to the target failed` };
  return { ok: false, reason: `remote read exited ${r.exitCode}` };
}

/** Read the screen buffer of a remote session (hardcopy + cat in one round-trip). Throws when it could not look. */
export async function readRemoteOutput(name: string, t: RemoteTarget): Promise<string> {
  // The CALLER creates the file (in its own mktemp -d dir) mode 0622 and screen, running as the target uid, writes into it. So the file
  // stays the caller's: the caller reads it as owner and can delete it, and no third uid (nor the target) can read it.
  // ⛔ WHY (Brioche 726755, 2026-10-16): screen used to CREATE the file as the target uid; the caller's `rm -f` then
  // failed in sticky /tmp, silenced by 2>/dev/null, and 127 world-readable hardcopies piled up across 4 uids.
  // A failed delete is reported on stderr, never silenced.
  // ⛔ WHY the private DIRECTORY and mode 0622 (EC2 Ubuntu, 2026-12-18): screen (target uid) failed to write the
  // hardcopy SILENTLY (-X still exits 0), cat read 0 bytes, every cross-uid read came back "" — and
  // autoConfirmDevChannel, seeing no "Enter to confirm", never pressed Enter: every EC2 claude lane sat at the
  // dev-channel prompt until someone sent Enter by hand (eng-7313 lost 8.5 min). TWO causes, each sufficient:
  //  1. fs.protected_regular=2 (Ubuntu default): the kernel refuses an O_CREAT open, by a uid that is neither file
  //     owner nor dir owner, of a file in a sticky world-writable dir (/tmp). Fixed by a caller-owned 0711 dir: not
  //     sticky; others can traverse it but not list it. (Measured: 0622 in /tmp itself still reads 0 bytes.)
  //  2. On Linux a new file takes the CALLER's primary group (agiterra) and the target uid is in it, so the file's
  //     GROUP bits apply, not "other": 0602 gave it no write. (macOS gives a /tmp file the dir's group, wheel, so
  //     it never showed there.) 0622: write-only to group and others, still readable by the caller alone.
  // A 0-byte read is a failed write, never a blank screen (a live screen's hardcopy always has rows), so it exits
  // with its own code instead of returning "".
  const tmpl = `/tmp/screen-hc-${name}.XXXXXX`;
  const r = await sshRunStatus(
    t,
    `dir=$(mktemp -d ${tmpl}) && chmod 711 "$dir" && tmp="$dir/hc" && : > "$tmp" && chmod 622 "$tmp" || exit ${REMOTE_CAT_FAILED}; ` +
      `hc=$(${remoteScreen(t)} -S ${name} -X hardcopy "$tmp" 2>&1) || { printf '%s\\n' "$hc" >&2; rm -rf "$dir"; exit ${REMOTE_HC_FAILED}; }; ` +
      `sleep 0.3; [ -s "$tmp" ] || { sleep 0.7; [ -s "$tmp" ]; } || { rm -rf "$dir"; exit ${REMOTE_HC_EMPTY}; }; ` +
      `cat "$tmp" 2>/dev/null || { rm -rf "$dir"; exit ${REMOTE_CAT_FAILED}; }; ` +
      `rm -rf "$dir" || printf 'screen-hc: could not delete %s\\n' "$dir" >&2; exit 0`,
  );
  const read = classifyRemoteRead(r, name, t.runAsUid);
  if (!read.ok) throw new Error(`cannot read screen '${name}': ${read.reason}`);
  return read.text;
}

/**
 * Receive-path witness for the boot gate: is the wire CHANNEL plugin (loaded via
 * --dangerously-load-development-channels) running for this screen session?
 *
 * A loaded channel is a live `bun run --cwd .../cache/agiterra/wire/<ver>`
 * process on the session's tty. The tty is the discriminator — the plugin's argv
 * carries no agent tag, but every screen session owns exactly one pts and the
 * plugin runs on it (verified 2026-08-04: cavallucci's claude on ttys013 with
 * the wire plugin alive on ttys013 while the banner check reported the channel
 * absent). The trailing slash in "cache/agiterra/wire/" is load-bearing: it
 * excludes the wire-ipc plugin (cache/agiterra/wire-ipc/), which is the SEND
 * half and proves nothing about receive.
 *
 * Reads only the process table (world-readable argv), so no sudo locally;
 * remote targets go through sshRun like every other cross-machine probe.
 */
export async function channelPluginAlive(name: string, t?: RemoteTarget): Promise<boolean> {
  const script = [
    // Trailing space after the name: guards prefix collisions (a session named
    // "wire-x" must not match "wire-x2"); screen argv always continues past -dmS <name>.
    `spid=$(pgrep -f "SCREEN.*-dmS ${name} " | head -1)`,
    `[ -n "$spid" ] || exit 1`,
    `c=$(pgrep -P "$spid" | head -1)`,
    `[ -n "$c" ] || exit 1`,
    `tty=$(ps -o tty= -p "$c" | tr -d " ")`,
    `[ -n "$tty" ] && [ "$tty" != "??" ] || exit 1`,
    `ps -Ao tty=,args= | awk -v t="$tty" '$1==t' | grep -qF "cache/agiterra/wire/"`,
  ].join("; ");
  if (t) {
    const out = await sshRun(t, `(${script}) && echo CHANNEL-ALIVE`);
    return out.includes("CHANNEL-ALIVE");
  }
  const r = await $`/bin/sh -c ${script}`.quiet().nothrow();
  return r.exitCode === 0;
}

/**
 * KERN_PROCARGS2 reader: prints each argv element of pid $1 base64-encoded, one per line. The real VECTOR, not ps's
 * space-joined line: `ps -o args` flattens argv, so a prompt or --append-system-prompt value that CONTAINS
 * "--effort read," became a flag (eng60-4570 2026-10-02: effort 'read,' from prose at byte 2075, real flag at 927).
 * Non-root sysctl reads only same-uid processes (ps is setuid root), so the script runs it as the process's own uid.
 */
const PROCARGS_PY = [
  "import base64,ctypes,ctypes.util,struct,sys",
  "libc=ctypes.CDLL(ctypes.util.find_library('c'),use_errno=True)",
  "mib=(ctypes.c_int*3)(1,49,int(sys.argv[1]))",
  "n=ctypes.c_size_t(0)",
  "assert libc.sysctl(mib,3,None,ctypes.byref(n),None,0)==0",
  "b=ctypes.create_string_buffer(n.value)",
  "assert libc.sysctl(mib,3,b,ctypes.byref(n),None,0)==0",
  "r=b.raw[:n.value];argc=struct.unpack('i',r[:4])[0];r=r[4:]",
  "r=r[r.index(b'\\0'):].lstrip(b'\\0')",
  "a=r.split(b'\\0')[:argc]",
  "assert len(a)==argc",
  "print('\\n'.join(base64.b64encode(x).decode() for x in a))",
].join("\n");

/** Decode PROCARGS_PY's output. Pure (tests). */
export function decodeArgvLines(out: string): string[] | null {
  // An empty argument is an empty line and keeps its slot: dropping it would shift every later value by one.
  const body = out.replace(/\r/g, "").replace(/\n$/, "");
  if (body === "") return null;
  const lines = body.split("\n");
  if (!lines.every((l) => /^[A-Za-z0-9+/]*={0,2}$/.test(l))) return null;
  return lines.map((l) => Buffer.from(l, "base64").toString("utf8"));
}

/**
 * Read the ACTING argv of the claude process inside a screen session — the
 * asked-vs-got read-back's "got" side (AGI-78). Same tty-anchored discovery as
 * channelPluginAlive; returns the argv VECTOR of the claude process on the
 * session's tty (one element per argument, so free text inside an argument can
 * never read as a flag), or null when no such process is visible or its argv
 * cannot be read (a fact about the PROBE or timing, never evidence the process
 * is absent).
 */
export async function sessionClaudeArgv(name: string, t?: RemoteTarget): Promise<string[] | null> {
  const py = Buffer.from(PROCARGS_PY).toString("base64");
  const script = [
    `spid=$(pgrep -f "SCREEN.*-dmS ${name} " | head -1)`,
    `[ -n "$spid" ] || exit 1`,
    `c=$(pgrep -P "$spid" | head -1)`,
    `[ -n "$c" ] || exit 1`,
    `tty=$(ps -o tty= -p "$c" | tr -d " ")`,
    `[ -n "$tty" ] && [ "$tty" != "??" ] || exit 1`,
    `pid=$(ps -Ao pid=,tty=,args= | awk -v t="$tty" '$2==t { p=$1; $1=""; $2=""; sub(/^ +/, ""); if ($0 ~ /^(\\/[^ ]*\\/)?claude( |$)/) { print p; exit } }')`,
    `[ -n "$pid" ] || exit 1`,
    `u=$(ps -o uid= -p "$pid" | tr -d " ")`,
    `[ -n "$u" ] || exit 1`,
    `code=$(printf %s ${py} | base64 -d)`,
    // Same uid: read directly. Else as that uid (non-interactive sudo; a refusal is exit != 0 -> null, never a guess).
    `if [ "$u" = "$(id -u)" ]; then /usr/bin/python3 -c "$code" "$pid"; else sudo -n -u "#$u" /usr/bin/python3 -c "$code" "$pid"; fi`,
  ].join("; ");
  let out: string;
  if (t) {
    const r = await sshRunStatus(t, script);
    if (r.exitCode !== 0) return null;
    out = r.stdout;
  } else {
    const r = await $`/bin/sh -c ${script}`.quiet().nothrow();
    if (r.exitCode !== 0) return null;
    out = r.stdout.toString();
  }
  return decodeArgvLines(out);
}

/** Send keystrokes to a remote session (e.g. the dev-channel confirm CR). */
export async function sendRemoteKeys(name: string, text: string, t: RemoteTarget): Promise<void> {
  // base64 the payload so CRs / metachars survive the SSH + sudo + screen hop.
  // Chunked like the local path: `screen -X stuff` silently drops the WHOLE payload past ~750
  // bytes (measured 2026-09-02 on homebrew screen as _ephemeral: 700 lands, 800 lands nothing,
  // exit 0). A 1000-char agent_send through this path returned landed:false with nothing typed
  // (Brioche 595941). STUFF_CHUNK (256) is well under the cap; a short settle keeps order.
  for (let i = 0; i < text.length; i += STUFF_CHUNK) {
    const b64 = Buffer.from(text.slice(i, i + STUFF_CHUNK)).toString("base64");
    // Same silent-failure class as the old read: a refused sudo typed NOTHING and returned normally. Say so.
    const r = await sshRunStatus(
      t,
      `hc=$(${remoteScreen(t)} -S ${name} -X stuff "$(printf %s ${b64} | base64 -d)" 2>&1) || { printf '%s\\n' "$hc" >&2; exit ${REMOTE_HC_FAILED}; }`,
    );
    if (r.exitCode !== 0) {
      const read = classifyRemoteRead(r, name, t.runAsUid);
      throw new Error(`cannot send to screen '${name}': ${read.ok ? `exit ${r.exitCode}` : read.reason.replace("screen hardcopy", "screen stuff")}`);
    }
    if (i + STUFF_CHUNK < text.length) await new Promise((r) => setTimeout(r, 30));
  }
}

/**
 * List all screen sessions.
 */
export async function listSessions(): Promise<ScreenSession[]> {
  try {
    const result = await $`${SCREEN} -ls`.quiet().nothrow();
    return parseScreenList(result.stdout.toString());
  } catch {
    return [];
  }
}

/**
 * Parse `screen -ls` output. Exported for tests — the state field used to be
 * silently discarded here, which is how dead sockets counted as live sessions.
 */
export function parseScreenList(output: string): ScreenSession[] {
  const sessions: ScreenSession[] = [];
  for (const line of output.split("\n")) {
    // Format: "	12345.name	(Detached)" or "(Attached)" or "(Remote or dead)"
    const match = line.match(/^\t(\d+)\.(\S+)\t\s*(?:\(([^)]*)\))?/);
    if (match) {
      sessions.push({ name: match[2], pid: parseInt(match[1]), state: match[3] });
    }
  }
  return sessions;
}

/**
 * Every LIVE session named EXACTLY `name`: state not "dead", pid alive (EPERM counts — another uid's process).
 *
 * ⛔ 2026-09-24 (Brioche's kx sidecar ran twice for days): screen keeps "(Remote or dead)" sockets under the SAME
 * name as the live session. getSessionPid used `find()` — the FIRST name match — so whenever a dead socket sorted
 * first the answer was a corpse's pid, and every caller built on it (isAlive, killSession, stopAgent) acted on the
 * wrong session. A question about a NAME has to look at every session carrying it. Pure, for tests.
 */
export function liveSessions(
  sessions: ScreenSession[],
  name: string,
  alive: (pid: number) => boolean = pidLooksAlive,
): ScreenSession[] {
  return sessions.filter(
    (s) =>
      s.name === name &&
      !(s.state && /dead/i.test(s.state)) &&
      Number.isFinite(s.pid) &&
      s.pid > 0 &&
      alive(s.pid),
  );
}

/**
 * Get PID of a LIVE session with exactly this name, or null if none is live. With duplicates (two live sessions
 * sharing a name) the first live one is returned: "is it running" must answer YES, or a caller launches a third.
 */
export async function getSessionPid(name: string): Promise<number | null> {
  return liveSessions(await listSessions(), name)[0]?.pid ?? null;
}

/**
 * Poll for a screen session's PID until it appears or the deadline elapses.
 * `screen -dmS` returns before the forked session is necessarily listed by
 * `screen -ls`; a single immediate getSessionPid() loses that race and reports
 * a healthy spawn as failed (kouign/palmier, 2026-06-30). Returns the PID once
 * the session shows up, or null if it never does within `timeoutMs`.
 */
export async function pollSessionPid(name: string, timeoutMs = 5000): Promise<number | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const pid = await getSessionPid(name);
    if (pid !== null) return pid;
    if (Date.now() >= deadline) return null;
    await new Promise((r) => setTimeout(r, 200));
  }
}

/**
 * Check whether a screen session is currently attached to a terminal.
 * Returns false for detached-but-alive sessions and for sessions that
 * don't exist. Used by registerAgent to avoid auto-linking a headless
 * agent to a pane — a detached screen has no iTerm session of its own
 * and any ITERM_SESSION_ID env it sees is inherited from whoever ran
 * `screen -dmS`, not where it's actually displayed.
 */
export async function isAttached(name: string): Promise<boolean> {
  try {
    const result = await $`${SCREEN} -ls`.quiet().nothrow();
    const output = result.stdout.toString();
    for (const line of output.split("\n")) {
      const match = line.match(/^\t(\d+)\.(\S+)\t.*\((Attached|Detached)\)/);
      if (match && match[2] === name) {
        return match[3] === "Attached";
      }
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Check if a screen session is alive.
 */
export async function isAlive(name: string): Promise<boolean> {
  const pid = await getSessionPid(name);
  if (pid === null) return false;

  // A SOCKET IS NOT A SESSION. `screen -ls` lists dead sockets as
  // "(Remote or dead)" and listSessions used to DISCARD the state field, so any
  // leftover socket counted as alive. Measured 2026-07-31: 17 of 24 roster rows
  // reported screen_alive with no live session, and the ED nearly double-staffed
  // a ticket because a corpse still claimed it.
  //
  // The state label alone is NOT a safe discriminator -- "Remote or dead" is
  // ambiguous by its own wording, and this repo fails OPEN on ambiguity because
  // the opposite error (AGI-69) reported a LIVE agent as dead. The PID is
  // unambiguous: no such process is PROVABLE death.
  return pidLooksAlive(pid);
}

/**
 * Signal-0 probe. Exported for tests. EPERM means the process EXISTS but
 * belongs to another uid -- these screens are owned by _ephemeral while callers
 * may run as another user. That is ALIVE; treating it as dead would resurrect
 * exactly the AGI-69 harm. ESRCH is provable death. Anything else is
 * inconclusive -> fail OPEN, per the repo standing rule.
 */
export function pidLooksAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    if (e?.code === "EPERM") return true;
    if (e?.code === "ESRCH") return false;
    return true;
  }
}

/**
 * Detach a screen session via the control socket.
 * Works even from inside the session itself.
 */
export async function detachSession(name: string): Promise<void> {
  await $`${SCREEN} -S ${name} -X detach`.quiet().nothrow();
}

/**
 * Send keystrokes to a screen session (works even when detached).
 *
 * If the text ends in `\r` or `\n` (and has a prefix), the call is split
 * into two `stuff` invocations with a brief settle delay between:
 *
 *   1. stuff prefix    — types the visible text
 *   2. sleep ~100ms    — lets the receiving REPL settle
 *   3. stuff submit    — fires the Enter key
 *
 * Why: when screen stuffs `"text\r"` in a single event, the receiving
 * application sometimes sees the CR before the prefix has fully landed
 * in its input buffer. The lingering CR then has to be cleared by the
 * caller with a manual backspace + retry. Splitting into two events
 * with a settle gap mirrors what a human types and avoids the
 * race entirely.
 *
 * Affects CC slash commands (e.g. `/exit\r`), codex REPL submissions,
 * and any agent_send/pane_send caller that appends a submit key.
 * (orchestrator.closeAgent already does this manually; auto-splitting
 * here means callers no longer have to remember to.)
 */
// `screen -X stuff` has a ~1KB per-command cap; a larger payload fails with
// "Total length of the command to send too large" and lands NOTHING (found
// 2026-06-02 relaying a 1.2KB engineer steer). Chunk into sub-cap pieces; the
// bytes concatenate in the receiver's input buffer, so even multibyte chars
// split across a boundary reassemble correctly. 256 chars ≈ ≤768 bytes worst
// case (3-byte UTF-8), comfortably under the cap.
const STUFF_CHUNK = 256;
async function stuffChunked(name: string, s: string): Promise<void> {
  if (s.length === 0) return;
  for (let i = 0; i < s.length; i += STUFF_CHUNK) {
    await $`${SCREEN} -S ${name} -X stuff ${s.slice(i, i + STUFF_CHUNK)}`.quiet();
    if (i + STUFF_CHUNK < s.length) await new Promise((r) => setTimeout(r, 30));
  }
}

export async function sendKeys(name: string, text: string): Promise<void> {
  if (text.length > 1) {
    const last = text[text.length - 1];
    if (last === "\r" || last === "\n") {
      const prefix = text.slice(0, -1);
      await stuffChunked(name, prefix);
      await new Promise((r) => setTimeout(r, 100));
      await $`${SCREEN} -S ${name} -X stuff ${last}`.quiet();
      return;
    }
  }
  await stuffChunked(name, text);
}

/**
 * Read the current screen buffer contents.
 */
export async function readOutput(name: string): Promise<string> {
  const tmpFile = `/tmp/screen-hardcopy-${name}-${Date.now()}`;
  try {
    await $`${SCREEN} -S ${name} -X hardcopy ${tmpFile}`.quiet();
    // `screen -X hardcopy` is ASYNC: the -X command is queued to the screen
    // server and returns before the server has written the file. Reading
    // immediately races the write → intermittent ENOENT, or a truncated
    // mid-write frame. Poll until the file exists AND its size has settled
    // across two consecutive stats (or a 2s deadline). This is the fix for
    // agent_read's ENOENT + partial-frame reads (Brioche 2026-06-02).
    const deadline = Date.now() + 2000;
    let prev = -1;
    while (Date.now() < deadline) {
      let size: number;
      try {
        size = statSync(tmpFile).size;
      } catch {
        // Not written yet (ENOENT) — keep polling.
        await new Promise((r) => setTimeout(r, 25));
        continue;
      }
      if (size === prev) break; // file exists and size has stabilized
      prev = size;
      await new Promise((r) => setTimeout(r, 25));
    }
    const content = await Bun.file(tmpFile).text();
    await $`rm -f ${tmpFile}`.quiet();
    return content.trimEnd();
  } catch (e) {
    throw new Error(`failed to read screen output for '${name}': ${e}`);
  }
}

/**
 * Kill a screen session and all its child processes.
 * Screen's quit only sends SIGHUP which some processes ignore (e.g. Codex).
 */
export async function killSession(name: string): Promise<number> {
  // ⛔ EXACT pid.name ONLY. A bare `screen -S <name> -X quit` PREFIX-selects the unique session whose name STARTS with
  // <name> when none is named exactly <name> — on 2026-09-23 that killed the live successor lane
  // wire-eng-3927-oracle-api-2 during the reap of wire-eng-3927-oracle-api. With no live exact-name session there is
  // nothing to quit, so nothing is sent. Duplicates (same name, two live sessions) are ALL this agent's: quit each.
  let survivors = 0;
  for (const s of liveSessions(await listSessions(), name)) {
    survivors += await reapTree(s.pid, "", async (cmd) => {
      const r = await $`/bin/sh -c ${cmd}`.quiet().nothrow();
      return r.stdout.toString();
    });
    await $`${SCREEN} -S ${`${s.pid}.${name}`} -X quit`.quiet().nothrow();
  }
  return survivors;
}

/**
 * Gracefully terminate a local agent process group via SIGTERM. Does not quit
 * the screen wrapper; callers should follow with killSession once the tree is
 * confirmed dead or escalation is required.
 */
export async function terminateSessionTree(name: string, timeoutMs = 10_000): Promise<number> {
  const pid = await getSessionPid(name);
  if (!pid) return 0;
  return terminateTree(pid, "", timeoutMs, async (cmd) => {
    const r = await $`/bin/sh -c ${cmd}`.quiet().nothrow();
    return r.stdout.toString();
  });
}
