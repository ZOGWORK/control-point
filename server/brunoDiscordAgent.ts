/**
 * One step of Control Scout's Discord agent (POST /internal/bruno/agent-step, contract in the header of
 * server/sharedAccounts.ts).
 *
 * Scout's bot runs the agent loop itself, next to the site's data: it holds the tools (typed, read-only reads of
 * controlscout.org's own JSON, an `open_page` for any link a person sends), runs them, checks every number in the
 * answer against what they returned, and posts. What it can't do is call the model, because the model keys live
 * here. So each step of its loop is one call to this route: the system prompt, the conversation so far (the person's
 * messages, the model's tool calls and Scout's tool results, images a person attached, a scan's page pictures) and the
 * tool definitions go in;
 * the model's next turn (text and/or tool calls) comes back. Nothing is run here and nothing is kept.
 *
 * Anthropic only (native tool use; Gemini's tool format differs and the chat path keeps its Gemini-first policy).
 * The model is Control Point's choice (BRUNO_AGENT_MODEL, the latest and most capable Claude by default), never the
 * caller's. Every call is logged in ai_usage as endpoint "discord-agent" under the system actor.
 *
 * Pure (no DB, no network) except `runAgentStep`, which takes the fetcher: the packet check and the request it builds
 * are testable on their own.
 */

export const DEFAULT_AGENT_MODEL = "claude-opus-5-5";
export const AGENT_TIMEOUT_MS = 60_000;
export const MAX_AGENT_SYSTEM = 40_000;
export const MAX_AGENT_MESSAGES = 80;
export const MAX_AGENT_TOOLS = 40;
export const MAX_AGENT_TOOL_SCHEMA = 6_000;
export const MAX_AGENT_TEXT = 60_000;
/** The whole packet as JSON: a long reply chain with its tool results, and a scan's page pictures (image bytes). */
export const MAX_AGENT_PACKET = 1_600_000;
export const MAX_AGENT_IMAGES = 4;
/** One image sent as bytes, base64: a page of a scanned PDF (Scout caps a page at 300 KB of JPEG). */
export const MAX_AGENT_IMAGE_DATA = 420_000;
/** All the image bytes of one packet together: two or three pages, never a photo album. */
export const MAX_AGENT_IMAGES_DATA = 1_050_000;
export const MAX_AGENT_OUTPUT_TOKENS = 4096;
/** A linked image may only be Discord's own attachment link: the model fetches it, so nothing else may be named. */
const IMAGE_HOSTS = /^https:\/\/(?:cdn\.discordapp\.com|media\.discordapp\.net)\//;
/** The picture types the model takes, and the shape of base64 as JSON carries it. */
const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const TOOL_NAME = /^[a-z][a-z0-9_]{0,39}$/;
const TOOL_ID = /^[A-Za-z0-9_-]{1,80}$/;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
const jsonSize = (v: unknown) => { try { return JSON.stringify(v).length; } catch { return Infinity; } };

export type AgentBlock =
  | { type: "text"; text: string }
  | { type: "image"; source: { type: "url"; url: string } | { type: "base64"; media_type: string; data: string } }
  | { type: "tool_use"; id: string; name: string; input: Obj }
  | { type: "tool_result"; tool_use_id: string; content: string; is_error?: boolean };
export interface AgentMessage { role: "user" | "assistant"; content: AgentBlock[] }
export interface AgentTool { name: string; description: string; input_schema: Obj }
export interface AgentPacket { system: string; messages: AgentMessage[]; tools: AgentTool[]; maxTokens: number; effort: "low" | "medium" | "high" }
export interface AgentStepAnswer {
  content: ({ type: "text"; text: string } | { type: "tool_use"; id: string; name: string; input: Obj })[];
  stopReason: string;
  model: string;
  usage: { inputTokens: number | null; outputTokens: number | null; cacheReadTokens: number | null };
}

/** A failed step: `status` is what the route answers (429 rate limit, 502 refused or failed, 504 timeout). */
export class AgentStepError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

function checkBlock(b: unknown, role: "user" | "assistant", where: string): { ok: true; block: AgentBlock; error?: undefined } | { ok: false; error: string; block?: undefined } {
  if (!isObj(b)) return { ok: false, error: where };
  if (b.type === "text") {
    if (typeof b.text !== "string" || !b.text.trim() || b.text.length > MAX_AGENT_TEXT) return { ok: false, error: where };
    return { ok: true, block: { type: "text", text: b.text } };
  }
  if (b.type === "image" && role === "user") {
    const s = b.source as Obj | undefined;
    if (!isObj(s)) return { ok: false, error: where };
    if (s.type === "url") {
      if (typeof s.url !== "string" || s.url.length > 2000 || !IMAGE_HOSTS.test(s.url)) return { ok: false, error: where };
      return { ok: true, block: { type: "image", source: { type: "url", url: s.url } } };
    }
    // A page of a scanned PDF has no Discord link of its own: Scout sends the picture's own bytes, under a cap.
    if (s.type === "base64") {
      if (typeof s.media_type !== "string" || !IMAGE_TYPES.has(s.media_type)) return { ok: false, error: where };
      if (typeof s.data !== "string" || !s.data || s.data.length > MAX_AGENT_IMAGE_DATA || !BASE64.test(s.data)) return { ok: false, error: where };
      return { ok: true, block: { type: "image", source: { type: "base64", media_type: s.media_type, data: s.data } } };
    }
    return { ok: false, error: where };
  }
  if (b.type === "tool_use" && role === "assistant") {
    if (typeof b.id !== "string" || !TOOL_ID.test(b.id) || typeof b.name !== "string" || !TOOL_NAME.test(b.name) || !isObj(b.input) || jsonSize(b.input) > 4000) return { ok: false, error: where };
    return { ok: true, block: { type: "tool_use", id: b.id, name: b.name, input: b.input } };
  }
  if (b.type === "tool_result" && role === "user") {
    if (typeof b.tool_use_id !== "string" || !TOOL_ID.test(b.tool_use_id) || typeof b.content !== "string" || b.content.length > MAX_AGENT_TEXT) return { ok: false, error: where };
    return { ok: true, block: { type: "tool_result", tool_use_id: b.tool_use_id, content: b.content || "(empty)", ...(b.is_error === true ? { is_error: true } : {}) } };
  }
  return { ok: false, error: where };
}

/**
 * Scout's step: `{ system, messages, tools, maxTokens?, effort? }`, bounded, in Anthropic's message shape with only the
 * block types an agent step needs (text; images by Discord URL; tool calls and their results). Unknown fields are
 * dropped, never sent on. Every tool call must be answered by a result in the next message, as the API requires, so a
 * broken chain is refused here with a clear field rather than as an upstream 400.
 */
export function validateAgentPacket(body: unknown): { ok: true; value: AgentPacket; error?: undefined } | { ok: false; error: string; value?: undefined } {
  if (!isObj(body)) return { ok: false, error: "invalid_body" };
  if (jsonSize(body) > MAX_AGENT_PACKET) return { ok: false, error: "packet_too_large" };
  const { system, messages, tools } = body;
  if (typeof system !== "string" || !system.trim() || system.length > MAX_AGENT_SYSTEM) return { ok: false, error: "system" };
  if (!Array.isArray(tools) || tools.length > MAX_AGENT_TOOLS) return { ok: false, error: "tools" };
  const seen = new Set<string>();
  const cleanTools: AgentTool[] = [];
  for (const [i, t] of tools.entries()) {
    if (!isObj(t) || typeof t.name !== "string" || !TOOL_NAME.test(t.name) || seen.has(t.name) || typeof t.description !== "string"
      || !t.description.trim() || t.description.length > 3000 || !isObj(t.input_schema) || t.input_schema.type !== "object" || jsonSize(t.input_schema) > MAX_AGENT_TOOL_SCHEMA) {
      return { ok: false, error: `tools[${i}]` };
    }
    seen.add(t.name);
    cleanTools.push({ name: t.name, description: t.description, input_schema: t.input_schema });
  }
  if (!Array.isArray(messages) || !messages.length || messages.length > MAX_AGENT_MESSAGES) return { ok: false, error: "messages" };
  const out: AgentMessage[] = [];
  let images = 0;
  let imageData = 0;
  for (const [i, m] of messages.entries()) {
    if (!isObj(m) || (m.role !== "user" && m.role !== "assistant")) return { ok: false, error: `messages[${i}]` };
    const raw = typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content;
    if (!Array.isArray(raw) || !raw.length || raw.length > 60) return { ok: false, error: `messages[${i}]` };
    const content: AgentBlock[] = [];
    for (const [j, b] of raw.entries()) {
      const r = checkBlock(b, m.role, `messages[${i}].content[${j}]`);
      if (!r.ok) return { ok: false, error: r.error };
      if (r.block.type === "image") {
        if (++images > MAX_AGENT_IMAGES) return { ok: false, error: `messages[${i}].content[${j}]` };
        if (r.block.source.type === "base64") {
          imageData += r.block.source.data.length;
          if (imageData > MAX_AGENT_IMAGES_DATA) return { ok: false, error: `messages[${i}].content[${j}]` };
        }
      }
      if (r.block.type === "tool_use" && !seen.has(r.block.name)) return { ok: false, error: `messages[${i}].content[${j}]` };
      content.push(r.block);
    }
    out.push({ role: m.role, content });
  }
  if (out[0].role !== "user" || out[out.length - 1].role !== "user") return { ok: false, error: "messages" };
  for (let i = 1; i < out.length; i++) if (out[i].role === out[i - 1].role) return { ok: false, error: `messages[${i}]` };
  // Every tool call is answered in the very next message, and every result answers a call just made.
  for (let i = 0; i < out.length; i++) {
    const calls = out[i].content.filter((b) => b.type === "tool_use").map((b) => (b as { id: string }).id);
    const results = (out[i + 1]?.content ?? []).filter((b) => b.type === "tool_result").map((b) => (b as { tool_use_id: string }).tool_use_id);
    if (out[i].role === "assistant" && (calls.length !== results.length || calls.some((id) => !results.includes(id)))) return { ok: false, error: `messages[${i + 1}]` };
    if (out[i].role === "user" && i > 0) {
      const own = out[i].content.filter((b) => b.type === "tool_result").map((b) => (b as { tool_use_id: string }).tool_use_id);
      const asked = out[i - 1].content.filter((b) => b.type === "tool_use").map((b) => (b as { id: string }).id);
      if (own.some((id) => !asked.includes(id))) return { ok: false, error: `messages[${i}]` };
    }
  }
  const maxTokens = body.maxTokens == null ? 2000 : Number(body.maxTokens);
  if (!Number.isInteger(maxTokens) || maxTokens < 64 || maxTokens > MAX_AGENT_OUTPUT_TOKENS) return { ok: false, error: "maxTokens" };
  const effort = body.effort == null ? "medium" : body.effort;
  if (effort !== "low" && effort !== "medium" && effort !== "high") return { ok: false, error: "effort" };
  return { ok: true, value: { system, messages: out, tools: cleanTools, maxTokens, effort } };
}

type Env = Record<string, string | undefined>;
export const agentConfigured = (env: Env) => !!String(env.ANTHROPIC_API_KEY || "").trim();
export const agentModel = (env: Env) => String(env.BRUNO_AGENT_MODEL || "").trim() || DEFAULT_AGENT_MODEL;

/** The Messages API request for one step. The system prompt and the tool list are the same on every step of every
 *  question, so both are marked for prompt caching: a step re-reads them from the cache instead of paying for them. */
export function agentRequest(env: Env, p: AgentPacket): Obj {
  const tools = p.tools.map((t, i) => (i === p.tools.length - 1 ? { ...t, cache_control: { type: "ephemeral" } } : t));
  return {
    model: agentModel(env),
    max_tokens: p.maxTokens,
    system: [{ type: "text", text: p.system, cache_control: { type: "ephemeral" } }],
    messages: p.messages,
    ...(tools.length ? { tools } : {}),
    fallbacks: "default",
    output_config: { effort: p.effort },
  };
}

/** One step: the model's next turn, its text and tool calls only. */
export async function runAgentStep(env: Env, p: AgentPacket, fetcher: typeof fetch = fetch, signal?: AbortSignal): Promise<AgentStepAnswer> {
  if (!agentConfigured(env)) throw new AgentStepError(503, "ai_unavailable", "Anthropic is not configured on this Control Point server.");
  const base = env.ANTHROPIC_API_BASE || "https://api.anthropic.com/v1";
  let res: Response;
  let text = "";
  try {
    const timeout = AbortSignal.timeout(AGENT_TIMEOUT_MS);
    res = await fetcher(`${base}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": String(env.ANTHROPIC_API_KEY).trim(), "anthropic-version": "2023-06-01", "anthropic-beta": "server-side-fallback-2026-07-01" },
      body: JSON.stringify(agentRequest(env, p)),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    text = await res.text();
  } catch (e: any) {
    if (e?.name === "TimeoutError") throw new AgentStepError(504, "ai_timeout", `Anthropic did not answer within ${AGENT_TIMEOUT_MS / 1000} seconds.`);
    throw new AgentStepError(502, "ai_failed", "Could not reach Anthropic.");
  }
  if (!res.ok) {
    // The upstream's own error type only (never its body): enough to tell a bad request from an outage.
    let kind = "";
    try { kind = String(JSON.parse(text)?.error?.type ?? "").slice(0, 60); } catch { /* not JSON */ }
    throw new AgentStepError(res.status === 429 ? 429 : 502, res.status === 429 ? "rate_limited" : "ai_failed", `Anthropic answered ${res.status}${kind ? ` (${kind})` : ""}.`);
  }
  let body: any;
  try { body = JSON.parse(text); } catch { throw new AgentStepError(502, "ai_failed", "Anthropic sent an unreadable response."); }
  if (body?.stop_reason === "refusal") throw new AgentStepError(502, "ai_refused", "Anthropic declined the request.");
  const content: AgentStepAnswer["content"] = [];
  for (const b of Array.isArray(body?.content) ? body.content : []) {
    if (b?.type === "text" && typeof b.text === "string" && b.text) content.push({ type: "text", text: b.text });
    else if (b?.type === "tool_use" && typeof b.id === "string" && typeof b.name === "string") content.push({ type: "tool_use", id: b.id, name: b.name, input: isObj(b.input) ? b.input : {} });
  }
  return {
    content,
    stopReason: String(body?.stop_reason ?? "unknown"),
    model: String(body?.model ?? agentModel(env)),
    usage: { inputTokens: body?.usage?.input_tokens ?? null, outputTokens: body?.usage?.output_tokens ?? null, cacheReadTokens: body?.usage?.cache_read_input_tokens ?? null },
  };
}
