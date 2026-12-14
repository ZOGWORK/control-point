/**
 * Shared accounts with Control Scout (controlscout.org).
 *
 * Contract: control-scout docs/shared-accounts.md. Control Point owns one
 * small `accounts` table (migration 129), keyed by lower-cased email; its id
 * is the person's account id in both apps. Control Scout reads and writes it
 * through the internal API below, and "Continue with Control Point" hands a
 * signed-in Control Point visitor to Scout with a single-use code.
 *
 * Nothing here creates `members` rows or touches `verified_emails`,
 * `proven_passwords` or any password. The one write to membership is the
 * members/remove route below, which goes through Control Point's own
 * removal path (removeMembership in server.ts, the same soft remove as an
 * admin's DELETE /api/members/:id).
 *
 * Every route that returns `account` includes `workspaces`: one
 * `{ id, name, role }` per workspace (team) the email has an active
 * `members` row in (`is_active` 1 or NULL). `id` is `String(teams.id)`, stable
 * across renames; `name` is `teams.name`. `role` is "admin" when the row has
 * `account_type = 'admin'` or holds a role on that workspace whose
 * permissions include "*" or "manage_members" (Control Point's own admin
 * rule, as in countAdmins); otherwise "member". `controlPoint` is unchanged.
 *
 * Every `account` also carries `avatar: { id: string } | null`, the one
 * profile picture both apps show (migration 158 adds accounts.avatar_url):
 * accounts.avatar_url when it is a local `/api/files/N` whose stored file
 * exists (kind 'avatar', an image/png|jpeg|webp|gif mime) → id = "N";
 * otherwise the newest (highest N) such file among the email's ACTIVE
 * `members` rows; otherwise null. External http(s) URLs are ignored
 * (Control Point's own job downloads them). `id` changes whenever the
 * picture does, so Scout can cache by it.
 *
 * Profile picture (one per account; either app can set or remove it):
 *
 *   GET /internal/accounts/:id/avatar
 *     200 the image bytes, Content-Type the stored mime, X-Avatar-Id: <id>
 *     404 { error: "no_avatar" }   the account has no picture (or its bytes are gone)
 *     404 { error: "Not found" }   no such account
 *
 *   PUT /internal/accounts/:id/avatar
 *     raw body, Content-Type image/png | image/jpeg | image/webp, at most 512 KB
 *     (its own raw parser; the router's 16 kB JSON cap doesn't apply). The
 *     magic bytes must match the content type.
 *     200 { avatar: { id } }   stored as kind 'avatar' (no team; member = the
 *       account's first active members row, or none), then set account-wide.
 *     400 { error: "invalid_image" }   413 { error: "too_large" }
 *     404 { error: "Not found" }       no such account
 *
 *   DELETE /internal/accounts/:id/avatar
 *     200 { ok: true }   picture removed account-wide (also when there was none)
 *     404 { error: "Not found" }   no such account
 *
 *   Account-wide (setAccountAvatar, also used by Control Point's own
 *   POST /api/profile/avatar and PATCH /api/profile): writes
 *   accounts.avatar_url (when the email has an accounts row) and avatar_url on
 *   every active `members` row with that email, then deletes the previous
 *   stored file(s) only when they are kind 'avatar' and no members or
 *   accounts row still points at them.
 *
 * Workspace members (Control Scout's Settings → Workspace → Members):
 *
 *   GET /internal/workspaces/:workspaceId/members
 *     200 { workspace: { id, name }, members: [{ accountId, name, role }] }
 *       Everyone with an active `members` row on that team, one entry per
 *       email (rows without an email are listed on their own). `accountId`
 *       is the shared `accounts.id` for that email, or null when the person
 *       has never used Control Scout. `role` is "admin" | "member" by the
 *       rule above. Admins first, then by name.
 *     400 { error: "invalid_workspace" }   404 { error: "not_found" } (no such team)
 *
 *   POST /internal/workspaces/:workspaceId/members/remove
 *     body { accountId, actorAccountId }   (shared accounts.id values)
 *     Both ids resolve to emails, then to active `members` rows on that team.
 *     200 { ok: true }  the target's rows are removed with Control Point's
 *                       normal soft remove (is_active = 0, roles, sessions,
 *                       sticky notes and live sockets dropped; history kept).
 *     400 { error: "invalid_input" }  ids are not positive integers
 *     403 { error: "not_admin" }      the actor is not an admin of that workspace
 *     404 { error: "not_member" }     the target has no active row there
 *     409 { error: "last_admin" }     the target is the workspace's last admin
 *     Removing yourself is allowed unless you are the last admin. Each
 *     removal is logged ("[shared-accounts] member removed …", ids only):
 *     Control Point has no audit table, and Scout records its own audit. *
 * Bruno's power-rankings blurbs (Scout's weekly power rankings):
 *
 *   POST /internal/bruno/power-rankings
 *     body (fact packet; checked by validatePacket in server/brunoPowerRankings.ts):
 *       { season: 2000..2100, week: "YYYY-wWW", notes?: string (<= 200),
 *         teams: [1..25 of { team, name (<= 80), rank, priorRank | null,
 *           movement | null (places gained, negative = dropped), rating,
 *           ratingDelta | null, record: { wins, losses, ties } | null,
 *           opr | null, lastEvent: { name (<= 120), result | null (<= 80) } | null,
 *           notes?: string (<= 200) }] }
 *       Team numbers and ranks are unique. Unknown fields are dropped before
 *       the packet reaches the model. The router's 16 kB body cap applies, and the
 *       prompt built from the packet must fit Bruno's 16,000-character message cap
 *       (else 400 with field "packet_too_large": refused, never cut off).
 *     200 { intro, blurbs: [{ team, text }] }   strict JSON, blurbs in rank order.
 *       Blurbs are 1-2 sentences, <= 50 words; the intro is <= 80 words (or ""
 *       when Bruno overran it). A blurb that breaks a rule (unknown or repeated
 *       team, empty, too long) is left out, so `blurbs` may cover fewer teams
 *       than the packet: Scout fills the gaps with its own data-only template
 *       and fact-checks every blurb it does get.
 *     400 { error: "invalid_packet", field }   the packet failed validation
 *     429 { error: "rate_limited" }            over 10 calls in the last hour (Retry-After set)
 *     502 { error: "ai_failed" | "malformed_output" }   the model call failed, or its reply was not the JSON shape
 *     503 { error: "ai_unavailable" }          no AI provider is configured
 *     Bruno runs through aiChat (Gemini first, one Anthropic failover on quota,
 *     the usual timeouts) with web search off, and every call is logged in
 *     ai_usage as endpoint "power-rankings" under the system actor (member_id 0,
 *     no team), not a member.
 *
 * Bruno answering a Scout search question (from the facts Scout's own search found):
 *
 *   POST /internal/bruno/search-answer
 *     body: { question: string (1..200 once whitespace is folded),
 *             facts: string[] (1..40 lines, each 1..400, 8,000 in all) }
 *     200 { text: string | null, points: string[] }   Bruno's answer, written
 *       only from the facts: text is one sentence (<= 600 characters, plain
 *       text), points one short line per record behind it (0..6, each <= 200).
 *       text is null, points [], when the facts don't answer it. Scout drops
 *       any answer naming a number that isn't in the facts.
 *     Streamed (Accept: application/x-ndjson): 200 application/x-ndjson, one
 *       JSON object a line: { d: string } for each piece of the model's raw
 *       reply as it arrives (the agreed JSON, still being written), then
 *       exactly one { answer: { text, points } } (the 200 body above) or
 *       { error: "ai_failed" | "malformed_output" }. Same model call, prompt
 *       and limits; a call that fails before its first piece answers with
 *       the statuses below, unstreamed. Scout going away stops the call.
 *     400 { error: "invalid_packet", field }   no question, bad or too many facts
 *     429 { error: "rate_limited" }            over 600 calls in the last hour (Retry-After set)
 *     502 { error: "ai_failed" | "malformed_output" }
 *     503 { error: "ai_unavailable" }
 *     Same aiChat path as the power rankings (offline, system actor), logged
 *     in ai_usage as endpoint "search-answer".
 *
 * Bruno chatting in Discord through Scout's bot (a mention, or a reply to one of its answers):
 *
 *   POST /internal/bruno/discord-chat
 *     body: { message: string (1..2,000 once whitespace is folded),
 *             facts: string[] (0..120 lines, each 1..600, 40,000 in all): what Scout's search found,
 *             history?: [{ role: "user" | "bruno", text (1..4,000) }] (0..12, oldest first): the reply chain before it }
 *     200 { text: string, search: boolean }   Bruno's chat reply (as long as the ask needs, line breaks and
 *       Discord's "- " / "1." / **bold** kept, <= 3,800 characters), written from the facts and history only
 *       where it names records, every number labelled with its season; it may end with "LOOKUP: <search>" lines
 *       (Scout runs them and asks again). search is true when the facts answer the message.
 *       Scout drops any reply naming a number that isn't in the facts, message or history.
 *     400 { error: "invalid_packet", field }   no message, bad facts or history
 *     429 { error: "rate_limited" }            over 6,000 calls in the last hour (Retry-After set)
 *     502 { error: "ai_failed" | "malformed_output" }
 *     503 { error: "ai_unavailable" }
 *     Same aiChat path (offline, system actor), logged in ai_usage as endpoint "discord-chat".
 *
 * One step of Scout's Discord agent (Scout runs the loop and the tools beside its data; this is the model call):
 *
 *   POST /internal/bruno/agent-step   (server/brunoDiscordAgent.ts)
 *     body: { system: string (1..40,000),
 *             messages: [{ role: "user" | "assistant", content: string | block[] }] (1..80, user first and last,
 *               roles alternating): blocks are { type: "text", text }, { type: "image", source: { type: "url",
 *               url } } (a Discord attachment link) or { type: "image", source: { type: "base64", media_type,
 *               data } } (a picture's own bytes, e.g. a scanned PDF's page), user only, 4 in all and 1,050,000
 *               base64 characters together, { type: "tool_use", id, name, input }
 *               (assistant only, a tool in `tools`) and { type: "tool_result", tool_use_id, content: string,
 *               is_error? } (user only, answering every call of the turn before it),
 *             tools: [{ name: /^[a-z][a-z0-9_]{0,39}$/, description, input_schema: { type: "object", … } }] (0..40),
 *             maxTokens?: 64..4,096 (2,000), effort?: "low" | "medium" | "high" ("medium") }
 *       1,600,000 characters of JSON in all.
 *     200 { content: ({ type: "text", text } | { type: "tool_use", id, name, input })[], stopReason, model,
 *           usage: { inputTokens, outputTokens, cacheReadTokens } }   the model's next turn; Scout runs its tool
 *       calls and asks again, or posts the text.
 *     400 { error: "invalid_packet", field }
 *     429 { error: "rate_limited" }            over 20,000 steps in the last hour, or Anthropic's own limit
 *     502 { error: "ai_failed" | "ai_refused" }
 *     503 { error: "ai_unavailable" }          no Anthropic key
 *     504 { error: "ai_timeout" }
 *     Anthropic only, the model set by BRUNO_AGENT_MODEL (claude-opus-5-5 by default), the system prompt and tools
 *     prompt-cached; logged in ai_usage as endpoint "discord-agent" under the system actor.
 *
 * Continue with Control Scout (Control Point's sign-in and Get Started; the reverse of the hand-off):
 *
 *   GET /api/auth/control-scout?intent=… (server.ts) binds a state to this browser (the usual
 *   cp_oauth_state cookie) and sends it to ${CONTROL_SCOUT_URL}/api/auth/control-point/vouch?state=….
 *   Scout signs its visitor in if needed, then vouches for them server to server:
 *
 *   POST /internal/signin/codes
 *     body { email, verifiedBy, state, displayName?, myTeam? }
 *       verifiedBy: how Scout proved the email ("scout-email-code" | "google" | "discord" | "github" |
 *       "control-point"); state: the one Control Point sent (16..128 of [A-Za-z0-9_-]);
 *       displayName: <= 100 characters; myTeam: the FTC team the person follows in Scout (1..999999).
 *     200 { code, expiresAt }   a single-use code (csv_…, 2-minute TTL, sha256-hashed at rest) bound
 *       to that state. The shared account is upserted as by accounts/resolve.
 *     400 { error: "invalid_email" | "invalid_verified_by" | "invalid_state" | "invalid_display_name" | "invalid_team" }
 *   Scout then sends the browser to /api/auth/control-scout/callback?code=…&state=… (or ?error=…&state=…
 *   when it can't vouch). Control Point redeems the code itself (redeemSigninCode), checks the state
 *   against the browser's cookie, and signs the person in by that email: one active workspace →
 *   straight in; several → they pick one; none → the usual team setup. Nothing in this module creates a
 *   session or a members row; server.ts does, through its normal sign-in paths.
 *
 * Env:
 *   CONTROL_SCOUT_INTERNAL_KEY  shared secret (32+ chars) Scout sends as
 *                               X-Internal-Key. Unset → /internal/* is 404.
 *   CONTROL_SCOUT_URL           Scout's origin (e.g. https://controlscout.org).
 *                               The hand-off only ever redirects there.
 *                               Unset → /api/auth/scout/start is 404.
 */
import crypto from "crypto";
import express from "express";
import { RateLimiter, clientIp, limit, normEmail } from "./rateLimit.js";
import { POWER_RANKINGS_SYSTEM, buildPowerRankingsPrompt, parsePowerRankingsOutput, validatePacket } from "./brunoPowerRankings.js";
import { SEARCH_ANSWER_SYSTEM, buildSearchAnswerPrompt, parseSearchAnswerOutput, validateAnswerPacket } from "./brunoSearchAnswer.js";
import { DISCORD_CHAT_SYSTEM, buildChatPrompt, parseChatOutput, validateChatPacket } from "./brunoDiscordChat.js";
import { AgentStepError, validateAgentPacket, type AgentPacket, type AgentStepAnswer } from "./brunoDiscordAgent.js";

export interface SharedAccountDeps {
  dbGet: (sql: string, ...args: any[]) => Promise<any>;
  dbAll: (sql: string, ...args: any[]) => Promise<any[]>;
  dbRun: (sql: string, ...args: any[]) => Promise<{ changes: number; lastInsertRowid: number }>;
  /** The signed-in visitor's email (any valid cp_session, teamless included), or null. */
  sessionEmail: (req: any) => Promise<string | null>;
  /** Control Point's countAdmins: active admins of a team, by the workspace admin rule. */
  countAdmins: (teamId: number) => Promise<number>;
  /** Control Point's one member removal path (the soft remove behind DELETE /api/members/:id). */
  removeMembership: (teamId: number, memberId: number) => Promise<void>;
  /**
   * One Bruno call for a system writing job (server.ts wires it to aiChat, offline, and logs
   * ai_usage under the system actor). Throws when the model call fails. Unset → the
   * power-rankings route answers 503. `onChunk`: stream the reply's text as it arrives (the search answer, when
   * Scout asks for it streamed); `signal`: stop the model call (Scout went away).
   */
  brunoWrite?: (job: { endpoint: string; system: string; user: string; maxTokens: number; onChunk?: (text: string) => void; signal?: AbortSignal }) => Promise<string>;
  /**
   * One step of Scout's Discord agent (server/brunoDiscordAgent.ts runAgentStep, logged in ai_usage as "discord-agent"
   * under the system actor). Throws an AgentStepError (its status is the route's). Unset → the agent-step route
   * answers 503. `signal`: Scout went away, so the model call stops.
   */
  brunoAgentStep?: (packet: AgentPacket, signal?: AbortSignal) => Promise<AgentStepAnswer>;
  /**
   * Control Point's stored_files helpers for profile pictures (server.ts wires them lazily: they're
   * declared after this module is built and only called per request). Unset → GET/PUT avatar
   * answer as if there were no picture / 503.
   */
  avatarFiles?: {
    /** Store an avatar (kind 'avatar', no team) and return its stored_files id. */
    store: (file: { memberId: number | null; mimeType: string; filename: string; buffer: Buffer }) => Promise<number>;
    /** The bytes of a stored file (R2 first, the database copy as fallback), or null when gone. */
    read: (id: number, r2Key: string | null, blobLen: number) => Promise<Buffer | null>;
    /** After its stored_files row was deleted: drop the file's R2 copy (best effort). */
    dropBytes: (id: number) => Promise<void>;
  };
  env?: Record<string, string | undefined>;
  now?: () => number;
}

export interface SharedAccount {
  id: number;
  email: string;
  displayName: string | null;
  createdAt: string;
  controlPoint: {
    member: boolean;
    teams: { teamNumber: number | null; name: string }[];
    /** FTC team numbers on the shortlist of the member's workspaces (each workspace's latest season), for Scout to merge in. */
    shortlist: number[];
  };
  /**
   * One entry per Control Point workspace (team) the email has an active
   * `members` row in, ordered by id. `id` is `teams.id` as a string (stable
   * across renames). `role` is "admin" when that membership is a workspace
   * admin by Control Point's own rule (see workspaceAdmin), else "member".
   */
  workspaces: SharedWorkspace[];
  /** The account's one profile picture (see the contract above), or null. `id` changes with the picture. */
  avatar: { id: string } | null;
}

/** Mimes a profile picture may be served as; any other stored type counts as no picture. */
export const AVATAR_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
/** Types Scout may upload (PUT /internal/accounts/:id/avatar). */
const AVATAR_UPLOAD_MIMES = new Set(["image/png", "image/jpeg", "image/webp"]);
export const MAX_AVATAR_BYTES = 512 * 1024;

/** The stored_files id behind a local `/api/files/N` URL, else null (external URLs, junk). */
export function localFileId(url: unknown): number | null {
  const m = /^\/api\/files\/([1-9]\d{0,14})$/.exec(typeof url === "string" ? url.trim() : "");
  return m ? Number(m[1]) : null;
}

/** Whether `buf` starts with the magic bytes of `mime` (png, jpeg, webp). */
export function imageMagicMatches(mime: string, buf: Buffer): boolean {
  if (mime === "image/png") return buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (mime === "image/jpeg") return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  if (mime === "image/webp") return buf.length >= 12 && buf.toString("latin1", 0, 4) === "RIFF" && buf.toString("latin1", 8, 12) === "WEBP";
  return false;
}

const cleanMime = (v: unknown) => String(v || "").toLowerCase().split(";")[0].trim();

export interface SharedWorkspace {
  id: string;
  name: string;
  role: "admin" | "member";
}

/** Permission keys that make a role a workspace admin (the same set Control Point's countAdmins uses). */
const ADMIN_PERMS = new Set(["*", "manage_members"]);

/** A roles.permissions JSON value → its string keys; anything malformed is no permissions. */
export function parsePermissions(json: unknown): string[] {
  try {
    const a = JSON.parse(typeof json === "string" && json ? json : "[]");
    return Array.isArray(a) ? a.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/**
 * Whether a membership is a workspace admin, by Control Point's existing
 * rule: `members.account_type = 'admin'` (the legacy flag, kept in sync by
 * syncAccountType), or a role on that workspace granting "*" or "manage_members".
 */
export function workspaceAdmin(accountType: unknown, rolePermissions: unknown[]): boolean {
  if (accountType === "admin") return true;
  return rolePermissions.some((p) => parsePermissions(p).some((k) => ADMIN_PERMS.has(k)));
}

/** Sign-in providers a Scout visitor can start with (Control Point runs the OAuth; Scout never sees provider tokens). */
export const SCOUT_VIA = ["google", "discord", "github"] as const;
export type ScoutVia = (typeof SCOUT_VIA)[number];
export const isScoutVia = (v: unknown): v is ScoutVia => typeof v === "string" && (SCOUT_VIA as readonly string[]).includes(v);
const MAX_SHORTLIST = 200;

/** Calls per hour to /internal/bruno/power-rankings (the weekly job plus a few owner regenerations). */
export const POWER_RANKINGS_RATE = { max: 10, windowMs: 60 * 60 * 1000 };
/** Calls per hour to /internal/bruno/search-answer: Scout asks only for questions on /search, and caches each answer. */
export const SEARCH_ANSWER_RATE = { max: 600, windowMs: 60 * 60 * 1000 };
/** Room for the sentence and all six points (seasons, records, decimal OPRs run to many tokens): a cut-off reply is malformed JSON. */
export const SEARCH_ANSWER_MAX_TOKENS = 900;
/** The JSON body limit for /internal/bruno/discord-chat: room for a full packet at its caps, escaped and in UTF-8. */
export const DISCORD_CHAT_BODY_LIMIT = "384kb";
/** Calls per hour to /internal/bruno/discord-chat: one per mention or reply to the bot (Scout caches repeats briefly). */
/** A ceiling against a runaway loop only, far above any server's real use (the owner asked for no limits on the bot,
 *  2026-11-26; each answer may take a few calls now that Bruno looks things up in steps). */
export const DISCORD_CHAT_RATE = { max: 6000, windowMs: 60 * 60 * 1000 };
/** Room for a long answer (a scouting report, a three-team comparison: up to 3,800 characters) as JSON, so it's never
 *  cut off mid-string. */
export const DISCORD_CHAT_MAX_TOKENS = 1800;
/** The JSON body limit for /internal/bruno/agent-step: a long reply chain with its tool results (MAX_AGENT_PACKET
 *  characters, escaped and in UTF-8). */
export const AGENT_STEP_BODY_LIMIT = "2mb";
/** Calls per hour to /internal/bruno/agent-step: a ceiling against a runaway loop only (an answer takes a few steps). */
export const AGENT_STEP_RATE = { max: 20_000, windowMs: 60 * 60 * 1000 };
export const HANDOFF_TTL_MS = 2 * 60 * 1000;
export const MIN_INTERNAL_KEY_LENGTH = 32;
export const MAX_DISPLAY_NAME = 100;
const SCOUT_VERIFIERS = new Set(["scout-email-code", "google"]);
/** How Scout may say it proved an email when it vouches for a sign-in here (its own proofs, plus the ones Control Point ran for it). */
const SIGNIN_VERIFIERS = new Set(["scout-email-code", "google", "discord", "github", "control-point"]);
/** "Continue with Control Scout": a vouch code lives this long. */
export const SIGNIN_CODE_TTL_MS = 2 * 60 * 1000;
const SIGNIN_CODE_RE = /^csv_[A-Za-z0-9_-]{43}$/;
const STATE_RE = /^[A-Za-z0-9_-]{16,128}$/;
const CODE_RE = /^cph_[A-Za-z0-9_-]{43}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ID_RE = /^[1-9]\d{0,14}$/;

/**
 * SQL for "this members row is a workspace admin" (alias `m`), the same rule as workspaceAdmin and
 * countAdmins: account_type 'admin', or a role on its own team whose permissions JSON holds "*" or
 * "manage_members".
 */
const ADMIN_SQL = (m: string) => `(${m}.account_type = 'admin' OR EXISTS (
  SELECT 1 FROM member_roles mr JOIN roles r ON r.id = mr.role_id
   WHERE mr.member_id = ${m}.id AND r.team_id = ${m}.team_id
     AND (instr(r.permissions, '"*"') > 0 OR instr(r.permissions, '"manage_members"') > 0)))`;

/** A positive integer id from a path segment or JSON value, else null. */
export function cleanId(v: unknown): number | null {
  const s = typeof v === "number" ? String(v) : typeof v === "string" ? v : "";
  return ID_RE.test(s) ? Number(s) : null;
}

export const isHandoffState = (s: unknown): s is string => typeof s === "string" && STATE_RE.test(s);

/** The internal key, or null when unset or too short to trust. */
export function internalKeyFrom(env: Record<string, string | undefined>): string | null {
  const k = env.CONTROL_SCOUT_INTERNAL_KEY || "";
  return k.length >= MIN_INTERNAL_KEY_LENGTH ? k : null;
}

/** Scout's exact origin from CONTROL_SCOUT_URL, or null when unset/invalid. */
export function scoutOriginFrom(env: Record<string, string | undefined>): string | null {
  const raw = (env.CONTROL_SCOUT_URL || "").trim();
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    return u.origin;
  } catch {
    return null;
  }
}

/** Constant-time key check; hashing first makes the lengths equal. */
export function keyMatches(given: unknown, expected: string): boolean {
  if (typeof given !== "string" || !given) return false;
  const a = crypto.createHash("sha256").update(given).digest();
  const b = crypto.createHash("sha256").update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

export const hashHandoffCode = (code: string) => crypto.createHash("sha256").update(code).digest("hex");
export const newHandoffCode = () => "cph_" + crypto.randomBytes(32).toString("base64url");
export const newSigninCode = () => "csv_" + crypto.randomBytes(32).toString("base64url");

/** Scout's followed FTC team: a team number 1..999999, null when absent; anything else is invalid (undefined). */
export function cleanMyTeam(v: unknown): number | null | undefined {
  if (v === undefined || v === null || v === "") return null;
  const n = typeof v === "number" ? v : typeof v === "string" && /^\d{1,6}$/.test(v) ? Number(v) : NaN;
  return Number.isInteger(n) && n >= 1 && n <= 999999 ? n : undefined;
}

/** What a redeemed "Continue with Control Scout" code says about the person. */
export interface ScoutSignin {
  accountId: number;
  email: string;
  displayName: string | null;
  myTeam: number | null;
}

/** Normalised email if well formed, else null. */
export function cleanEmail(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const e = normEmail(v);
  return e.length <= 254 && EMAIL_RE.test(e) ? e : null;
}

/** displayName: undefined/null/"" → null; too long or not a string → invalid. */
function cleanDisplayName(v: unknown): { ok: true; value: string | null } | { ok: false } {
  if (v === undefined || v === null) return { ok: true, value: null };
  if (typeof v !== "string") return { ok: false };
  // eslint-disable-next-line no-control-regex
  const s = v.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (s.length > MAX_DISPLAY_NAME) return { ok: false };
  return { ok: true, value: s || null };
}

export function createSharedAccounts(deps: SharedAccountDeps) {
  const env = deps.env || process.env;
  const now = deps.now || Date.now;
  const iso = () => new Date(now()).toISOString();

  /** Insert the account for `email` if missing (first proof wins), touch last_seen_at. */
  async function upsertAccount(email: string, verifiedBy: string, displayName: string | null): Promise<number> {
    const t = iso();
    await deps.dbRun(
      `INSERT INTO accounts (email, display_name, verified_by, created_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(email) DO UPDATE SET
         last_seen_at = excluded.last_seen_at,
         display_name = COALESCE(accounts.display_name, excluded.display_name)`,
      email, displayName, verifiedBy, t, t,
    );
    const row = await deps.dbGet("SELECT id FROM accounts WHERE email = ?", email);
    return Number(row.id);
  }

  /** A stored avatar file that can be served (exists, kind 'avatar', an allowed image mime), else null. */
  async function servableAvatar(fileId: number): Promise<{ id: number; mime: string; r2Key: string | null; blobLen: number } | null> {
    const f = await deps.dbGet(
      "SELECT id, mime_type, r2_key, length(data) AS blob_len FROM stored_files WHERE id = ? AND kind = 'avatar' AND data IS NOT NULL",
      fileId,
    );
    const mime = cleanMime(f?.mime_type);
    if (!f || !AVATAR_MIMES.has(mime)) return null;
    return { id: Number(f.id), mime, r2Key: f.r2_key == null ? null : String(f.r2_key), blobLen: Number(f.blob_len) || 0 };
  }

  /**
   * The account's picture: accounts.avatar_url when it is a servable local file, else the newest
   * servable local avatar among the email's active members rows, else null.
   */
  async function avatarOf(email: string, accountAvatarUrl: unknown) {
    const own = localFileId(accountAvatarUrl);
    if (own) {
      const f = await servableAvatar(own);
      if (f) return f;
    }
    const rows = await deps.dbAll(
      "SELECT avatar_url FROM members WHERE LOWER(TRIM(email)) = ? AND COALESCE(is_active, 1) = 1 AND avatar_url LIKE '/api/files/%'",
      email,
    );
    const ids = [...new Set(rows.map((r: any) => localFileId(r.avatar_url)).filter((x): x is number => x != null))].sort((a, b) => b - a);
    for (const fid of ids) {
      const f = await servableAvatar(fid);
      if (f) return f;
    }
    return null;
  }

  /** Delete these avatar files where nothing (any members row, any accounts row) points at them any more. */
  async function dropUnreferencedAvatars(fileIds: number[]): Promise<void> {
    for (const fid of new Set(fileIds)) {
      try {
        const url = `/api/files/${fid}`;
        // One statement: the reference check and the delete can't be split by a row that starts using it.
        const r = await deps.dbRun(
          `DELETE FROM stored_files WHERE id = ? AND kind = 'avatar'
             AND NOT EXISTS (SELECT 1 FROM members WHERE avatar_url = ?)
             AND NOT EXISTS (SELECT 1 FROM accounts WHERE avatar_url = ?)`,
          fid, url, url,
        );
        if (r.changes && deps.avatarFiles) await deps.avatarFiles.dropBytes(fid);
      } catch (e) {
        console.warn(`[shared-accounts] dropping avatar file ${fid} failed:`, String((e as any)?.message || e).slice(0, 200));
      }
    }
  }

  /**
   * Set (or, with null, remove) one person's picture everywhere: the shared accounts row for the
   * email (when there is one) and every active members row with it. The previous files are
   * deleted once nothing points at them.
   */
  async function setAccountAvatar(rawEmail: string, url: string | null): Promise<void> {
    const email = normEmail(rawEmail);
    if (!email) return;
    const prevMembers = await deps.dbAll(
      "SELECT avatar_url FROM members WHERE LOWER(TRIM(email)) = ? AND COALESCE(is_active, 1) = 1", email,
    );
    const prevAccount = await deps.dbGet("SELECT avatar_url FROM accounts WHERE email = ?", email);
    await deps.dbRun("UPDATE accounts SET avatar_url = ? WHERE email = ?", url, email);
    await deps.dbRun(
      "UPDATE members SET avatar_url = ? WHERE LOWER(TRIM(email)) = ? AND COALESCE(is_active, 1) = 1", url, email,
    );
    const next = localFileId(url);
    const prev = [...prevMembers.map((r: any) => r.avatar_url), prevAccount?.avatar_url]
      .map(localFileId).filter((x): x is number => x != null && x !== next);
    await dropUnreferencedAvatars(prev);
  }

  async function loadAccount(id: number): Promise<SharedAccount | null> {
    const row = await deps.dbGet("SELECT id, email, display_name, created_at, avatar_url FROM accounts WHERE id = ?", id);
    if (!row) return null;
    const avatar = await avatarOf(String(row.email), row.avatar_url);
    // Read-only view of Control Point membership: active rows with this email.
    const teams = await deps.dbAll(
      `SELECT t.id AS id, t.name AS name, t.ftc_team_number AS ftc
         FROM members m JOIN teams t ON t.id = m.team_id
        WHERE LOWER(TRIM(m.email)) = ? AND COALESCE(m.is_active, 1) = 1
        GROUP BY t.id ORDER BY t.id`,
      String(row.email),
    );
    // Each workspace's shortlist for its latest season (the shortlist is shared by a workspace, per season).
    // The latest season counts even if every entry in it was removed: a cleared shortlist is empty, not last year's.
    const ids = teams.map((t: any) => Number(t.id)).filter((x: number) => Number.isInteger(x));
    const shortlistRows = ids.length ? await deps.dbAll(
      `SELECT DISTINCT s.team_number AS n
         FROM scouting_shortlist s
        WHERE s.team_id IN (${ids.map(() => "?").join(",")}) AND COALESCE(s.deleted, 0) = 0
          AND s.season = (SELECT MAX(s2.season) FROM scouting_shortlist s2 WHERE s2.team_id = s.team_id)
        ORDER BY s.team_number LIMIT ${MAX_SHORTLIST}`,
      ...ids,
    ) : [];
    // Workspace roles: the same active rows, plus any roles each membership holds on its own workspace.
    const memberships = ids.length ? await deps.dbAll(
      `SELECT m.id AS member_id, m.team_id AS team_id, m.account_type AS account_type
         FROM members m
        WHERE LOWER(TRIM(m.email)) = ? AND COALESCE(m.is_active, 1) = 1
          AND m.team_id IN (${ids.map(() => "?").join(",")})`,
      String(row.email), ...ids,
    ) : [];
    const memberIds = memberships.map((m: any) => Number(m.member_id)).filter((x: number) => Number.isInteger(x));
    const roleRows = memberIds.length ? await deps.dbAll(
      `SELECT mr.member_id AS member_id, r.permissions AS permissions
         FROM member_roles mr
         JOIN roles r ON r.id = mr.role_id
         JOIN members m ON m.id = mr.member_id
        WHERE mr.member_id IN (${memberIds.map(() => "?").join(",")}) AND r.team_id = m.team_id`,
      ...memberIds,
    ) : [];
    const adminTeams = new Set<number>();
    for (const m of memberships) {
      const perms = roleRows.filter((r: any) => Number(r.member_id) === Number(m.member_id)).map((r: any) => r.permissions);
      if (workspaceAdmin(m.account_type, perms)) adminTeams.add(Number(m.team_id));
    }
    return {
      id: Number(row.id),
      email: String(row.email),
      displayName: row.display_name == null ? null : String(row.display_name),
      createdAt: String(row.created_at),
      controlPoint: {
        member: teams.length > 0,
        teams: teams.map((t: any) => {
          const n = t.ftc == null ? NaN : Number(t.ftc);
          return { teamNumber: Number.isInteger(n) && n > 0 ? n : null, name: String(t.name ?? "") };
        }),
        shortlist: shortlistRows.map((r: any) => Number(r.n)).filter((n: number) => Number.isInteger(n) && n > 0 && n <= 999999),
      },
      workspaces: teams.map((t: any) => ({
        id: String(t.id),
        name: String(t.name ?? ""),
        role: adminTeams.has(Number(t.id)) ? "admin" as const : "member" as const,
      })),
      avatar: avatar ? { id: String(avatar.id) } : null,
    };
  }

  /** Role permissions JSON of each listed membership, from roles on its own workspace. */
  async function rolePermissionsByMember(teamId: number, memberIds: number[]): Promise<Map<number, unknown[]>> {
    const out = new Map<number, unknown[]>();
    if (!memberIds.length) return out;
    const rows = await deps.dbAll(
      `SELECT mr.member_id AS member_id, r.permissions AS permissions
         FROM member_roles mr JOIN roles r ON r.id = mr.role_id
        WHERE mr.member_id IN (${memberIds.map(() => "?").join(",")}) AND r.team_id = ?`,
      ...memberIds, teamId,
    );
    for (const r of rows) {
      const id = Number(r.member_id);
      out.set(id, [...(out.get(id) || []), r.permissions]);
    }
    return out;
  }

  /** The active `members` rows on `teamId` for shared account `accountId` (by its email), each marked admin or not. */
  async function membershipsOf(teamId: number, accountId: number): Promise<{ id: number; admin: boolean }[]> {
    const acc = await deps.dbGet("SELECT email FROM accounts WHERE id = ?", accountId);
    if (!acc) return [];
    const rows = await deps.dbAll(
      `SELECT id, account_type FROM members
        WHERE team_id = ? AND LOWER(TRIM(email)) = ? AND COALESCE(is_active, 1) = 1 ORDER BY id`,
      teamId, String(acc.email),
    );
    const perms = await rolePermissionsByMember(teamId, rows.map((m: any) => Number(m.id)));
    return rows.map((m: any) => ({ id: Number(m.id), admin: workspaceAdmin(m.account_type, perms.get(Number(m.id)) || []) }));
  }

  /** Everyone in a workspace, one entry per email, for Scout's members list. Null when the team does not exist. */
  async function workspaceMembers(teamId: number) {
    const team = await deps.dbGet("SELECT id, name FROM teams WHERE id = ?", teamId);
    if (!team) return null;
    const rows = await deps.dbAll(
      `SELECT m.id AS id, m.name AS name, LOWER(TRIM(m.email)) AS email, m.account_type AS account_type, a.id AS account_id
         FROM members m LEFT JOIN accounts a ON a.email = LOWER(TRIM(m.email))
        WHERE m.team_id = ? AND COALESCE(m.is_active, 1) = 1
        ORDER BY m.id`,
      teamId,
    );
    const perms = await rolePermissionsByMember(teamId, rows.map((m: any) => Number(m.id)));
    const byPerson = new Map<string, { accountId: number | null; name: string; role: "admin" | "member" }>();
    for (const m of rows) {
      const key = m.email ? `e:${m.email}` : `m:${m.id}`;
      const admin = workspaceAdmin(m.account_type, perms.get(Number(m.id)) || []);
      const prev = byPerson.get(key);
      if (prev) {
        if (admin) prev.role = "admin";
        continue;
      }
      byPerson.set(key, {
        accountId: m.account_id == null ? null : Number(m.account_id),
        name: String(m.name ?? "").trim() || "Member",
        role: admin ? "admin" : "member",
      });
    }
    const members = [...byPerson.values()].sort((a, b) =>
      (a.role === b.role ? 0 : a.role === "admin" ? -1 : 1) || a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
    return { workspace: { id: String(team.id), name: String(team.name ?? "") }, members };
  }

  /** The /internal/* router (mount before the /api CSRF middleware). */
  function internalRouter() {
    const key = internalKeyFrom(env);
    const router = express.Router();
    if (env.CONTROL_SCOUT_INTERNAL_KEY && !key) {
      console.warn(`[shared-accounts] CONTROL_SCOUT_INTERNAL_KEY is shorter than ${MIN_INTERNAL_KEY_LENGTH} characters; /internal is off`);
    }
    // Feature off: every internal route is indistinguishable from no route.
    router.use((_req, res, next) => (key ? next() : res.status(404).json({ error: "Not found" })));

    // Wrong keys are counted per IP; Scout's calls (right key) never are.
    const failures = new Map<string, { count: number; resetAt: number }>();
    const FAIL_MAX = 20;
    const FAIL_WINDOW = 15 * 60 * 1000;
    setInterval(() => {
      const t = now();
      for (const [k, v] of failures) if (v.resetAt <= t) failures.delete(k);
    }, 10 * 60 * 1000).unref();
    router.use((req, res, next) => {
      const ip = clientIp(req);
      const t = now();
      let f = failures.get(ip);
      if (f && f.resetAt <= t) { failures.delete(ip); f = undefined; }
      // The right key always passes (a fixed config must work at once); only wrong keys are locked out.
      if (keyMatches(req.headers["x-internal-key"], key!)) return next();
      if (f && f.count >= FAIL_MAX) return res.status(429).json({ error: "Too many attempts" });
      if (!f) { f = { count: 0, resetAt: t + FAIL_WINDOW }; failures.set(ip, f); }
      f.count++;
      return res.status(401).json({ error: "Unauthorized" });
    });
    // The Discord chat's packet is the one big body here: up to 2,000 + 40,000 + 12 x 4,000 characters, which JSON
    // escaping and three-byte characters (an en dash in every "2025–26") can take past 200 KB. Its own parser runs
    // first so the packet reaches validateChatPacket (a clear invalid_packet) instead of a 413 at 16 KB; every other
    // route keeps the small limit (the parser below skips a body already read).
    router.use("/bruno/discord-chat", express.json({ limit: DISCORD_CHAT_BODY_LIMIT }));
    router.use("/bruno/agent-step", express.json({ limit: AGENT_STEP_BODY_LIMIT }));
    router.use(express.json({ limit: "16kb" }));
    router.use((_req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); });

    router.post("/accounts/resolve", async (req, res) => {
      const body = req.body || {};
      const email = cleanEmail(body.email);
      if (!email) return res.status(400).json({ error: "invalid_email" });
      if (typeof body.verifiedBy !== "string" || !SCOUT_VERIFIERS.has(body.verifiedBy)) {
        return res.status(400).json({ error: "invalid_verified_by" });
      }
      const name = cleanDisplayName(body.displayName);
      if (!name.ok) return res.status(400).json({ error: "invalid_display_name" });
      const id = await upsertAccount(email, body.verifiedBy, name.value);
      res.json({ account: await loadAccount(id) });
    });

    router.get("/accounts/:id", async (req, res) => {
      const raw = String(req.params.id || "");
      const account = /^[1-9]\d{0,14}$/.test(raw) ? await loadAccount(Number(raw)) : null;
      if (!account) return res.status(404).json({ error: "Not found" });
      res.json({ account });
    });

    // The account's one profile picture (see the contract above).
    const accountRow = async (raw: unknown) => {
      const id = cleanId(raw);
      return id ? await deps.dbGet("SELECT id, email, avatar_url FROM accounts WHERE id = ?", id) : null;
    };

    router.get("/accounts/:id/avatar", async (req, res) => {
      const acc = await accountRow(req.params.id);
      if (!acc) return res.status(404).json({ error: "Not found" });
      const f = await avatarOf(String(acc.email), acc.avatar_url);
      const bytes = f && deps.avatarFiles ? await deps.avatarFiles.read(f.id, f.r2Key, f.blobLen) : null;
      if (!f || !bytes) return res.status(404).json({ error: "no_avatar" });
      res.setHeader("Content-Type", f.mime);
      res.setHeader("X-Avatar-Id", String(f.id));
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Content-Length", String(bytes.length));
      res.end(bytes);
    });

    // Its own raw parser (any type, so a wrong type gets invalid_image rather than an empty body).
    const rawAvatar = express.raw({ type: () => true, limit: MAX_AVATAR_BYTES });
    router.put("/accounts/:id/avatar", (req, res, next) => {
      rawAvatar(req, res, (err?: any) => {
        if (!err) return next();
        if (err.type === "entity.too.large" || Number(err.status) === 413) return res.status(413).json({ error: "too_large" });
        return res.status(400).json({ error: "invalid_image" });
      });
    }, async (req, res) => {
      const acc = await accountRow(req.params.id);
      if (!acc) return res.status(404).json({ error: "Not found" });
      const mime = cleanMime(req.headers["content-type"]);
      const buf = Buffer.isBuffer(req.body) ? req.body : null;
      if (!buf || !buf.length || !AVATAR_UPLOAD_MIMES.has(mime) || !imageMagicMatches(mime, buf)) {
        return res.status(400).json({ error: "invalid_image" });
      }
      if (buf.length > MAX_AVATAR_BYTES) return res.status(413).json({ error: "too_large" });
      if (!deps.avatarFiles) return res.status(503).json({ error: "unavailable" });
      const email = String(acc.email);
      const first = await deps.dbGet(
        "SELECT id FROM members WHERE LOWER(TRIM(email)) = ? AND COALESCE(is_active, 1) = 1 ORDER BY id LIMIT 1", email,
      );
      const fileId = await deps.avatarFiles.store({
        memberId: first ? Number(first.id) : null,
        mimeType: mime,
        filename: `scout-avatar.${mime === "image/jpeg" ? "jpg" : mime.slice(6)}`,
        buffer: buf,
      });
      await setAccountAvatar(email, `/api/files/${fileId}`);
      res.json({ avatar: { id: String(fileId) } });
    });

    router.delete("/accounts/:id/avatar", async (req, res) => {
      const acc = await accountRow(req.params.id);
      if (!acc) return res.status(404).json({ error: "Not found" });
      await setAccountAvatar(String(acc.email), null);
      res.json({ ok: true });
    });

    router.post("/handoff/redeem", async (req, res) => {
      const { code, state } = req.body || {};
      if (typeof code !== "string" || !CODE_RE.test(code) || !isHandoffState(state)) {
        return res.status(400).json({ error: "invalid_code" });
      }
      const hash = hashHandoffCode(code);
      const row = await deps.dbGet("SELECT account_id, state, expires_at FROM scout_handoff_codes WHERE code_hash = ?", hash);
      if (!row) return res.status(400).json({ error: "invalid_code" });
      // Any redeem attempt spends the code, so a leaked code without its
      // state is worthless afterwards. The conditional update is the lock.
      const t = iso();
      const spent = await deps.dbRun("UPDATE scout_handoff_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL", t, hash);
      if (!spent.changes) return res.status(400).json({ error: "code_used" });
      if (String(row.expires_at) <= t) return res.status(400).json({ error: "code_expired" });
      if (String(row.state) !== state) return res.status(400).json({ error: "state_mismatch" });
      await deps.dbRun("UPDATE accounts SET last_seen_at = ? WHERE id = ?", t, row.account_id);
      const account = await loadAccount(Number(row.account_id));
      if (!account) return res.status(400).json({ error: "invalid_code" });
      res.json({ account });
    });

    // "Continue with Control Scout": Scout vouches for its signed-in visitor (see the contract above).
    router.post("/signin/codes", async (req, res) => {
      const body = req.body || {};
      const email = cleanEmail(body.email);
      if (!email) return res.status(400).json({ error: "invalid_email" });
      if (typeof body.verifiedBy !== "string" || !SIGNIN_VERIFIERS.has(body.verifiedBy)) {
        return res.status(400).json({ error: "invalid_verified_by" });
      }
      if (!isHandoffState(body.state)) return res.status(400).json({ error: "invalid_state" });
      const name = cleanDisplayName(body.displayName);
      if (!name.ok) return res.status(400).json({ error: "invalid_display_name" });
      const myTeam = cleanMyTeam(body.myTeam);
      if (myTeam === undefined) return res.status(400).json({ error: "invalid_team" });
      await upsertAccount(email, body.verifiedBy, name.value);
      const code = newSigninCode();
      const t = now();
      const expiresAt = new Date(t + SIGNIN_CODE_TTL_MS).toISOString();
      await deps.dbRun(
        "INSERT INTO scout_signin_codes (code_hash, email, display_name, my_team, state, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
        hashHandoffCode(code), email, name.value, myTeam, body.state, expiresAt,
      );
      // Old codes are useless after their TTL; keep the table small.
      await deps.dbRun("DELETE FROM scout_signin_codes WHERE expires_at < ?", new Date(t - 60 * 60 * 1000).toISOString()).catch(() => {});
      res.json({ code, expiresAt });
    });

    router.get("/workspaces/:workspaceId/members", async (req, res) => {
      const teamId = cleanId(req.params.workspaceId);
      if (!teamId) return res.status(400).json({ error: "invalid_workspace" });
      const out = await workspaceMembers(teamId);
      if (!out) return res.status(404).json({ error: "not_found" });
      res.json(out);
    });

    // Scout's Remove button: an admin of the workspace removes someone (or themselves).
    router.post("/workspaces/:workspaceId/members/remove", async (req, res) => {
      const body = req.body || {};
      const teamId = cleanId(req.params.workspaceId);
      const accountId = cleanId(body.accountId);
      const actorAccountId = cleanId(body.actorAccountId);
      if (!teamId || !accountId || !actorAccountId) return res.status(400).json({ error: "invalid_input" });
      const actor = await membershipsOf(teamId, actorAccountId);
      if (!actor.some((m) => m.admin)) return res.status(403).json({ error: "not_admin" });
      const target = await membershipsOf(teamId, accountId);
      if (!target.length) return res.status(404).json({ error: "not_member" });
      // Never strand a workspace without an admin (the rule Control Point's own routes keep).
      const targetAdmins = target.filter((m) => m.admin).length;
      if (targetAdmins && (await deps.countAdmins(teamId)) - targetAdmins < 1) {
        return res.status(409).json({ error: "last_admin" });
      }
      // The checks above can be overtaken by a concurrent removal (two admins removing each other at
      // once), so all the target's rows are deactivated by one guarded statement: only while the actor
      // is still an active admin and, when any target row is an admin, an active admin outside the
      // target remains. The guard is one uncorrelated subquery, evaluated once for the statement, so
      // the rows go together or not at all; SQLite runs the statement atomically, so overlapping
      // removals can't both pass.
      const actorIds = actor.filter((m) => m.admin).map((m) => m.id);
      const targetIds = target.map((m) => m.id);
      const inList = (ids: number[]) => ids.map(() => "?").join(",");
      const r = await deps.dbRun(
        `UPDATE members SET is_active = 0
          WHERE id IN (${inList(targetIds)}) AND team_id = ? AND COALESCE(is_active, 1) = 1
            AND 1 = (SELECT CASE WHEN
                  EXISTS (SELECT 1 FROM members a WHERE a.id IN (${inList(actorIds)}) AND COALESCE(a.is_active, 1) = 1 AND ${ADMIN_SQL("a")})
              AND (NOT EXISTS (SELECT 1 FROM members t WHERE t.id IN (${inList(targetIds)}) AND COALESCE(t.is_active, 1) = 1 AND ${ADMIN_SQL("t")})
                   OR EXISTS (SELECT 1 FROM members o WHERE o.team_id = ? AND o.id NOT IN (${inList(targetIds)}) AND COALESCE(o.is_active, 1) = 1 AND ${ADMIN_SQL("o")}))
              THEN 1 ELSE 0 END)`,
        ...targetIds, teamId, ...actorIds, ...targetIds, teamId, ...targetIds,
      );
      if (!r.changes) {
        // Lost a race: say why, by what's true now.
        if (!(await membershipsOf(teamId, actorAccountId)).some((x) => x.admin)) return res.status(403).json({ error: "not_admin" });
        if (!(await membershipsOf(teamId, accountId)).length) return res.status(404).json({ error: "not_member" });
        return res.status(409).json({ error: "last_admin" });
      }
      // Then Control Point's normal removal for each row (roles, sessions, sticky notes, calendar, sockets).
      for (const m of target) await deps.removeMembership(teamId, m.id);
      // Control Point has no audit table: a log line with ids only (Scout keeps the full audit).
      console.info(`[shared-accounts] member removed from workspace ${teamId} by Control Scout: account ${accountId} (members ${target.map((m) => m.id).join(",")}) by account ${actorAccountId} at ${iso()}`);
      res.json({ ok: true });
    });

    // Scout's weekly power rankings: Bruno writes the blurbs from a fact packet.
    const prLimiter = new RateLimiter(now);
    router.post("/bruno/power-rankings", async (req, res) => {
      const packet = validatePacket(req.body);
      if (!packet.ok) return res.status(400).json({ error: "invalid_packet", field: packet.error });
      if (!deps.brunoWrite) return res.status(503).json({ error: "ai_unavailable" });
      // One global bucket: Scout is the only caller, and a weekly job needs a handful at most.
      const wait = prLimiter.hit("bruno-power-rankings", POWER_RANKINGS_RATE);
      if (wait > 0) {
        res.setHeader("Retry-After", String(wait));
        return res.status(429).json({ error: "rate_limited" });
      }
      let raw: string;
      try {
        raw = await deps.brunoWrite({
          endpoint: "power-rankings",
          system: POWER_RANKINGS_SYSTEM,
          user: buildPowerRankingsPrompt(packet.value!),
          maxTokens: 4000,
        });
      } catch (err: any) {
        console.warn("[shared-accounts] power-rankings: AI call failed:", String(err?.message || err).slice(0, 200));
        if (/not configured/i.test(String(err?.message || ""))) return res.status(503).json({ error: "ai_unavailable" });
        return res.status(502).json({ error: "ai_failed" });
      }
      try {
        const { output, dropped } = parsePowerRankingsOutput(raw, packet.value!);
        if (dropped.length) console.info(`[shared-accounts] power-rankings ${packet.value!.week}: left out ${dropped.map((d) => `${d.team ?? "intro"}:${d.reason}`).join(", ")}`);
        res.json(output);
      } catch {
        console.warn(`[shared-accounts] power-rankings ${packet.value!.week}: malformed AI output (${raw.length} chars)`);
        res.status(502).json({ error: "malformed_output" });
      }
    });

    // Scout's /search: Bruno answers a question from the facts its search found (server/brunoSearchAnswer.ts).
    const answerLimiter = new RateLimiter(now);
    router.post("/bruno/search-answer", async (req, res) => {
      const packet = validateAnswerPacket(req.body);
      if (!packet.ok) return res.status(400).json({ error: "invalid_packet", field: packet.error });
      if (!deps.brunoWrite) return res.status(503).json({ error: "ai_unavailable" });
      // One global bucket: Scout is the only caller.
      const wait = answerLimiter.hit("bruno-search-answer", SEARCH_ANSWER_RATE);
      if (wait > 0) {
        res.setHeader("Retry-After", String(wait));
        return res.status(429).json({ error: "rate_limited" });
      }
      // Streamed when Scout asks for NDJSON (see the contract above): the model's raw text as it arrives, then the
      // same parsed answer the JSON reply carries. Nothing is written until the first piece, so a call that fails
      // before it answers with the usual status.
      const streamed = /application\/x-ndjson/.test(String(req.headers.accept || ""));
      const stop = new AbortController();
      if (streamed) res.on("close", () => { if (!res.writableEnded) stop.abort(); });
      const line = (o: unknown) => {
        if (!res.headersSent) {
          res.status(200).set({ "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store", "X-Accel-Buffering": "no" });
          res.flushHeaders();
        }
        if (!res.destroyed) res.write(JSON.stringify(o) + "\n");
      };
      let raw: string;
      try {
        raw = await deps.brunoWrite({
          endpoint: "search-answer", system: SEARCH_ANSWER_SYSTEM, user: buildSearchAnswerPrompt(packet.value!), maxTokens: SEARCH_ANSWER_MAX_TOKENS,
          ...(streamed ? { onChunk: (d: string) => { if (d) line({ d }); }, signal: stop.signal } : {}),
        });
      } catch (err: any) {
        if (stop.signal.aborted) return res.end();
        console.warn("[shared-accounts] search-answer: AI call failed:", String(err?.message || err).slice(0, 200));
        if (res.headersSent) { line({ error: "ai_failed" }); return res.end(); }
        if (/not configured/i.test(String(err?.message || ""))) return res.status(503).json({ error: "ai_unavailable" });
        return res.status(502).json({ error: "ai_failed" });
      }
      try {
        const answer = parseSearchAnswerOutput(raw);
        const body = { text: answer?.text ?? null, points: answer?.points ?? [] };
        if (res.headersSent) { line({ answer: body }); res.end(); } else res.json(body);
      } catch {
        console.warn(`[shared-accounts] search-answer: malformed AI output (${raw.length} chars)`);
        if (res.headersSent) { line({ error: "malformed_output" }); res.end(); } else res.status(502).json({ error: "malformed_output" });
      }
    });

    // Scout's Discord bot: Bruno chats back to a mention or a reply (server/brunoDiscordChat.ts).
    const chatLimiter = new RateLimiter(now);
    router.post("/bruno/discord-chat", async (req, res) => {
      const packet = validateChatPacket(req.body);
      if (!packet.ok) return res.status(400).json({ error: "invalid_packet", field: packet.error });
      if (!deps.brunoWrite) return res.status(503).json({ error: "ai_unavailable" });
      const wait = chatLimiter.hit("bruno-discord-chat", DISCORD_CHAT_RATE);
      if (wait > 0) {
        res.setHeader("Retry-After", String(wait));
        return res.status(429).json({ error: "rate_limited" });
      }
      let raw: string;
      try {
        raw = await deps.brunoWrite({ endpoint: "discord-chat", system: DISCORD_CHAT_SYSTEM, user: buildChatPrompt(packet.value!), maxTokens: DISCORD_CHAT_MAX_TOKENS });
      } catch (err: any) {
        console.warn("[shared-accounts] discord-chat: AI call failed:", String(err?.message || err).slice(0, 200));
        if (/not configured/i.test(String(err?.message || ""))) return res.status(503).json({ error: "ai_unavailable" });
        return res.status(502).json({ error: "ai_failed" });
      }
      try {
        res.json(parseChatOutput(raw));
      } catch {
        console.warn(`[shared-accounts] discord-chat: malformed AI output (${raw.length} chars)`);
        res.status(502).json({ error: "malformed_output" });
      }
    });

    // Scout's Discord agent: one model step of the loop Scout runs beside its own data (server/brunoDiscordAgent.ts).
    const agentLimiter = new RateLimiter(now);
    router.post("/bruno/agent-step", async (req, res) => {
      const packet = validateAgentPacket(req.body);
      if (!packet.ok) return res.status(400).json({ error: "invalid_packet", field: packet.error });
      if (!deps.brunoAgentStep) return res.status(503).json({ error: "ai_unavailable" });
      const wait = agentLimiter.hit("bruno-agent-step", AGENT_STEP_RATE);
      if (wait > 0) {
        res.setHeader("Retry-After", String(wait));
        return res.status(429).json({ error: "rate_limited" });
      }
      // Scout gave up on this step (its own clock ran out): stop paying for the rest of it.
      const stop = new AbortController();
      res.on("close", () => { if (!res.writableEnded) stop.abort(); });
      try {
        res.json(await deps.brunoAgentStep(packet.value!, stop.signal));
      } catch (err: any) {
        const status = err instanceof AgentStepError ? err.status : 502;
        const code = err instanceof AgentStepError ? err.code : "ai_failed";
        console.warn("[shared-accounts] agent-step:", String(err?.message || err).slice(0, 200));
        if (!res.headersSent) res.status(status).json({ error: code });
      }
    });

    router.use((_req, res) => res.status(404).json({ error: "Not found" }));
    // Malformed JSON and the like: JSON error, never the HTML error page.
    router.use((err: any, _req: any, res: any, _next: any) => {
      const status = Number(err?.status) >= 400 && Number(err?.status) < 500 ? Number(err.status) : 500;
      if (status === 500) console.error("[shared-accounts] internal route failed:", err);
      res.status(status).json({ error: status === 500 ? "Server error" : "Bad request" });
    });
    return router;
  }

  /**
   * GET /api/auth/scout/start?state=…: hand a signed-in visitor to Scout.
   * Signed out → the app's sign-in (`/?scout_state=…`), which comes back here.
   * With the hand-off off (no CONTROL_SCOUT_URL) it redirects to "/".
   */
  function registerStartRoute(app: express.Express) {
    const origin = scoutOriginFrom(env);
    if (env.CONTROL_SCOUT_URL && !origin) console.warn("[shared-accounts] CONTROL_SCOUT_URL is not a valid http(s) URL; the Scout hand-off is off");
    const limiter = new RateLimiter(now);
    setInterval(() => limiter.sweep(), 10 * 60 * 1000).unref();
    app.get(
      "/api/auth/scout/start",
      // Hand-off off: this is a browser route, so send people into the app rather than to a JSON error
      // (e.g. a remembered /?scout_state=… that comes back here after sign-in).
      (_req, res, next) => (origin ? next() : res.redirect(302, "/")),
      limit(limiter, "scoutstart", [{ rule: { max: 30, windowMs: 15 * 60 * 1000 }, key: (req: any) => clientIp(req) }]),
      async (req, res) => {
        res.setHeader("Cache-Control", "no-store");
        const state = req.query.state;
        if (!isHandoffState(state)) return res.status(400).json({ error: "invalid_state" });
        const email = cleanEmail(await deps.sessionEmail(req));
        if (!email) {
          // "Continue with Google/Discord/GitHub" from Scout: straight into that provider's
          // sign-in, which comes back through completeOAuthHandoff (no Control Point login needed).
          if (isScoutVia(req.query.via)) return res.redirect(302, `/api/auth/${req.query.via}?intent=login&scout_state=${encodeURIComponent(state)}`);
          // Relative, same-origin, and built from the validated state only.
          return res.redirect(302, `/?scout_state=${encodeURIComponent(state)}`);
        }
        await issueHandoff(res, origin!, email, "control-point", state);
      },
    );
  }

  /** Mint a single-use hand-off code for this account and send the browser to Scout with it. */
  async function issueHandoff(res: express.Response, origin: string, email: string, verifiedBy: string, state: string) {
    const accountId = await upsertAccount(email, verifiedBy, null);
    const code = newHandoffCode();
    const t = now();
    await deps.dbRun(
      "INSERT INTO scout_handoff_codes (code_hash, account_id, state, expires_at) VALUES (?, ?, ?, ?)",
      hashHandoffCode(code), accountId, state, new Date(t + HANDOFF_TTL_MS).toISOString(),
    );
    // Old codes are useless after their TTL; keep the table small.
    await deps.dbRun("DELETE FROM scout_handoff_codes WHERE expires_at < ?", new Date(t - 60 * 60 * 1000).toISOString()).catch(() => {});
    const qs = new URLSearchParams({ code, state }).toString();
    res.redirect(302, `${origin}/api/auth/control-point/callback?${qs}`);
  }

  /**
   * The end of an OAuth sign-in that Scout started (`via`): the provider has
   * verified `email`, so Control Point vouches for it to Scout. No Control
   * Point session or membership is created or needed: someone who only uses
   * Scout can still sign in with Google/Discord/GitHub.
   */
  async function completeOAuthHandoff(res: express.Response, provider: ScoutVia, rawEmail: string, state: string) {
    const origin = scoutOriginFrom(env);
    const email = cleanEmail(rawEmail);
    if (!origin || !isHandoffState(state) || !email) return res.redirect(302, "/");
    await issueHandoff(res, origin, email, provider, state);
  }

  /**
   * Redeem a "Continue with Control Scout" code at the callback. Any attempt spends the code (as
   * with the hand-off), so a leaked code without its state is worthless afterwards.
   */
  async function redeemSigninCode(code: unknown, state: unknown): Promise<{ ok: true; signin: ScoutSignin } | { ok: false; error: string }> {
    if (typeof code !== "string" || !SIGNIN_CODE_RE.test(code) || !isHandoffState(state)) return { ok: false, error: "invalid_code" };
    const hash = hashHandoffCode(code);
    const row = await deps.dbGet("SELECT email, display_name, my_team, state, expires_at FROM scout_signin_codes WHERE code_hash = ?", hash);
    if (!row) return { ok: false, error: "invalid_code" };
    const t = iso();
    const spent = await deps.dbRun("UPDATE scout_signin_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL", t, hash);
    if (!spent.changes) return { ok: false, error: "code_used" };
    if (String(row.expires_at) <= t) return { ok: false, error: "code_expired" };
    if (String(row.state) !== state) return { ok: false, error: "state_mismatch" };
    const email = cleanEmail(row.email);
    const acc = email ? await deps.dbGet("SELECT id FROM accounts WHERE email = ?", email) : null;
    if (!email || !acc) return { ok: false, error: "invalid_code" };
    await deps.dbRun("UPDATE accounts SET last_seen_at = ? WHERE id = ?", t, acc.id);
    const myTeam = cleanMyTeam(row.my_team == null ? null : Number(row.my_team));
    return {
      ok: true,
      signin: { accountId: Number(acc.id), email, displayName: row.display_name == null ? null : String(row.display_name), myTeam: myTeam ?? null },
    };
  }

  /** Whether "Continue with Control Scout" can run: Scout's origin is known and Scout can reach /internal. */
  const scoutSigninEnabled = () => !!scoutOriginFrom(env) && !!internalKeyFrom(env);

  /** Where a "Continue with Control Scout" sign-in goes to be vouched for, or null when it's off. */
  function scoutVouchUrl(state: string): string | null {
    const origin = scoutOriginFrom(env);
    if (!origin || !internalKeyFrom(env) || !isHandoffState(state)) return null;
    return `${origin}/api/auth/control-point/vouch?${new URLSearchParams({ state })}`;
  }

  return { internalRouter, registerStartRoute, completeOAuthHandoff, upsertAccount, loadAccount, redeemSigninCode, scoutSigninEnabled, scoutVouchUrl, setAccountAvatar, dropUnreferencedAvatars };
}
