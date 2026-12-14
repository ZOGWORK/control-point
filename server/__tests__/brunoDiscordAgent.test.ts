/**
 * POST /internal/bruno/agent-step: one model step of Control Scout's Discord agent (server/brunoDiscordAgent.ts,
 * contract in the header of server/sharedAccounts.ts). The model is always a fake here; no test reaches Anthropic.
 */
import http from "http";
import express from "express";
import { describe, it, expect, afterEach, vi } from "vitest";
import { createSharedAccounts } from "../sharedAccounts";
import { AgentStepError, DEFAULT_AGENT_MODEL, MAX_AGENT_IMAGE_DATA, MAX_AGENT_IMAGES, agentRequest, runAgentStep, validateAgentPacket } from "../brunoDiscordAgent";

const KEY = "test-internal-key-0123456789-abcdefghijklmnop";
const TOOL = { name: "open_page", description: "Read a controlscout.org page.", input_schema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] } };
const packet = (extra: Record<string, unknown> = {}) => ({ system: "You are Bruno.", tools: [TOOL], messages: [{ role: "user", content: "who should i watch at USNJNEM6" }], ...extra });
const answer = { content: [{ type: "text" as const, text: "Watch 6980." }], stopReason: "end_turn", model: DEFAULT_AGENT_MODEL, usage: { inputTokens: 10, outputTokens: 3, cacheReadTokens: null } };

const servers: http.Server[] = [];
afterEach(async () => { await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r)))); });

async function boot(opts: { env?: Record<string, string>; step?: any } = {}) {
  const shared = createSharedAccounts({
    dbGet: async () => null, dbAll: async () => [], dbRun: async () => ({ changes: 0, lastInsertRowid: 0 }),
    sessionEmail: async () => null, countAdmins: async () => 0, removeMembership: async () => {},
    brunoAgentStep: opts.step, env: opts.env ?? { CONTROL_SCOUT_INTERNAL_KEY: KEY },
  });
  const app = express();
  app.use("/internal", shared.internalRouter());
  const server = http.createServer(app);
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as any).port;
  return async (body: unknown, key: string | null = KEY) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (key !== null) headers["x-internal-key"] = key;
    const r = await fetch(`http://127.0.0.1:${port}/internal/bruno/agent-step`, { method: "POST", headers, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
}

describe("the route", () => {
  it("is 404 without the internal key configured and 401 on a wrong key, never calling the model", async () => {
    const step = vi.fn();
    expect((await (await boot({ env: {}, step }))(packet())).status).toBe(404);
    const post = await boot({ step });
    expect((await post(packet(), "wrong-key")).status).toBe(401);
    expect(step).not.toHaveBeenCalled();
  });

  it("answers the model's turn for a valid step", async () => {
    const step = vi.fn(async () => answer);
    const r = await (await boot({ step }))(packet());
    expect(r.status).toBe(200);
    expect(r.body).toEqual(answer);
    expect((step.mock.calls as any)[0][0].messages[0]).toEqual({ role: "user", content: [{ type: "text", text: "who should i watch at USNJNEM6" }] });
  });

  it("refuses a bad packet with its field, and is 503 with no model wired", async () => {
    const post = await boot({ step: vi.fn(async () => answer) });
    expect((await post(packet({ system: "" }))).body).toEqual({ error: "invalid_packet", field: "system" });
    expect((await (await boot())(packet())).status).toBe(503);
  });

  it("passes the model's own failure status through", async () => {
    const post = await boot({ step: vi.fn(async () => { throw new AgentStepError(504, "ai_timeout", "slow"); }) });
    expect(await post(packet())).toEqual({ status: 504, body: { error: "ai_timeout" } });
  });

  it("takes a long reply chain with its tool results, past the other routes' 16 KB body", async () => {
    const step = vi.fn(async () => answer);
    const big = "x".repeat(50_000);
    const messages = [
      { role: "user", content: "who should i watch" },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "open_page", input: { url: "/events/2026/USNJNEM6" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: big }] },
    ];
    expect((await (await boot({ step }))(packet({ messages }))).status).toBe(200);
  });
});

describe("validateAgentPacket", () => {
  const msgs = (...m: unknown[]) => packet({ messages: m });
  it("requires every tool call to be answered in the next message, and results to answer a call", () => {
    const call = { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "open_page", input: {} }] };
    expect(validateAgentPacket(msgs({ role: "user", content: "q" }, call, { role: "user", content: "no result" })).ok).toBe(false);
    expect(validateAgentPacket(msgs({ role: "user", content: "q" }, call, { role: "user", content: [{ type: "tool_result", tool_use_id: "t9", content: "x" }] })).ok).toBe(false);
    expect(validateAgentPacket(msgs({ role: "user", content: "q" }, call, { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "x" }] })).ok).toBe(true);
  });
  it("refuses a call to a tool it wasn't given, alternating roles broken, and an assistant turn last", () => {
    expect(validateAgentPacket(msgs({ role: "user", content: "q" }, { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "rm_rf", input: {} }] }, { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "x" }] })).ok).toBe(false);
    expect(validateAgentPacket(msgs({ role: "user", content: "a" }, { role: "user", content: "b" })).ok).toBe(false);
    expect(validateAgentPacket(msgs({ role: "user", content: "a" }, { role: "assistant", content: "b" })).ok).toBe(false);
  });
  it("takes images as Discord links, in user turns, at most four", () => {
    const img = (url: string) => ({ type: "image", source: { type: "url", url } });
    expect(validateAgentPacket(msgs({ role: "user", content: [img("https://cdn.discordapp.com/attachments/1/2/a.png"), { type: "text", text: "read this" }] })).ok).toBe(true);
    expect(validateAgentPacket(msgs({ role: "user", content: [img("https://evil.example/a.png")] })).ok).toBe(false);
    const many = Array.from({ length: MAX_AGENT_IMAGES + 1 }, () => img("https://media.discordapp.net/attachments/1/2/a.png"));
    expect(validateAgentPacket(msgs({ role: "user", content: many })).ok).toBe(false);
  });
  it("takes a page picture as its own bytes, base64, under a cap for each and for all of them", () => {
    const pic = (media_type: string, data: string) => ({ type: "image", source: { type: "base64", media_type, data } });
    expect(validateAgentPacket(msgs({ role: "user", content: [pic("image/jpeg", "AQID"), { type: "text", text: "read this" }] })).ok).toBe(true);
    // Three full pages fit: a scan of a scouting sheet, read the way a person reads it.
    const pages = Array.from({ length: 3 }, () => pic("image/jpeg", "A".repeat(300_000)));
    expect(validateAgentPacket(msgs({ role: "user", content: pages })).ok).toBe(true);
    expect(validateAgentPacket(msgs({ role: "user", content: [pic("application/pdf", "AQID")] })).ok).toBe(false);
    expect(validateAgentPacket(msgs({ role: "user", content: [pic("image/jpeg", "not base64!")] })).ok).toBe(false);
    expect(validateAgentPacket(msgs({ role: "user", content: [pic("image/jpeg", "A".repeat(MAX_AGENT_IMAGE_DATA + 1))] })).ok).toBe(false);
    // Four full pages do not: the pictures together have their own ceiling.
    expect(validateAgentPacket(msgs({ role: "user", content: Array.from({ length: 4 }, () => pic("image/jpeg", "A".repeat(300_000))) })).ok).toBe(false);
  });
  it("bounds tools, tokens and effort, and drops unknown fields", () => {
    expect(validateAgentPacket(packet({ tools: [TOOL, TOOL] })).ok).toBe(false);
    expect(validateAgentPacket(packet({ tools: [{ ...TOOL, name: "Bad Name" }] })).ok).toBe(false);
    expect(validateAgentPacket(packet({ maxTokens: 100_000 })).ok).toBe(false);
    expect(validateAgentPacket(packet({ effort: "max" })).ok).toBe(false);
    const r = validateAgentPacket(packet({ model: "claude-something-else", extra: 1 }));
    expect(r.ok && Object.keys(r.value)).toEqual(["system", "messages", "tools", "maxTokens", "effort"]);
  });
});

describe("runAgentStep", () => {
  const env = { ANTHROPIC_API_KEY: "k" };
  const valid = () => { const r = validateAgentPacket(packet()); if (!r.ok) throw new Error(r.error); return r.value; };
  it("asks Control Point's model (never the caller's) with the system prompt and tools cached", () => {
    const req = agentRequest({ ...env, BRUNO_AGENT_MODEL: "claude-x" }, valid()) as any;
    expect(req.model).toBe("claude-x");
    expect(agentRequest(env, valid()).model).toBe(DEFAULT_AGENT_MODEL);
    expect(req.system[0].cache_control).toEqual({ type: "ephemeral" });
    expect(req.tools.at(-1).cache_control).toEqual({ type: "ephemeral" });
  });
  it("returns text and tool calls only, with usage", async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ model: "m", stop_reason: "tool_use", usage: { input_tokens: 5, output_tokens: 2, cache_read_input_tokens: 4 },
      content: [{ type: "thinking", thinking: "…" }, { type: "text", text: "Looking." }, { type: "tool_use", id: "toolu_1", name: "open_page", input: { url: "/x" } }] }), { status: 200 }));
    const r = await runAgentStep(env, valid(), fetcher as any);
    expect(r.content).toEqual([{ type: "text", text: "Looking." }, { type: "tool_use", id: "toolu_1", name: "open_page", input: { url: "/x" } }]);
    expect(r.usage).toEqual({ inputTokens: 5, outputTokens: 2, cacheReadTokens: 4 });
  });
  it("fails clearly: no key, a rate limit, a refusal", async () => {
    await expect(runAgentStep({}, valid())).rejects.toMatchObject({ status: 503 });
    await expect(runAgentStep(env, valid(), (async () => new Response("{}", { status: 429 })) as any)).rejects.toMatchObject({ status: 429, code: "rate_limited" });
    await expect(runAgentStep(env, valid(), (async () => new Response(JSON.stringify({ stop_reason: "refusal", content: [] }), { status: 200 })) as any)).rejects.toMatchObject({ code: "ai_refused" });
  });
});
