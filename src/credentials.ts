/**
 * Claude-subscription credential liveness — the fail-closed guard for
 * claude-code spawns (crew-service Phase 2, credential model).
 *
 * The fleet auths to Claude with a file credential at
 * `<home>/.claude/.credentials.json` (`claudeAiOauth.accessToken`). The
 * agiterra-credential-sync daemon fans a shared subscription credential —
 * refresh token stripped, access-token-only — into every identity home
 * (scripts/credential-sync.sh). If that credential is missing or expired, a
 * spawned claude-code agent 401-loops immediately: it burns a screen slot,
 * and for engineers spawned as `_ephemeral` it silently stalls the fleet
 * (nothing spawns; Slack/herald goes dark). So we check the credential BEFORE
 * spawning and FAIL CLOSED — surfacing an actionable "re-run credential-sync
 * / re-login the anchor" error instead of launching a doomed agent.
 *
 * Liveness fails CLOSED only on PROVABLE death, to avoid ever blocking a spawn
 * whose auth actually works:
 *   - No `.credentials.json` at all → dead (the fan never reached this home).
 *   - A `claudeAiOauth` block whose `accessToken` is expired AND that has no
 *     `refreshToken` → dead. This is precisely the access-token-only copy the
 *     fan distributes (refresh stripped so copies can't rotate) once it ages
 *     out — the exact cascade that 401-killed herald/_ephemeral.
 *   - A `refreshToken` present → LIVE even if the access token is expired on
 *     disk: claude-code self-refreshes (the full/anchor credential).
 *   - A credential file that exists but has NO `claudeAiOauth` block → LIVE:
 *     a different, non-fanned auth scheme is in use (e.g. a cockpit on console
 *     auth). We only guard the fleet's fanned-subscription model; we do not
 *     second-guess an auth scheme we don't manage.
 *   - A durable setup-token at `<home>/.claude-oauth-token` → LIVE regardless
 *     of `.credentials.json`: the home's `.zshenv` exports it as
 *     `CLAUDE_CODE_OAUTH_TOKEN` (provisioned together — see
 *     reference-spawn-host-provisioning), which claude-code prefers over the
 *     file credential. Setup-tokens are long-lived and non-rotating, so an
 *     expired fanned copy next to one is NOT provable death — it's the exact
 *     false-negative that forced `CREW_SKIP_CRED_CHECK=1` on the laptop host.
 *
 * Escape hatch: `CREW_SKIP_CRED_CHECK` bypasses the guard entirely — a guard
 * must never permanently brick fleet spawns.
 */

import { readFileSync } from "fs";
import { join } from "path";
import { sshRun, type RemoteTarget } from "./screen.js";

/** Single-quote a word for the remote shell. */
const shq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * The shell command that reads a file in the target's home AS ITS OWNER (`sudo -n -u <runAsUid>`), never as root.
 * Root was wrong twice over: a least-privileged service uid (EC2 crewsvc may sudo only AS _ephemeral) gets
 * "a password is required", the empty output reads as "missing", and every claude-code spawn is refused
 * (EC2 12-18, Baguette 1047138). And a root read of a path the lane uid controls is a root read oracle: the
 * lane plants a symlink and the service reads any root-only file. Exported for tests.
 */
export function ownerReadCommand(t: RemoteTarget, path: string): string {
  if (!t.runAsUid) throw new Error("crew: a credential read needs runAsUid (the home owner); none given");
  return `sudo -n -u ${shq(t.runAsUid)} cat ${shq(path)} 2>/dev/null`;
}

/**
 * Where a claude-code agent will read its subscription credential. `account`
 * (spawn env CLAUDE_ACCOUNT=<slot>) points at the fan's per-slot copy
 * `~/.claude/accounts/<slot>.credentials.json` instead of the home's main copy —
 * the file the config-dir snippet will actually link the lane to.
 */
export type CredentialTarget =
  | { kind: "local"; home: string; account?: string }
  | { kind: "remote"; target: RemoteTarget; account?: string };

/** Relative path (under <home>) of the credential file a target reads. */
function credentialRel(account: string | undefined): string {
  if (account !== undefined && account !== "") {
    if (!/^[a-z0-9-]+$/.test(account)) throw new Error(`crew: CLAUDE_ACCOUNT '${account}' is not a slot name (a-z0-9-)`);
    return `.claude/accounts/${account}.credentials.json`;
  }
  return ".claude/.credentials.json";
}

export type CredentialStatus = { live: true } | { live: false; reason: string };

/**
 * Pure liveness verdict from raw `.credentials.json` content. Fails closed only
 * on provable death (see the module header for the full rule). Exported for
 * unit tests. `expiresAt` is epoch MILLISECONDS (as credential-sync.sh writes).
 */
export function credentialStatus(
  content: string | null,
  now: number = Date.now(),
): CredentialStatus {
  if (content == null || content.trim() === "") {
    return { live: false, reason: "missing (no .credentials.json)" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return { live: false, reason: "unparseable (.credentials.json is not valid JSON)" };
  }
  const oauth = (parsed as { claudeAiOauth?: unknown })?.claudeAiOauth;
  // No subscription block → a non-fanned auth scheme (e.g. a cockpit on console
  // auth). Not the model we guard; don't block a spawn we can't prove is broken.
  if (oauth == null || typeof oauth !== "object") {
    return { live: true };
  }
  const { accessToken, refreshToken, expiresAt } = oauth as {
    accessToken?: unknown;
    refreshToken?: unknown;
    expiresAt?: unknown;
  };
  const hasAccess = typeof accessToken === "string" && accessToken !== "";
  const hasRefresh = typeof refreshToken === "string" && refreshToken !== "";
  if (!hasAccess && !hasRefresh) {
    return { live: false, reason: "claudeAiOauth present but has neither accessToken nor refreshToken" };
  }
  // A refresh token means claude-code can self-refresh even past the access
  // token's expiry — the full/anchor credential recovers on its own.
  if (hasRefresh) {
    return { live: true };
  }
  // Access-token-only (refresh stripped by the fan): hard-dead once expired.
  const exp = typeof expiresAt === "number" ? expiresAt : 0;
  if (exp <= now) {
    const when = exp ? new Date(exp).toISOString() : "unknown";
    return {
      live: false,
      reason: `access-token-only credential expired (expiresAt=${when}) — re-run credential-sync`,
    };
  }
  return { live: true };
}

/** Absolute path to the credential file for a target (used in messages). */
export function credentialPath(target: CredentialTarget): string {
  const rel = credentialRel(target.account);
  return target.kind === "local"
    ? join(target.home, rel)
    : `/Users/${target.target.runAsUid}/${rel}`;
}

/** Absolute path to the durable setup-token for a target. */
export function setupTokenPath(target: CredentialTarget): string {
  return target.kind === "local"
    ? join(target.home, ".claude-oauth-token")
    : `/Users/${target.target.runAsUid}/.claude-oauth-token`;
}

/**
 * True when the target home holds a non-empty durable setup-token. The token
 * reaches claude-code as CLAUDE_CODE_OAUTH_TOKEN via the home's `.zshenv`
 * export (provisioned alongside the file), and takes precedence over
 * `.credentials.json` — so its presence makes the home's auth live no matter
 * what state the fanned copy is in.
 */
export async function hasSetupToken(target: CredentialTarget): Promise<boolean> {
  const path = setupTokenPath(target);
  if (target.kind === "local") {
    try {
      return readFileSync(path, "utf-8").trim() !== "";
    } catch {
      return false;
    }
  }
  const out = await sshRun(target.target, ownerReadCommand(target.target, path));
  return out.trim() !== "";
}

/** Read the credential file content, or null if absent/unreadable. */
export async function readCredential(target: CredentialTarget): Promise<string | null> {
  const path = credentialPath(target);
  if (target.kind === "local") {
    try {
      return readFileSync(path, "utf-8");
    } catch {
      return null;
    }
  }
  // Remote: the file is mode 600 owned by runAsUid; the SSH user holds NOPASSWD
  // sudo (same transport as the spawn itself). `2>/dev/null` + empty-string
  // fallback means an absent/unreadable file reads as null.
  const out = await sshRun(target.target, ownerReadCommand(target.target, path));
  return out.trim() === "" ? null : out;
}

/**
 * FAIL CLOSED: throw unless the target has a live Claude credential. No-op when
 * `CREW_SKIP_CRED_CHECK` is set. Call before spawning a claude-code agent.
 */
export async function assertClaudeCredentialLive(target: CredentialTarget): Promise<void> {
  if (process.env.CREW_SKIP_CRED_CHECK) return;
  const content = await readCredential(target);
  const status = credentialStatus(content);
  if (!status.live) {
    // A dead fanned credential is only provable death when no durable
    // setup-token backs the home (the token wins inside claude-code). A setup-token
    // does NOT rescue an explicit account choice: it would put the lane on the
    // token's account, not the one asked for.
    if (!target.account && (await hasSetupToken(target))) return;
    const acct = target.account ? ` (CLAUDE_ACCOUNT=${target.account})` : "";
    throw new Error(
      `crew: refusing to spawn claude-code — Claude credential${acct} ${status.reason} at ${credentialPath(target)}` +
        (target.account ? ". " : `, and no setup-token at ${setupTokenPath(target)}. `) +
        `Re-run agiterra-credential-sync (or re-login the anchor${target.account ? " for that slot" : ""}). Override with CREW_SKIP_CRED_CHECK=1.`,
    );
  }
}
