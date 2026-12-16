// Email verification for email+password signups (email-verify.ts).
//
// Why this exists: OAuth signups (Google/Discord/GitHub) prove email ownership
// via the provider, but a plain email+password signup does not. Until the
// address is verified, the account gets NO session and cannot use the app.
//
// Design: 6-digit OTP code (not a magic link) —
//   1. Works cross-device (sign up on laptop, read code on phone).
//   2. No single-use-link prefetch pitfalls from email scanners.
//   3. One simple in-app screen: type the code, you're in.
//
// Sending goes through Resend's REST API (no new npm dependency — plain
// fetch). Configure with RESEND_API_KEY + EMAIL_FROM in the environment.
// Without a key, codes are logged to the server console so local dev and
// tests still work; production needs the key or nobody new can sign up.

import crypto from "crypto";
import { dbGet, dbAll, dbRun } from "./db.js";

export const VERIFY_CODE_TTL_MINUTES = 15;
export const VERIFY_MAX_ATTEMPTS = 5;
export const VERIFY_RESEND_COOLDOWN_SECONDS = 60;

/** Last email send outcome, for the owner console's health card. */
export type EmailHealth = { configured: boolean; lastOkAt: string | null; lastError: string | null; lastErrorAt: string | null };
const emailHealth: Omit<EmailHealth, "configured"> = { lastOkAt: null, lastError: null, lastErrorAt: null };
export function getEmailHealth(): EmailHealth {
  return { configured: isEmailConfigured(), ...emailHealth };
}
function recordEmailResult(error: string | null) {
  const now = new Date().toISOString();
  if (error) { emailHealth.lastError = error.slice(0, 300); emailHealth.lastErrorAt = now; }
  else emailHealth.lastOkAt = now;
}

export function isEmailConfigured(): boolean {
  return Boolean(process.env.RESEND_API_KEY);
}

function emailFrom(): string {
  return process.env.EMAIL_FROM || "Control Point <verify@control-point.app>";
}

export function generateCode(): string {
  // 6 digits, cryptographically random, no leading-zero issue.
  return String(crypto.randomInt(0, 1000000)).padStart(6, "0");
}

export function hashCode(code: string): string {
  return crypto.createHash("sha256").update(code, "utf8").digest("hex");
}

// ---------------------------------------------------------------------------
// Email templates. The app's own look, as an email: a card on the page, the
// app icon and name over it; IBM Plex Sans Condensed for titles and code
// digits, IBM Plex Sans for text (the same pair Control Scout's emails use,
// served from our own site); the slate-blue accent for the one thing to act
// on. No colour bands, made-up logo tiles, arrows on buttons or middle dots
// between facts: a gap, a comma or a word does that job.
//
// Light or dark follows the reader's mail app. The light look is all inline,
// so every client shows it; mail apps that honour prefers-color-scheme (Apple
// Mail, iOS Mail, Outlook for Mac and iOS) get the app's dark theme: every
// coloured element carries a class per colour role (c- text, b- background,
// l- border) that the dark <style> re-colours. The app icon is dark in both.
//
// Email-client rules kept: tables and inline styles; three <style> blocks
// (fonts, dark, phone), apart because Gmail drops a whole block it can't
// read; a fixed 560px ghost table for classic Outlook, which ignores
// max-width. Every dynamic value is escaped.
// ---------------------------------------------------------------------------

/** The app's Light tokens (src/index.css .light) and their Dark twins. */
export const EMAIL_LIGHT = {
  page: "#f4f4f5", card: "#ffffff", raised: "#fafafa", line: "#e4e4e7", cell: "#d4d4d8",
  text: "#18181b", body: "#3f3f46", muted: "#71717a", accent: "#3f5a96", accentInk: "#ffffff",
};
export const EMAIL_DARK: typeof EMAIL_LIGHT = {
  page: "#0a0a0b", card: "#0e0e10", raised: "#161618", line: "#222226", cell: "#2a2a31",
  text: "#f4f4f5", body: "#c9c9d1", muted: "#a1a1aa", accent: "#a3b6e0", accentInk: "#141a2b",
};
type Role = keyof typeof EMAIL_LIGHT;
const C = EMAIL_LIGHT;
const ROLES = Object.keys(EMAIL_LIGHT) as Role[];

const FONT = "'IBM Plex Sans',-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Helvetica,Arial,sans-serif";
const DISPLAY = "'IBM Plex Sans Condensed','IBM Plex Sans',-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif";
/** The email fonts as the site serves them (public/fonts, with Access-Control-Allow-Origin for mail apps). */
export const EMAIL_FONT_FILES = { text: "/fonts/IBMPlexSans.woff2", display: "/fonts/IBMPlexSansCondensed-600.woff2" };
/** The app icon (public/logo.png, rounded), 96 px drawn at 32. */
export const EMAIL_ICON = { src: "/email/icon.png", size: 32 };

const TABLE = `role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"`;

/** An element's class and style: `style` first, then each colour role's light value inline with its class. */
function att(r: { c?: Role; b?: Role; l?: Role }, style = "", cls = ""): string {
  const classes = [r.c && `c-${r.c}`, r.b && `b-${r.b}`, r.l && `l-${r.l}`, cls].filter(Boolean).join(" ");
  const css = [style, r.c && `color:${C[r.c]}`, r.b && `background:${C[r.b]}`, r.l && `border-color:${C[r.l]}`].filter(Boolean).join(";");
  return `${classes ? ` class="${classes}"` : ""} style="${css}"`;
}

const DARK_CSS = [
  ROLES.map((r) => `.c-${r}{color:${EMAIL_DARK[r]}!important}`).join(""),
  ROLES.map((r) => `.b-${r}{background:${EMAIL_DARK[r]}!important}`).join(""),
  ROLES.map((r) => `.l-${r}{border-color:${EMAIL_DARK[r]}!important}`).join(""),
].join("\n");
const PHONE_CSS = `.cs-outer{padding:24px 10px 32px!important}.cs-card{padding:28px 20px 26px!important}.cs-h1{font-size:24px!important;line-height:30px!important}
.cs-dg{width:40px!important;height:52px!important;line-height:52px!important;font-size:28px!important;margin-right:4px!important}.cs-dgap{margin-right:12px!important}
.cs-fact{display:block!important;width:auto!important;border-left:0!important;padding:10px 16px 0!important}.cs-fact-last{padding-bottom:12px!important}`;
const SMALL_CSS = `.cs-dg{width:34px!important;height:46px!important;line-height:46px!important;font-size:24px!important;margin-right:3px!important}.cs-dgap{margin-right:8px!important}`;

/** Public app address for links in emails (APP_URL, else the production site). */
export function appUrl(path = ""): string {
  const base = (process.env.APP_URL || "https://tryctrlpoint.org").replace(/\/$/, "");
  return `${base}${path}`;
}

export interface EmailParts {
  /** Inbox preview text, plain (escaped here). */
  preheader: string;
  /** Plain (escaped here). */
  title: string;
  /** Already-escaped HTML. */
  intro: string;
  /** Already-escaped HTML placed under the intro (a code, a task card…). */
  body?: string;
  cta?: { label: string; href: string };
  /** Plain text: why this email was sent (escaped here). */
  footnote: string;
}

export function emailTemplate({ preheader, title, intro, body = "", cta, footnote }: EmailParts): string {
  const site = appUrl();
  const host = site.replace(/^https?:\/\//, "");
  const face = (family: string, file: string, weight: string) => `@font-face{font-family:'${family}';font-style:normal;font-weight:${weight};font-display:swap;src:url(${escapeHtml(site + file)}) format('woff2')}`;
  const button = cta
    ? `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:28px 0 0"><tr><td${att({ b: "accent" }, "border-radius:8px")} bgcolor="${C.accent}">
<a href="${escapeHtml(cta.href)}"${att({ c: "accentInk" }, `display:inline-block;padding:11px 18px;font-family:${FONT};font-size:14px;line-height:20px;font-weight:600;text-decoration:none;border-radius:8px`)}>${escapeHtml(cta.label)}</a>
</td></tr></table>`
    : "";
  const foot = (html: string) => `<p${att({ c: "muted" }, `margin:0 0 8px;font-family:${FONT};font-size:12px;line-height:18px`)}>${html}</p>`;
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="x-apple-disable-message-reformatting"><meta name="format-detection" content="telephone=no,date=no,address=no,email=no">
<meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark"><title>${escapeHtml(title)}</title>
<style>${face("IBM Plex Sans", EMAIL_FONT_FILES.text, "100 700")}${face("IBM Plex Sans Condensed", EMAIL_FONT_FILES.display, "600")}</style>
<style>:root{color-scheme:light dark;supported-color-schemes:light dark}a{text-decoration:none}
@media (prefers-color-scheme:dark){${DARK_CSS}}</style>
<style>@media (max-width:520px){${PHONE_CSS}}@media (max-width:360px){${SMALL_CSS}}</style></head>
<body${att({ b: "page" }, "margin:0;padding:0;-webkit-text-size-adjust:100%")}>
<div style="display:none;max-height:0;max-width:0;overflow:hidden;opacity:0;mso-hide:all">${escapeHtml(preheader)}${"&#8199;&#847;".repeat(40)}</div>
<table ${TABLE}${att({ b: "page" })} bgcolor="${C.page}"><tr><td align="center" class="cs-outer" style="padding:40px 16px 48px">
<!--[if mso]><table role="presentation" width="560" align="center" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->
<table ${TABLE} style="max-width:560px;text-align:left">
<tr><td style="padding:0 4px 20px"><a href="${escapeHtml(site)}" style="text-decoration:none"><table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
<td valign="middle"><img src="${escapeHtml(site + EMAIL_ICON.src)}" width="${EMAIL_ICON.size}" height="${EMAIL_ICON.size}" alt="" style="display:block;width:${EMAIL_ICON.size}px;height:${EMAIL_ICON.size}px;border:0;border-radius:8px"></td>
<td valign="middle"${att({ c: "text" }, `padding-left:10px;font-family:${DISPLAY};font-size:18px;line-height:24px;font-weight:600`)}>Control Point</td>
</tr></table></a></td></tr>
<tr><td${att({ b: "card", l: "line" }, "border:1px solid;border-radius:16px;padding:36px 40px 34px", "cs-card")} bgcolor="${C.card}">
<h1${att({ c: "text" }, `margin:0;font-family:${DISPLAY};font-size:28px;line-height:34px;font-weight:600;letter-spacing:-0.2px`, "cs-h1")}>${escapeHtml(title)}</h1>
<p${att({ c: "body" }, `margin:10px 0 0;font-family:${FONT};font-size:15px;line-height:24px`)}>${intro}</p>
${body}
${button}
</td></tr>
<tr><td style="padding:20px 4px 0">
${foot(escapeHtml(footnote))}
${foot(`Mission control for robotics teams at <a href="${escapeHtml(site)}"${att({ c: "muted" }, "text-decoration:underline")}>${escapeHtml(host)}</a>`)}
</td></tr>
</table>
<!--[if mso]></td></tr></table><![endif]-->
</td></tr></table>
</body></html>`;
}

/** The code, one cell a digit, a wider gap at the middle, and how long it works under it. The cells are inline spans
 *  with no space between them, so selecting the code copies exactly its digits; the label reads it digit by digit. */
function codeTiles(code: string): string {
  const half = Math.ceil(code.length / 2);
  const cell = (d: string, i: number) => `<span${att({ b: "raised", l: "cell", c: "accent" }, `display:inline-block;width:50px;height:62px;line-height:62px;text-align:center;border:1px solid;border-radius:10px;margin-right:${i === code.length - 1 ? 0 : i === half - 1 ? 18 : 6}px;font-family:${DISPLAY};font-size:34px;font-weight:600;mso-line-height-rule:exactly`, i === half - 1 ? "cs-dg cs-dgap" : "cs-dg")}>${escapeHtml(d)}</span>`;
  return `<div style="margin:26px 0 0"><div data-code="${escapeHtml(code)}" role="text" aria-label="Your code: ${escapeHtml([...code].join(" "))}" style="white-space:nowrap;-webkit-user-select:all;user-select:all">${[...code].map(cell).join("")}</div>
<div${att({ c: "muted" }, `margin-top:12px;font-family:${FONT};font-size:13px;line-height:18px`)}>Works once, for the next ${VERIFY_CODE_TTL_MINUTES} minutes</div></div>`;
}

export type CodePurpose = "verify" | "reset";

export function verificationEmailHtml(code: string): string {
  return emailTemplate({
    preheader: `Your code is ${code}. It works for ${VERIFY_CODE_TTL_MINUTES} minutes.`,
    title: "Confirm your email",
    intro: "Enter this code in Control Point to finish creating your account.",
    body: codeTiles(code),
    footnote: "You're getting this because someone signed up for Control Point with this address. If it wasn't you, ignore this email and no account will be created.",
  });
}

export function resetEmailHtml(code: string): string {
  return emailTemplate({
    preheader: `Your password reset code is ${code}.`,
    title: "Reset your password",
    intro: "Enter this code in Control Point, then choose a new password.",
    body: codeTiles(code),
    footnote: "You're getting this because a password reset was requested for this address. If it wasn't you, ignore this email; your password stays the same.",
  });
}
/** POST to Resend; a request that never reaches it (DNS, network, timeout)
 * is recorded for the owner console too, then rethrown. */
async function resendFetch(init: RequestInit): Promise<Response> {
  try {
    return await fetch("https://api.resend.com/emails", init);
  } catch (e: any) {
    recordEmailResult(`Could not reach the email provider: ${String(e?.message || e).slice(0, 200)}`);
    throw e;
  }
}

export async function sendVerificationEmail(to: string, code: string, purpose: CodePurpose = "verify"): Promise<void> {
  const key = process.env.RESEND_API_KEY;
  if (!key) {
    // Dev/test fallback: no email provider configured.
    console.log(`[email-verify] (no RESEND_API_KEY) ${purpose} code for ${to}: ${code}`);
    return;
  }
  const res = await resendFetch({
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: emailFrom(),
      to: [to],
      subject: purpose === "reset" ? `Your Control Point password reset code: ${code}` : `Your Control Point verification code: ${code}`,
      html: purpose === "reset" ? resetEmailHtml(code) : verificationEmailHtml(code),
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    const err = `Email send failed (${res.status}): ${body.slice(0, 200)}`;
    recordEmailResult(err);
    throw new Error(err);
  }
  recordEmailResult(null);
}

/** Is this address already verified (account-wide, by email)? */
export async function isEmailVerified(email: string): Promise<boolean> {
  const row = (await dbGet("SELECT email FROM verified_emails WHERE LOWER(email) = LOWER(?)", email)) as any;
  return Boolean(row);
}

export async function markEmailVerified(email: string): Promise<void> {
  const normalized = String(email || "").trim().toLowerCase();
  await dbRun(
    "INSERT INTO verified_emails (email, verified_at) VALUES (?, ?) ON CONFLICT(email) DO NOTHING",
    normalized,
    new Date().toISOString()
  );
  // Consume any outstanding codes for this address.
  await dbRun("DELETE FROM email_verification_codes WHERE email = ?", normalized);
}

function codeExpiry(): string {
  return new Date(Date.now() + VERIFY_CODE_TTL_MINUTES * 60 * 1000).toISOString();
}

/**
 * Issue a fresh code for this email. Enforces the resend cooldown.
 * Returns { cooldownSeconds } when the caller must wait, otherwise sends.
 *
 * Timestamps are ISO-8601 UTC strings written from JS (never SQLite
 * datetime('now')): SQLite's UTC-without-timezone format parses as *local*
 * time in JS, which skews expiry/cooldown by the server's UTC offset.
 */
export async function issueVerificationCode(email: string, purpose: CodePurpose = "verify"): Promise<{ sent: true } | { sent: false; cooldownSeconds: number }> {
  const normalized = String(email || "").trim().toLowerCase();
  const recent = (await dbGet(
    "SELECT created_at FROM email_verification_codes WHERE email = ? ORDER BY id DESC LIMIT 1",
    normalized
  )) as any;
  if (recent?.created_at) {
    const ageSec = (Date.now() - new Date(recent.created_at).getTime()) / 1000;
    const wait = VERIFY_RESEND_COOLDOWN_SECONDS - ageSec;
    if (wait > 0) return { sent: false, cooldownSeconds: Math.ceil(wait) };
  }
  // Invalidate older outstanding codes; only the newest is valid.
  await dbRun("DELETE FROM email_verification_codes WHERE email = ?", normalized);
  const code = generateCode();
  const nowIso = new Date().toISOString();
  await dbRun(
    "INSERT INTO email_verification_codes (email, code_hash, expires_at, attempts, created_at) VALUES (?, ?, ?, 0, ?)",
    normalized,
    hashCode(code),
    codeExpiry(),
    nowIso
  );
  try {
    await sendVerificationEmail(normalized, code, purpose);
  } catch (e) {
    // A code that never left must not hold the resend cooldown: drop it so
    // "Resend" works straight away instead of after a minute of nothing.
    await dbRun("DELETE FROM email_verification_codes WHERE email = ? AND created_at = ?", normalized, nowIso);
    throw e;
  }
  return { sent: true };
}

export type CodeCheck = { ok: true } | { ok: false; reason: "expired" | "invalid" | "locked" };

/**
 * Shared guess check. Every guess first reserves one attempt with a single
 * conditional UPDATE (`attempts < max`), so overlapping requests can never
 * share a counted attempt: at most VERIFY_MAX_ATTEMPTS guesses are ever
 * compared against a code, however many arrive at once.
 */
async function checkGuess(email: string, code: string): Promise<{ result: CodeCheck; rowId?: number }> {
  const normalized = String(email || "").trim().toLowerCase();
  const row = (await dbGet(
    "SELECT id, code_hash, expires_at FROM email_verification_codes WHERE email = ? ORDER BY id DESC LIMIT 1",
    normalized
  )) as any;
  if (!row) return { result: { ok: false, reason: "invalid" } };
  if (new Date(row.expires_at).getTime() < Date.now()) {
    await dbRun("DELETE FROM email_verification_codes WHERE id = ?", row.id);
    return { result: { ok: false, reason: "expired" } };
  }
  // Reserve the attempt atomically before comparing.
  const reserved = await dbRun(
    "UPDATE email_verification_codes SET attempts = attempts + 1 WHERE id = ? AND attempts < ?",
    row.id, VERIFY_MAX_ATTEMPTS
  );
  if (!reserved.changes) {
    await dbRun("DELETE FROM email_verification_codes WHERE id = ?", row.id);
    return { result: { ok: false, reason: "locked" } };
  }
  const guess = hashCode(String(code || "").trim());
  const expected = Buffer.from(row.code_hash, "hex");
  const actual = Buffer.from(guess, "hex");
  const match = expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  if (match) return { result: { ok: true }, rowId: row.id };
  const now = (await dbGet("SELECT attempts FROM email_verification_codes WHERE id = ?", row.id)) as any;
  if (!now || now.attempts >= VERIFY_MAX_ATTEMPTS) {
    await dbRun("DELETE FROM email_verification_codes WHERE id = ?", row.id);
    return { result: { ok: false, reason: "locked" } };
  }
  return { result: { ok: false, reason: "invalid" } };
}

/** Validate a submitted code. Wrong guesses are counted; too many locks the code. */
export async function checkVerificationCode(email: string, code: string): Promise<CodeCheck> {
  return (await checkGuess(email, code)).result;
}

/**
 * Validate AND atomically consume a code. The DELETE is the atomic gate:
 * two overlapping requests with the same code can't both delete the row —
 * the loser gets 0 changes and fails. Use this (not checkVerificationCode)
 * when a successful check must immediately invalidate the code, e.g.
 * password reset.
 */
export async function consumeVerificationCode(email: string, code: string): Promise<CodeCheck> {
  const { result, rowId } = await checkGuess(email, code);
  if (!result.ok || rowId == null) return result;
  const del = await dbRun("DELETE FROM email_verification_codes WHERE id = ?", rowId);
  if (!del.changes) return { ok: false, reason: "invalid" };
  return { ok: true };
}

/** Test helper: read the latest code hash for an email (never the code itself). */
export async function latestCodeRow(email: string): Promise<any> {
  return dbGet("SELECT id, expires_at, attempts FROM email_verification_codes WHERE email = ? ORDER BY id DESC LIMIT 1", email);
}

export async function pendingCodeCount(email: string): Promise<number> {
  const rows = (await dbAll("SELECT id FROM email_verification_codes WHERE email = ?", email)) as any[];
  return rows.length;
}

/**
 * Send a general email via Resend. Used for task assignment notifications.
 * No-op (logs) when RESEND_API_KEY is not configured.
 */
export async function sendEmail(to: string, subject: string, html: string): Promise<void> {
  const key = process.env.RESEND_API_KEY;
  if (!key) {
    console.log(`[email] (no RESEND_API_KEY) to ${to}: ${subject}`);
    return;
  }
  const res = await resendFetch({
    method: "POST",
    headers: {
      "Authorization": `Bearer ${key}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: emailFrom(),
      to: [to],
      subject,
      html,
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    const err = `Email send failed (${res.status}): ${body.slice(0, 200)}`;
    recordEmailResult(err);
    throw new Error(err);
  }
  recordEmailResult(null);
}

// Task fields, names and team names are user-controlled — escape them so a
// teammate can't inject HTML/links into an email sent from our domain.
export function escapeHtml(v: string): string {
  return String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string));
}

/** A task as the app's task sheet shows it: its title and description on a raised panel, and under a hairline its
 *  facts side by side (due, who assigned it, the workspace), stacked on a phone. Empty facts are left out. */
export function taskAssignedEmailHtml(rawTitle: string, rawDescription: string, rawDueDate: string, rawTeamName: string, rawAssignerName: string): string {
  const facts = [["Due", rawDueDate], ["From", rawAssignerName], ["Workspace", rawTeamName]].filter(([, v]) => v && v.trim());
  const fact = ([label, value]: string[], i: number) => `<td valign="top"${att(i ? { l: "line" } : {}, `${i ? "border-left:1px solid;" : ""}padding:12px 16px`, i === facts.length - 1 ? "cs-fact cs-fact-last" : "cs-fact")}>
<div${att({ c: "muted" }, `font-family:${FONT};font-size:12px;line-height:16px;font-weight:500`)}>${escapeHtml(label)}</div>
<div${att({ c: "text" }, `margin-top:3px;font-family:${FONT};font-size:14px;line-height:20px;font-weight:600`)}>${escapeHtml(value)}</div></td>`;
  const card = `<table ${TABLE}${att({ b: "raised", l: "line" }, "margin:24px 0 0;border:1px solid;border-radius:12px;border-collapse:separate;border-spacing:0")} bgcolor="${C.raised}">
<tr><td style="padding:16px 16px 14px">
<div${att({ c: "text" }, `font-family:${DISPLAY};font-size:19px;line-height:25px;font-weight:600`)}>${escapeHtml(rawTitle)}</div>
${rawDescription.trim() ? `<div${att({ c: "body" }, `margin-top:6px;font-family:${FONT};font-size:14px;line-height:21px`)}>${escapeHtml(rawDescription)}</div>` : ""}
</td></tr>
${facts.length ? `<tr><td${att({ l: "line" }, "border-top:1px solid;padding:0")}><table ${TABLE} style="table-layout:fixed"><tr>${facts.map(fact).join("")}</tr></table></td></tr>` : ""}
</table>`;
  return emailTemplate({
    preheader: `${rawAssignerName} assigned you: ${rawTitle}`,
    title: "You have a new task",
    intro: `${escapeHtml(rawAssignerName)} assigned you a task in ${escapeHtml(rawTeamName)}.`,
    body: card,
    cta: { label: "Open your tasks", href: appUrl("/tasks") },
    footnote: "You're getting this because a teammate assigned you a task in Control Point.",
  });
}
/**
 * Notify assignees by email when a task is assigned. Best-effort — failures
 * are logged, never block task creation.
 */
export async function notifyTaskAssignees(taskId: number, taskTitle: string, taskDescription: string, dueDate: string, teamId: number, assignerMemberId: number, assigneeIds: number[]): Promise<void> {
  try {
    if (!assigneeIds.length) return;
    const team = (await dbGet("SELECT name FROM teams WHERE id = ?", teamId)) as any;
    const assigner = (await dbGet("SELECT name FROM members WHERE id = ?", assignerMemberId)) as any;
    const teamName = team?.name || "your team";
    const assignerName = assigner?.name || "Someone";
    for (const mid of assigneeIds) {
      if (mid === assignerMemberId) continue; // don't email self
      const m = (await dbGet("SELECT email, name FROM members WHERE id = ?", mid)) as any;
      if (!m?.email) continue;
      await sendEmail(
        m.email,
        `New task assigned: ${taskTitle}`,
        taskAssignedEmailHtml(taskTitle, taskDescription || "", dueDate || "", teamName, assignerName)
      ).catch((e) => console.error(`[email] task notify failed for ${m.email}:`, e.message));
    }
  } catch (e: any) {
    console.error("[email] notifyTaskAssignees failed:", e.message);
  }
}
