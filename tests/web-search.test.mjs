import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { buildInvocationFromAdapter } from "../src/adapters/argv.mjs";
import { getAdapter, resetRegistry } from "../src/adapters/registry.mjs";
import { buildBootstrapPrompt } from "../src/engines/completion.mjs";
import { runPartnerCommand } from "../src/partner-invocation.mjs";
import { writeNodeCommand } from "./helpers/node-command.mjs";
import { managedLease, managedSession } from "./helpers/session.mjs";

const { home, dir: sessionDir } = managedSession("websearch");
process.on("exit", () => fs.rmSync(home, { recursive: true, force: true }));
const seed = path.join(home, "seed");
fs.mkdirSync(seed);
process.env.OPENCODE_CONFIG_DIR = seed;
process.env.GROK_HOME = seed;
delete process.env.OPENCODE_ENABLE_EXA;
delete process.env.EXA_API_KEY;
resetRegistry();
const registry = { cwd: home, env: { XDG_CONFIG_HOME: home, XDG_CONFIG_DIRS: "" } };

const search = {
  claude: "WebSearch", codex: "web_search", grok: "web_search", cursor: "WebSearch",
  opencode: "websearch", qwen: "web_search", goose: "web-search skill",
};
for (const [id, name] of Object.entries(search)) {
  test(`${id} identifies its native search method without promising availability`, () => {
    const adapter = getAdapter(id, registry);
    const webSearch = adapter.capabilities.webSearch;
    assert.equal(webSearch, name);
    const prompt = buildBootstrapPrompt({ webSearch, resultPath: "result.md" });
    assert.ok(prompt.includes(`native ${name} when available`));
    if (id === "grok") {
      for (const engine of adapter.engines.allowed) {
        const { args } = buildInvocationFromAdapter(adapter, {
          sessionDir, scratchDir: managedLease(), projectPath: home,
          initialPrompt: prompt, engine, sessionName: "fixture",
        });
        assert.ok(!args.includes("--disable-web-search"));
      }
    }
  });
}

function launch(major, options = {}) {
  return buildInvocationFromAdapter(getAdapter("opencode", registry), {
    sessionDir, scratchDir: managedLease(), projectPath: home, initialPrompt: "fixture",
    engine: "headless", openCodeMajor: major, applyOperatorDefault: true, ...options,
  });
}

function config(invocation) {
  const file = path.join(invocation.env.OPENCODE_CONFIG_DIR, "opencode.json");
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
}

test("OpenCode 2 selects the configured provider without importing the user's config", () => {
  const source = path.join(seed, "opencode.jsonc");
  const text = `{
    // Global config with unrelated settings and a trailing comma
    "websearch": { "provider": "exa", "key": "unrelated" },
    "mcp": { "other": {} }, "plugins": ["unused"], "permissions": [],
  }`;
  fs.writeFileSync(source, text);
  const v2 = launch(2, { model: "provider/model", reasoningEffort: "high" });
  assert.deepEqual(config(v2), { websearch: { provider: "exa" } });
  assert.deepEqual(v2.args, [
    "run", "--standalone", "--auto", "--format", "json", "--model", "provider/model#high", "fixture",
  ]);
  assert.equal(fs.readFileSync(source, "utf8"), text);
  assert.ok(!launch(2).args.includes("--variant"));
  assert.throws(() => launch(2, { reasoningEffort: "high" }), /explicit model/);
  const v1 = launch(1, { model: "provider/model", reasoningEffort: "high" });
  assert.equal(v1.env.OPENCODE_ENABLE_EXA, "1");
  assert.ok(v1.args.includes("--variant") && v1.args.includes("--dir"));
  assert.equal(config(v1), null);
  process.env.OPENCODE_ENABLE_EXA = "0";
  assert.equal(launch(1).env.OPENCODE_ENABLE_EXA, undefined);
  delete process.env.OPENCODE_ENABLE_EXA;
  fs.unlinkSync(source);
});

test("OpenCode preserves opt-outs and never chooses an unconfigured provider", () => {
  const source = path.join(seed, "opencode.json");
  assert.equal(config(launch(2)), null);
  for (const text of [
    '{"websearch":false}',
    '{"websearch":{"provider":"{env:SECRET}"}}',
    '{"websearch":{"provider":"exa"},"permissions":[{"action":"websearch","effect":"deny"}]}',
    '{"websearch":{"provider":"exa"},"policies":[{"action":"tool.use","resource":"websearch:*","effect":"deny"}]}',
    '{"websearch":{"provider":"exa"}',
  ]) {
    fs.writeFileSync(source, text);
    assert.deepEqual(config(launch(2)), { websearch: false });
    assert.equal(launch(1).env.OPENCODE_ENABLE_EXA, undefined);
  }
  fs.unlinkSync(source);
});

test("headless OpenCode 2 sees the provider and the native search instruction", async () => {
  const projectPath = path.join(home, "fixture-project");
  fs.mkdirSync(projectPath);
  fs.writeFileSync(path.join(seed, "opencode.json"), '{"websearch":{"provider":"tavily"}}');
  const partnerCommand = writeNodeCommand(path.join(home, "bin"), "fixture-oc", `
    import fs from "node:fs";
    import path from "node:path";
    const args = process.argv.slice(2);
    if (args[0] === "--version") {
      console.log("opencode v2.4.3");
      process.exit(0);
    }
    const config = JSON.parse(fs.readFileSync(path.join(process.env.OPENCODE_CONFIG_DIR, "opencode.json")));
    const prompt = args.at(-1);
    const match = prompt.match(/\\{"status":"ok","result_path":.*?,"summary":"completed","error":null\\}/u);
    const done = JSON.parse(match[0]);
    fs.writeFileSync(done.result_path, JSON.stringify({
      config, standalone: args.includes("--standalone"), hint: prompt.includes("native websearch")
    }));
    fs.writeFileSync(path.join(path.dirname(done.result_path), "done.json"), match[0]);
  `);
  const response = await runPartnerCommand({
    partnerAgent: "opencode", partnerCommand, engine: "headless", sessionDir, projectPath,
    prompt: "Fixture only", timeoutMs: 15000, log: () => {},
  });
  assert.deepEqual(JSON.parse(response), {
    config: { websearch: { provider: "tavily" } }, standalone: true, hint: true,
  });
});
