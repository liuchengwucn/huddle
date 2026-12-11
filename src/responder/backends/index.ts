import { spawnSync } from "node:child_process";
import path from "node:path";
import type { BackendName, MachineConfig } from "../../config.js";
import { HuddleError } from "../../errors.js";
import { antigravityBackend } from "./antigravity.js";
import { claudeBackend } from "./claude.js";
import { codexBackend } from "./codex.js";
import type { Backend } from "./types.js";

const works = (cmd: string) => spawnSync(cmd, ["--version"], { timeout: 30_000, encoding: "utf8" }).status === 0;

/** Auto-detection order when neither backend nor command is configured. */
const DEFAULT_COMMANDS: [BackendName, string][] = [["claude", "claude"], ["codex", "codex"], ["antigravity", "agy"]];

/** Backend implied by a configured command's file name; anything unrecognized is treated as claude. */
export function backendForCommand(cmd: string): BackendName {
  const base = path.basename(cmd).toLowerCase();
  if (base.includes("codex")) return "codex";
  if (base.includes("agy") || base.includes("antigravity")) return "antigravity";
  return "claude";
}

export function selectBackend(cfg: MachineConfig): Backend {
  let name = cfg.backend;
  if (!name) {
    if (cfg.command) name = backendForCommand(cfg.command[0]);
    else {
      name = DEFAULT_COMMANDS.find(([, cmd]) => works(cmd))?.[0];
      if (!name) throw new HuddleError("Cannot find a claude, codex or agy command; set backend and command in ~/.config/huddle/config.yml.");
    }
  }
  if (name === "codex") return codexBackend(cfg);
  if (name === "antigravity") return antigravityBackend(cfg);
  return claudeBackend(cfg);
}

/** How to tell each CLI apart: `agy --version` prints only the version number, so its --help banner is checked instead. */
export const IDENTITY: Record<BackendName, { args: string[]; pattern: RegExp; expected: string }> = {
  claude: { args: ["--version"], pattern: /Claude Code/, expected: "Claude Code" },
  codex: { args: ["--version"], pattern: /codex/i, expected: "codex" },
  antigravity: { args: ["--help"], pattern: /antigravity/i, expected: "antigravity" },
};

/** Runs the backend's identity probe (usually <command> --version) and checks that the output comes from the expected CLI. */
export function versionCheck(b: Backend): { ok: boolean; output: string } {
  const id = IDENTITY[b.name];
  const r = spawnSync(b.command[0], [...b.command.slice(1), ...id.args], { timeout: 60_000, encoding: "utf8" });
  const output = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim();
  const ok = r.status === 0 && id.pattern.test(output);
  return { ok, output: output || (r.error ? r.error.message : `exit ${r.status}`) };
}
