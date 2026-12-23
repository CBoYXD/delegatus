import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { atomicWriteText } from "@/lib/agent/artifacts";
import { statePath } from "@/lib/configDir";

/*
 * Which login a Codex home is signed in with, for the daily estimate
 * (docs/design/activity-token-usage.md §4 rule 12). Only digests leave this
 * module: they are compared in this process and kept in one private state file,
 * and never reach an answer or a log.
 */

export interface CodexLogin {
  /** Equal for two homes of one user in one account; null when the file does not name both. */
  login: string | null;
  /** Changes when another login replaces this one, and not when a named login's tokens are renewed. */
  generation: string;
}

const row = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown): string | null => typeof value === "string" && value.length > 0 ? value : null;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function claims(token: unknown): Record<string, unknown> {
  try { return row(JSON.parse(Buffer.from(String(token).split(".")[1] ?? "", "base64url").toString("utf8"))); }
  catch { return {}; }
}

/** Reads the home's `auth.json`; a file that cannot be read is one generation of its own. */
export function codexLogin(home: string): CodexLogin {
  let content: string;
  try { content = fs.readFileSync(path.join(home, "auth.json"), "utf8"); }
  catch { return { login: null, generation: "unreadable" }; }
  let auth: Record<string, unknown> = {};
  try { auth = row(JSON.parse(content)); } catch { /* A file that is not JSON names nobody. */ }
  const tokens = row(auth.tokens), identity = claims(tokens.id_token);
  const provider = row(identity["https://api.openai.com/auth"]);
  const account = text(tokens.account_id) ?? text(provider.chatgpt_account_id);
  // One workspace account holds several users, so the account alone does not name a login.
  const user = text(provider.chatgpt_user_id) ?? text(identity.sub);
  const login = account && user ? digest([account, user]) : null;
  return { login, generation: login ?? digest(content) };
}

/** Per account key: the login last seen, and when it replaced another one (null when none was seen before it). */
export type CodexLoginHistory = Record<string, { generation: string; since: number | null }>;

const historyFile = () => statePath("activity", "codex-logins.json");

export function readCodexLoginHistory(): CodexLoginHistory {
  const history: CodexLoginHistory = {};
  try {
    for (const [key, value] of Object.entries(row(JSON.parse(fs.readFileSync(historyFile(), "utf8"))))) {
      const { generation, since } = row(value);
      if (typeof generation === "string" && (since === null || Number.isFinite(since))) history[key] = { generation, since: since as number | null };
    }
  } catch { /* Missing or broken: the logins seen now are the first ones. */ }
  return history;
}

export function writeCodexLoginHistory(history: CodexLoginHistory): void {
  fs.mkdirSync(path.dirname(historyFile()), { recursive: true });
  atomicWriteText(historyFile(), JSON.stringify(history));
  fs.chmodSync(historyFile(), 0o600);
}
