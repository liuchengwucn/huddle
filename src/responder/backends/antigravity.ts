import { isSafeSessionId } from "../../core/audit.js";
import type { MachineConfig } from "../../config.js";
import { OUTPUT_SCHEMA } from "../output.js";
import type { RunResult } from "../runner.js";
import { BackendError, type Backend, type BackendRun } from "./types.js";

interface Parsed {
  sessionId: string | null;
  result: Record<string, any> | null;
}

const nonEmpty = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

/** Parses the NDJSON event stream of `agy --output-format stream-json` (stdout, one event per line). */
function parseEvents(stdout: string): Parsed {
  const out: Parsed = { sessionId: null, result: null };
  for (const line of stdout.split("\n")) {
    let ev: Record<string, any>;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (!ev || typeof ev !== "object") continue;
    if (ev.event === "init") out.sessionId = nonEmpty(ev.conversation_id) ?? out.sessionId;
    if (ev.event === "result" && ev.result && typeof ev.result === "object") {
      out.result = ev.result;
      out.sessionId = nonEmpty(ev.result.conversation_id) ?? out.sessionId;
    }
  }
  return out;
}

export function antigravityBackend(cfg: MachineConfig): Backend {
  const command = cfg.command ?? ["agy"];
  return {
    name: "antigravity",
    command,
    // Verified empirically (agy 1.5.27): `-p -` takes "-" as the prompt instead of reading stdin, and a long prompt
    // must not go through argv, so the prompt is sent as one stream-json message on stdin; that input format
    // requires stream-json output, whose first event (init) carries the conversation id even if the run is killed.
    argv: ({ resumeSessionId: rid }) => [
      ...command,
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--json-schema", JSON.stringify(OUTPUT_SCHEMA),
      "--dangerously-skip-permissions",
      // Message content must never expand into a slash command such as /learn, which writes rule files.
      "--disable-slash-commands",
      ...(rid && isSafeSessionId(rid) ? ["--conversation", rid] : []),
      "-p", "",
    ],
    stdin: (prompt) => `${JSON.stringify({ event: "user", message: { role: "user", content: prompt } })}\n`,
    killedSessionId: (r) => parseEvents(r.stdout).sessionId,
    parse(r: RunResult): BackendRun {
      if (r.spawnError) throw new BackendError(`Cannot start ${command[0]}: ${r.spawnError}`);
      if (r.timedOut) throw new BackendError("timed out");
      const { sessionId, result } = parseEvents(r.stdout);
      const err = nonEmpty(result?.error);
      if (r.exitCode !== 0) {
        const detail = err ? `error: ${err.slice(-1000)} | ` : "";
        throw new BackendError(`exit code ${r.exitCode}: ${detail}stderr: ${r.stderr.slice(-1000)} | stdout: ${r.stdout.slice(-1000)}`);
      }
      if (!result) throw new BackendError("antigravity output contains no result event");
      if (result.status !== "SUCCESS") throw new BackendError(`antigravity reported ${String(result.status)}${err ? `: ${err.slice(-1000)}` : ""}`);
      const structured = result.structured_output;
      const text =
        structured !== undefined && structured !== null
          ? JSON.stringify(structured)
          : typeof result.response === "string" ? result.response : "";
      return { sessionId, text };
    },
  };
}
