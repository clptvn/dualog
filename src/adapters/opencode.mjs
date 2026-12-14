import fs from "node:fs";
import path from "node:path";
import { parse } from "jsonc-parser";

// OpenCode 2 asks for a provider on first use. A non-interactive turn cannot
// answer that question. Only project the operator's selection into the lease,
// never the rest of the config (plugins, MCP servers, credentials or grants).
const PROVIDERS = new Set(["exa", "firecrawl", "parallel", "tavily", "tinyfish", "random", "claude-agent"]);

export function openCodeSearchSelection(seedDir) {
  let selection;
  for (const name of ["opencode.json", "opencode.jsonc"]) {
    const source = path.join(seedDir, name);
    let text;
    try {
      const stat = fs.lstatSync(source);
      if (!stat.isFile() || stat.size > 1024 * 1024) return false;
      text = fs.readFileSync(source, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") continue;
      return false;
    }
    const errors = [];
    const config = parse(text, errors, { allowTrailingComma: true });
    if (errors.length || !config || typeof config !== "object" || Array.isArray(config)) return false;
    // Never turn a restricted search into an unrestricted one in auto mode.
    const rules = Array.isArray(config.permissions) ? config.permissions : [];
    const policies = Array.isArray(config.policies) ? config.policies : [];
    if (
      config.websearch === false || config.tools?.websearch === false ||
      ["deny", "ask"].includes(config.permission?.websearch) ||
      rules.some((r) => ["websearch", "*"].includes(r?.action) && r.effect !== "allow") ||
      policies.some((r) => r?.action === "tool.use" && r.effect === "deny" &&
        (r.resource === "*" || r.resource?.startsWith?.("websearch")))
    ) return false;
    if (config.websearch !== undefined) {
      const provider = config.websearch?.provider;
      if (!PROVIDERS.has(provider)) return false;
      selection = { provider };
    }
  }
  return selection;
}

// The headless runner already sets cwd to the project. OpenCode 2 removed
// --dir and encodes a variant in the model name. Use its private server so
// the turn actually sees the isolated settings instead of a running daemon.
export function openCode2Args(args, { model, reasoningEffort }) {
  if (args[0] !== "run" || args.includes("--server")) return args;
  const result = [...args];
  if (result[1] === "--dir") result.splice(1, 2);
  if (!result.includes("--standalone")) result.splice(1, 0, "--standalone");
  const variant = result.indexOf("--variant");
  if (variant < 0) return result;
  const index = result.indexOf("--model");
  if (index < 0 && reasoningEffort) {
    throw new Error("OpenCode 2 needs an explicit model to select a reasoning variant.");
  }
  if (index >= 0 && model) {
    if (model.includes("#") && reasoningEffort && !model.endsWith(`#${reasoningEffort}`)) {
      throw new Error("OpenCode model variant conflicts with the requested reasoning effort.");
    }
    if (!model.includes("#")) result[index + 1] = `${model}#${result[variant + 1]}`;
  }
  result.splice(variant, 2);
  return result;
}
