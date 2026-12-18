// Real-process test for the reap snippets: a runtime child that detached into its own session
// (setsid) must be reaped and counted. Baguette 1047271: a detached codex app-server and its
// playwright-mcp outlived agent_stop because only the screen child's process group was signalled.
import { afterEach, expect, test } from "bun:test";
import { $ } from "bun";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reapTreeSnippet, shWrap, terminateTreeSnippet } from "./screen";

const spawned: number[] = [];
afterEach(() => {
  for (const p of spawned.splice(0)) { try { process.kill(p, "SIGKILL"); } catch {} }
});

// Stand-in for screen: TOP (the "screen pid") forks WIN, which starts its own session like a screen
// window. WIN starts SAME (same group) and DET, which calls setsid again: the detached app-server.
const TREE_PY = `
import os, sys, time
out = sys.argv[1]
win = os.fork()
if win == 0:
    os.setsid()
    same = os.fork()
    if same == 0:
        time.sleep(600); os._exit(0)
    det = os.fork()
    if det == 0:
        os.setsid()
        # ignore TERM like a runtime that does not exit on it, so KILL is needed
        import signal; signal.signal(signal.SIGTERM, signal.SIG_IGN)
        time.sleep(600); os._exit(0)
    open(out, "w").write("%d %d %d" % (os.getpid(), same, det))
    time.sleep(600); os._exit(0)
time.sleep(600)
`;

async function makeTree(): Promise<{ top: number; win: number; same: number; det: number }> {
  const dir = mkdtempSync(join(tmpdir(), "crew-reap-"));
  const out = join(dir, "pids");
  const proc = Bun.spawn(["python3", "-c", TREE_PY, out], { stdout: "ignore", stderr: "ignore" });
  spawned.push(proc.pid);
  for (let i = 0; i < 50 && !existsSync(out); i++) await Bun.sleep(100);
  const [win, same, det] = readFileSync(out, "utf8").trim().split(" ").map(Number);
  spawned.push(win, same, det);
  return { top: proc.pid, win, same, det };
}

function alive(pid: number): boolean {
  const r = Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)]);
  const st = r.stdout.toString().trim();
  return st !== "" && !st.startsWith("Z");
}

async function runSh(cmd: string): Promise<string> {
  return (await $`/bin/sh -c ${cmd}`.quiet().nothrow()).stdout.toString();
}

test("reap kills a setsid-detached descendant and reports SURV=0", async () => {
  const t = await makeTree();
  expect(alive(t.det)).toBe(true);
  const out = await runSh(shWrap(reapTreeSnippet(t.top, "")));
  expect(out).toContain("SURV=0");
  expect(alive(t.win)).toBe(false);
  expect(alive(t.same)).toBe(false);
  expect(alive(t.det)).toBe(false);
}, 20_000);

test("terminate times out, kills the detached TERM-ignoring descendant itself, and still reports SURV for escalation", async () => {
  const t = await makeTree();
  const out = await runSh(shWrap(terminateTreeSnippet(t.top, "", 1000)));
  // After the window only DET was alive; the caller escalates on SURV>0.
  expect(out).toMatch(/SURV=1 UNREACH=\s*$/m);
  // DET left the group, so terminate killed it while its snapshot still named it.
  expect(alive(t.det)).toBe(false);
  expect(await runSh(shWrap(reapTreeSnippet(t.top, "")))).toContain("SURV=0");
}, 20_000);

// The cross-uid path prefixes the kill with `sudo -n -u X`, so the EXTERNAL kill binary runs, never
// the shell builtin. procps-ng 4.0.4 /usr/bin/kill (Ubuntu, EC2) returns 0 and signals NOTHING for
// `kill -TERM -<pgid>` without `--` (Baguette 1047319: rv-7309 "survived kill (4 live)"). The prefix
// "env" reproduces that path without sudo. Discriminating on Linux; macOS /bin/kill passes either way.
test("terminate via an external kill binary signals the group (procps needs --)", async () => {
  const t = await makeTree();
  const out = await runSh(shWrap(terminateTreeSnippet(t.top, "env", 1000)));
  expect(out).toMatch(/SURV=1 UNREACH=\s*$/m);
  expect(alive(t.win)).toBe(false);
  expect(alive(t.same)).toBe(false);
  expect(alive(t.det)).toBe(false);
}, 20_000);

test("every group kill in the snippets is `env kill -SIG -- -$g`", () => {
  for (const s of [reapTreeSnippet(1, "sudo -n -u x"), terminateTreeSnippet(1, "sudo -n -u x", 1000)]) {
    const kills = s.match(/kill [^;]*/g) ?? [];
    expect(kills.length).toBeGreaterThan(0);
    for (const k of kills) {
      if (k.includes('"$g"')) expect(k).toMatch(/^kill -(TERM|KILL) -- -"\$g"/);
    }
    expect(s).not.toMatch(/(^|[^v] )kill -/);
  }
});

test("shWrap survives single quotes in the snippet", async () => {
  expect(await runSh(shWrap(`echo 'a b'`))).toBe("a b\n");
});
