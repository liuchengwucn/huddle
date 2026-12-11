import { describe, expect, it } from "vitest";
import { antigravityBackend } from "../../src/responder/backends/antigravity.js";
import { backendForCommand } from "../../src/responder/backends/index.js";
import { OUTPUT_SCHEMA } from "../../src/responder/output.js";
import type { RunResult } from "../../src/responder/runner.js";

const cfg = { permission_mode: "auto" as const, limits: { rounds_per_thread: 8, replies_per_hour: 20, timeout_minutes: 10 } };
const run = (stdout: string, exitCode: number | null = 0, timedOut = false): RunResult => ({ exitCode, stdout, stderr: "boom", timedOut, truncated: false, durationMs: 1 });
const lines = (evs: unknown[]) => evs.map((e) => JSON.stringify(e)).join("\n");

// Event shapes captured from agy 1.5.27 (`--input-format stream-json --output-format stream-json --json-schema ...`).
const ID = "04641a5f-faa1-461d-a93a-50672da1473e";
const init = { event: "init", conversation_id: ID, init: { cwd: "/tmp", tools: ["view_file"], permission_mode: "always-proceed" } };
const events = lines([
  init,
  { event: "step_update", step_update: { conversation_id: ID, step_index: 0, state: "DONE", step_type: "user_input" } },
  { event: "step_update", step_update: { conversation_id: ID, step_index: 1, state: "DONE", step_type: "agent_response", text_delta: '{"body_md":"pong","kind":"reply"}\n' } },
  { event: "result", result: { conversation_id: ID, status: "SUCCESS", response: '{"body_md":"pong","kind":"reply"}\n', num_turns: 1, structured_output: { body_md: "pong", kind: "reply" } } },
]);
const failed = lines([
  init,
  { event: "result", result: { conversation_id: ID, status: "ERROR", response: "", error: 'stream input "user" message is missing the "message" field', finished_reason: "error" } },
]);
const FIXED = ["agy", "--input-format", "stream-json", "--output-format", "stream-json", "--json-schema", JSON.stringify(OUTPUT_SCHEMA), "--dangerously-skip-permissions", "--disable-slash-commands"];

describe("antigravity backend", () => {
  it("builds argv for fresh and resumed runs, with the prompt left to stdin", () => {
    const b = antigravityBackend(cfg);
    expect(b.argv({ resumeSessionId: null, newSessionId: "ignored" })).toEqual([...FIXED, "-p", ""]);
    expect(b.argv({ resumeSessionId: ID })).toEqual([...FIXED, "--conversation", ID, "-p", ""]);
    expect(b.argv({ resumeSessionId: "--evil" })).toEqual([...FIXED, "-p", ""]);
    expect(antigravityBackend({ ...cfg, command: ["/x/wrap", "a"] }).argv({ resumeSessionId: null }).slice(0, 3)).toEqual(["/x/wrap", "a", "--input-format"]);
  });

  it("wraps the prompt as one stream-json user message", () => {
    const s = antigravityBackend(cfg).stdin!('line1\nline2 "q"');
    expect(s.endsWith("\n")).toBe(true);
    expect(s.trimEnd().split("\n")).toHaveLength(1);
    expect(JSON.parse(s)).toEqual({ event: "user", message: { role: "user", content: 'line1\nline2 "q"' } });
  });

  it("prefers structured_output and falls back to response", () => {
    const b = antigravityBackend(cfg);
    expect(b.parse(run("noise\n" + events))).toEqual({ sessionId: ID, text: '{"body_md":"pong","kind":"reply"}' });
    const plain = lines([init, { event: "result", result: { conversation_id: ID, status: "SUCCESS", response: "hi" } }]);
    expect(b.parse(run(plain))).toEqual({ sessionId: ID, text: "hi" });
  });

  it("throws on error status, failure exit, missing result, timeout and spawn error", () => {
    const b = antigravityBackend(cfg);
    expect(() => b.parse(run(failed, 0))).toThrow(/reported ERROR: stream input/);
    expect(() => b.parse(run(failed, 1))).toThrow(/exit code 1: error: stream input.*stderr: boom/);
    expect(() => b.parse(run(lines([init])))).toThrow(/no result event/);
    expect(() => b.parse(run(events, null, true))).toThrow(/timed out/);
    expect(() => b.parse({ ...run(""), spawnError: "ENOENT" })).toThrow(/Cannot start agy/);
  });

  it("recovers the conversation id of a killed run from the init event", () => {
    const b = antigravityBackend(cfg);
    expect(b.killedSessionId(run(lines([init]) + '\n{"event":"step_upd', null, true), null)).toBe(ID);
    expect(b.killedSessionId(run(lines([{ event: "init", conversation_id: "" }]), null, true), null)).toBeNull();
    expect(b.killedSessionId(run("", null, true), null)).toBeNull();
  });
});

describe("backend inferred from command", () => {
  it("maps command file names to backends", () => {
    expect(backendForCommand("/opt/homebrew/bin/agy")).toBe("antigravity");
    expect(backendForCommand("/home/me/bin/antigravity-on-devbox")).toBe("antigravity");
    expect(backendForCommand("codex")).toBe("codex");
    expect(backendForCommand("/home/me/bin/claude-on-devbox")).toBe("claude");
  });
});
