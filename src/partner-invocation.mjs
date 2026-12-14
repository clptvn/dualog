import fs from "fs";
import { assertManagedSessionPath, envWithAliases } from "./platform.mjs";
import path from "path";
import crypto from "crypto";
import { getAgentDisplayName, normalizeAgent } from "./shared.mjs";
import {
  analyzeTerminalActivity,
  buildTmuxSessionName,
  captureTmuxPane,
  inspectPartnerTerminal,
  isTmuxPaneDead,
  prepareTmuxInvocation,
  probeTmuxAvailability,
  probeTmuxSession,
  probeWslPaneProcess,
  probeWslPartnerCommand,
  readTerminalState,
  resolveTmuxProjectContext,
  resolveTmuxRouteForPaths,
  resolveWslLoginShell,
  resolveWslPartnerExecutable,
  resolveWslRouteDistro,
  seedWslCodexAuth,
  sendKeyToTmux,
  sendTextToTmux,
  startTmuxSession,
  terminateTmuxSession,
  tmuxPaneProcessStartTime,
  tmuxRoute,
  translateTmuxPath,
  writeTerminalState,
} from "./tmux-runtime.mjs";
import { buildInvocationFromAdapter } from "./adapters/argv.mjs";
import {
  allocateLease,
  leasePath,
  releaseLease,
  transitionLease,
} from "./runtime-lease.mjs";
import { probeProcess, processStartTime } from "./process-probe.mjs";
import { resolveDiscoveryForValidation } from "./adapters/resolve-for-validation.mjs";
import { getAdapter, tryGetAdapter } from "./adapters/registry.mjs";
import { findBinary } from "./adapters/negotiate.mjs";
import {
  isReady,
  detectStartupPrompt as detectStartupPromptFromTui,
} from "./tui/markers.mjs";
import {
  SUBMISSION_MARKER,
  buildBootstrapPrompt,
  readCompletion,
} from "./engines/completion.mjs";
import { resolveEngine, resolveRunnableEngine } from "./engines/index.mjs";
import { runHeadlessTurn } from "./engines/headless.mjs";

const VALID_TOOL_PROFILES = new Set(["read", "implementation"]);
const POST_SUBMIT_VERIFY_MS = parsePositiveInt(
  envWithAliases(["DUALOG_POST_SUBMIT_VERIFY_MS", "CODEX_DIALOG_POST_SUBMIT_VERIFY_MS"]),
  30000
);
const POST_SUBMIT_RETRY_MS = parsePositiveInt(
  envWithAliases(["DUALOG_POST_SUBMIT_RETRY_MS", "CODEX_DIALOG_POST_SUBMIT_RETRY_MS"]),
  15000
);
const POST_SUBMIT_RETRY_TRIGGER_MS = parsePositiveInt(
  envWithAliases(["DUALOG_POST_SUBMIT_RETRY_TRIGGER_MS", "CODEX_DIALOG_POST_SUBMIT_RETRY_TRIGGER_MS"]),
  5000
);
const TERMINAL_FAILURE_CHECK_INTERVAL_MS = parsePositiveInt(
  envWithAliases(["DUALOG_TERMINAL_FAILURE_CHECK_MS", "CODEX_DIALOG_TERMINAL_FAILURE_CHECK_MS"]),
  5000
);
const RESOLVED_RUNTIME_CONTEXTS = new WeakSet();

export class PartnerTurnCancelledError extends Error {
  constructor(message) {
    super(message);
    this.name = "PartnerTurnCancelledError";
    this.cancelledByEndDialog = true;
  }
}

export function isPartnerTurnCancelledError(err) {
  return Boolean(err?.cancelledByEndDialog);
}

export class PartnerTerminalFailureError extends Error {
  constructor(message, failureCode = "terminal_failure") {
    super(message);
    this.name = "PartnerTerminalFailureError";
    this.partnerTerminalFailed = true;
    this.failureCode = failureCode;
  }
}

export function isPartnerTerminalFailureError(err) {
  return Boolean(err?.partnerTerminalFailed);
}

export function detectPartnerTerminalFailure(captureText) {
  const recentLines = String(captureText || "").split(/\r?\n/u).slice(-50);
  const text = normalizeCapturedText(recentLines.join("\n"));
  if (!text) return null;

  const failures = [
    {
      code: "usage_limit",
      pattern:
        /\b(?:you(?:'|’)ve hit your (?:monthly spend|session|usage|rate) limit|usage limit (?:has been )?reached|rate limit (?:has been )?reached|insufficient[_ ]quota|credit balance is too low)\b/iu,
      summary: "the partner CLI reported an account usage, spend, or rate limit",
    },
    {
      code: "policy_block",
      pattern:
        /\b(?:safeguards flagged this message|Claude Code can(?:not|'t|’t) respond to this request)\b/iu,
      summary: "the partner CLI reported a terminal policy or safeguard refusal",
    },
    {
      code: "authentication_required",
      pattern:
        /\b(?:authentication required|not logged in|please (?:run|use) \/?login|401 unauthorized|account has been disabled)\b/iu,
      summary: "the partner CLI reported an authentication or account failure",
    },
  ];

  for (const failure of failures) {
    if (failure.pattern.test(text)) {
      return { code: failure.code, summary: failure.summary };
    }
  }
  return null;
}

function normalizeToolProfile(toolProfile, adapter) {
  return VALID_TOOL_PROFILES.has(toolProfile) || Object.hasOwn(adapter.toolProfiles, toolProfile)
    ? toolProfile
    : "read";
}

function parsePositiveInt(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

// The hand-written per-agent buildInvocation() lived here until the adapter
// registry replaced it. It is gone rather than kept as a reference, because it
// had stopped being inert: its codex branch called a private
// prepareCodexPartnerEnv() that created `<sessionDir>/codex-home` and copied
// auth.json into it WITHOUT passing through assertManagedSessionPath() -- a
// second credential-writing path that the containment boundary did not cover.
// Its only remaining caller was the golden-snapshot equivalence gate, which had
// already served its purpose: the snapshots now come from
// buildInvocationFromAdapter() directly, so the same argv is still pinned with
// one implementation instead of two.

/**
 * Does this adapter write anything at runtime that needs a lease?
 *
 * Derived from the manifest rather than assumed per agent: claude relocates
 * nothing and reuses its auth in place, but still needs somewhere to put
 * `claude-empty-mcp.json`, so "has configIsolation" alone would have missed it.
 */
function needsRuntimeArtifacts(adapter) {
  return Boolean(
    adapter?.configIsolation ||
      adapter?.effortDelivery === "settings-file" ||
      adapter?.mcp?.strategy === "empty-config-file" ||
      Object.keys(adapter?.dirs ?? {}).length > 0
  );
}

/**
 * How long to wait for a partner to finish exiting after its pane closes.
 *
 * Measured against the observed behaviour: codex writes its models cache during
 * shutdown, well within this window. Short on purpose -- it delays only the
 * cleanup, never the turn's result, and a partner that outlasts it keeps its
 * lease rather than blocking anything.
 */
const PARTNER_EXIT_GRACE_MS = 3000;

function rememberRuntimeContext(value) {
  const frozen = Object.freeze(value);
  RESOLVED_RUNTIME_CONTEXTS.add(frozen);
  return frozen;
}

/**
 * Resolve engine and partner-visible project path as one immutable decision.
 * Prompt owners pass this same object into runPartnerCommand, which prevents a
 * Windows headless fallback from receiving WSL paths and prevents a WSL turn
 * from being re-routed to a different distribution after its prompt is built.
 */
export async function resolvePartnerRuntimeContext(
  {
    partnerAgent,
    partnerCommand,
    projectPath,
    requestedEngine = null,
    pinnedTmuxTransport = null,
    pinnedTmuxDistro = null,
    pinnedTmuxLauncher = null,
    pinnedTmuxControlBinary = null,
    pinnedTmuxSocketName = null,
    log,
  },
  {
    resolveEngineFn = resolveEngine,
    resolveRunnableEngineFn = resolveRunnableEngine,
    tmuxRouteFn = tmuxRoute,
    resolveTmuxProjectContextFn = resolveTmuxProjectContext,
    resolveWslLoginShellFn = resolveWslLoginShell,
    resolveWslPartnerExecutableFn = resolveWslPartnerExecutable,
    resolveWslRouteDistroFn = resolveWslRouteDistro,
    probeWslPartnerCommandFn = probeWslPartnerCommand,
    platform = process.platform,
  } = {}
) {
  if (
    pinnedTmuxTransport !== null &&
    pinnedTmuxTransport !== "local" &&
    pinnedTmuxTransport !== "wsl"
  ) {
    throw new Error(`Unknown pinned tmux transport ${JSON.stringify(pinnedTmuxTransport)}`);
  }
  if (pinnedTmuxTransport === "wsl") {
    if (typeof pinnedTmuxDistro !== "string" || !pinnedTmuxDistro.trim()) {
      throw new Error("A pinned WSL runtime must name its distribution");
    }
    pinnedTmuxDistro = pinnedTmuxDistro.trim();
  } else if (pinnedTmuxDistro !== null) {
    throw new Error("A pinned WSL distribution requires the WSL tmux transport");
  }

  const finalize = (context) => {
    if (requestedEngine !== null && context.engine !== requestedEngine) {
      throw new Error(
        `Preflight selected engine ${JSON.stringify(requestedEngine)}, but the runner ` +
          `resolved ${JSON.stringify(context.engine)}`
      );
    }
    if (
      pinnedTmuxTransport !== null &&
      context.tmuxTransport !== pinnedTmuxTransport
    ) {
      throw new Error(
        `Preflight selected ${pinnedTmuxTransport} tmux, but the runner resolved ` +
          `${context.tmuxTransport ?? "no tmux transport"}`
      );
    }
    if (
      pinnedTmuxTransport === "wsl" &&
      String(context.tmuxDistro).toLocaleLowerCase("en-US") !==
        pinnedTmuxDistro.toLocaleLowerCase("en-US")
    ) {
      throw new Error(
        `Preflight selected WSL distribution ${JSON.stringify(pinnedTmuxDistro)}, ` +
          `but the runner resolved ${JSON.stringify(context.tmuxDistro)}`
      );
    }
    const normalizeCommand = (value, transport, { hostLauncher = false } = {}) => {
      const normalized = String(value ?? "").trim();
      const isWindowsHostCommand =
        platform === "win32" &&
        ((hostLauncher && transport === "wsl") || transport === "local");
      return isWindowsHostCommand
        ? normalized.replace(/\//gu, "\\").toLocaleLowerCase("en-US")
        : normalized;
    };
    for (const [label, pinned, resolved, hostLauncher] of [
      ["launcher", pinnedTmuxLauncher, context.tmuxLauncher, true],
      ["control binary", pinnedTmuxControlBinary, context.tmuxControlBinary, false],
    ]) {
      if (
        pinned !== null &&
        normalizeCommand(pinned, context.tmuxTransport, { hostLauncher }) !==
          normalizeCommand(resolved, context.tmuxTransport, { hostLauncher })
      ) {
        throw new Error(
          `Preflight selected tmux ${label} ${JSON.stringify(pinned)}, but the runner resolved ${JSON.stringify(resolved)}`
        );
      }
    }
    if (
      pinnedTmuxSocketName !== null &&
      pinnedTmuxSocketName !== context.tmuxSocketName
    ) {
      throw new Error(
        `Preflight selected tmux socket ${JSON.stringify(pinnedTmuxSocketName)}, but the runner resolved ${JSON.stringify(context.tmuxSocketName)}`
      );
    }
    return rememberRuntimeContext(context);
  };

  const normalizedAgent = normalizeAgent(partnerAgent, "codex");
  const adapter = getAdapter(normalizedAgent);
  const nominalEngine = resolveEngineFn(adapter, {
    requested: requestedEngine,
    log: undefined,
  });

  if (nominalEngine !== "tmux-interactive") {
    const engine = await resolveRunnableEngineFn(adapter, {
      requested: requestedEngine,
      partnerCommand,
      log,
    });
    return finalize({
      engine,
      adapterId: adapter.id,
      partnerAgent: normalizedAgent,
      partnerCommand,
      requestedEngine,
      hostProjectPath: projectPath,
      partnerProjectPath: projectPath,
      tmuxTransport: null,
      tmuxDistro: null,
      tmuxRoute: null,
      tmuxLauncher: null,
      tmuxControlBinary: null,
      tmuxSocketName: null,
      toPartnerPath: async (value) => value,
    });
  }

  let route = tmuxRouteFn();
  // Keep the executable route from the runner's current trusted environment;
  // only the namespace decision crosses the process boundary. A local route
  // intentionally stays local in resolveTmuxRouteForPaths(), so local vs WSL is
  // real environment drift and must fail below rather than being reconstructed
  // with a possibly native-only tmux override.
  if (pinnedTmuxTransport === "wsl" && route.transport === "wsl") {
    route = { ...route, distro: pinnedTmuxDistro };
  }
  route = resolveTmuxRouteForPaths(route, [projectPath, partnerCommand]);
  // Validate only after applying the same path-aware inference as preflight.
  // A pinned local decision cannot safely recreate an earlier executable path,
  // so a genuine local -> WSL route change remains a hard revalidation error.
  if (pinnedTmuxTransport !== null && route.transport !== pinnedTmuxTransport) {
    throw new Error(
      `Preflight selected ${pinnedTmuxTransport} tmux, but the runner environment ` +
        `now resolves ${route.transport}`
    );
  }
  try {
    route = await resolveWslRouteDistroFn(route);
  } catch (routeError) {
    // An automatic interactive preference is allowed to fall back to the
    // adapter's native headless engine when WSL cannot even identify a distro.
    // An explicit tmux request remains a hard contract.
    if (requestedEngine === "tmux-interactive") throw routeError;
    const fallbackEngine = await resolveRunnableEngineFn(adapter, {
      requested: requestedEngine,
      partnerCommand,
      log,
      tmuxRouteFn: () => route,
      probeTmuxAvailabilityFn: async () => "missing",
      probeWslPartnerCommandFn: async () => "unavailable",
    });
    if (fallbackEngine !== "headless") throw routeError;
    return finalize({
      engine: fallbackEngine,
      adapterId: adapter.id,
      partnerAgent: normalizedAgent,
      partnerCommand,
      requestedEngine,
      hostProjectPath: projectPath,
      partnerProjectPath: projectPath,
      tmuxTransport: null,
      tmuxDistro: null,
      tmuxRoute: null,
      tmuxLauncher: null,
      tmuxControlBinary: null,
      tmuxSocketName: null,
      toPartnerPath: async (value) => value,
    });
  }
  if (route.transport === "wsl") {
    route = {
      ...route,
      loginShell: await resolveWslLoginShellFn(route),
    };
  }
  const mustPinWslPartner = platform === "win32" && route.transport === "wsl";
  let projectContext = null;
  let pinnedWslPartnerCommand = null;
  let attemptedWslPartnerResolution = false;
  const resolvePinnedWslPartner = async () => {
    if (!mustPinWslPartner) return partnerCommand;
    if (attemptedWslPartnerResolution) return pinnedWslPartnerCommand;
    attemptedWslPartnerResolution = true;
    projectContext ??= await resolveTmuxProjectContextFn(projectPath, { route });
    pinnedWslPartnerCommand = await resolveWslPartnerExecutableFn(partnerCommand, {
      projectPath: projectContext.partnerProjectPath,
      route: projectContext.tmuxRoute,
      resolveWslLoginShellFn,
    });
    return pinnedWslPartnerCommand;
  };
  const engine = await resolveRunnableEngineFn(adapter, {
    requested: requestedEngine,
    partnerCommand,
    log,
    tmuxRouteFn: () => route,
    probeTmuxAvailabilityFn: () => probeTmuxAvailability({ route }),
    probeWslPartnerCommandFn: async (command, versionArgs) => {
      const executable = mustPinWslPartner
        ? await resolvePinnedWslPartner()
        : command;
      if (!executable) return "unavailable";
      return probeWslPartnerCommandFn(executable, versionArgs, { route });
    },
  });
  if (engine !== "tmux-interactive") {
    return finalize({
      engine,
      adapterId: adapter.id,
      partnerAgent: normalizedAgent,
      partnerCommand,
      requestedEngine,
      hostProjectPath: projectPath,
      partnerProjectPath: projectPath,
      tmuxTransport: null,
      tmuxDistro: null,
      tmuxRoute: null,
      tmuxLauncher: null,
      tmuxControlBinary: null,
      tmuxSocketName: null,
      toPartnerPath: async (value) => value,
    });
  }

  projectContext ??= await resolveTmuxProjectContextFn(projectPath, { route });
  const runtimePartnerCommand = mustPinWslPartner
    ? await resolvePinnedWslPartner()
    : partnerCommand;
  if (!runtimePartnerCommand) {
    throw new Error(
      `WSL partner command ${JSON.stringify(partnerCommand)} is unavailable in distribution ${JSON.stringify(projectContext.tmuxDistro)}`
    );
  }
  return finalize({
    engine,
    adapterId: adapter.id,
    partnerAgent: normalizedAgent,
    partnerCommand: runtimePartnerCommand,
    requestedPartnerCommand: partnerCommand,
    requestedEngine,
    ...projectContext,
    toPartnerPath: (value) =>
      translateTmuxPath(value, { route: projectContext.tmuxRoute }),
  });
}

function validatedRuntimeContext(
  runtimeContext,
  { adapterId, partnerAgent, partnerCommand, projectPath, requestedEngine }
) {
  if (!RESOLVED_RUNTIME_CONTEXTS.has(runtimeContext)) {
    throw new Error("runtimeContext must come from resolvePartnerRuntimeContext()");
  }
  if (
    runtimeContext.adapterId !== adapterId ||
    runtimeContext.partnerAgent !== partnerAgent ||
    (runtimeContext.partnerCommand !== partnerCommand &&
      runtimeContext.requestedPartnerCommand !== partnerCommand) ||
    runtimeContext.hostProjectPath !== projectPath ||
    runtimeContext.requestedEngine !== requestedEngine
  ) {
    throw new Error("runtimeContext does not match this partner invocation");
  }
  return runtimeContext;
}

function promptWithRuntimePathMapping(prompt, runtimeContext) {
  if (
    runtimeContext.tmuxTransport !== "wsl" ||
    runtimeContext.hostProjectPath === runtimeContext.partnerProjectPath
  ) {
    return prompt;
  }
  const distro = runtimeContext.tmuxDistro
    ? ` distribution ${JSON.stringify(runtimeContext.tmuxDistro)}`
    : "";
  return [
    "[Dualog runtime path mapping]",
    `This partner runs inside WSL${distro}. When this task names the host project path ${JSON.stringify(runtimeContext.hostProjectPath)}, use the partner-visible path ${JSON.stringify(runtimeContext.partnerProjectPath)} for shell commands and file access.`,
    "[/Dualog runtime path mapping]",
    "",
    prompt,
  ].join("\n");
}

/** Probe one pane PID in the namespace recorded on its handle. */
export function probePartnerPaneProcess(
  handle,
  {
    probeNativeProcessFn = probeProcess,
    probeWslPaneProcessFn = probeWslPaneProcess,
  } = {}
) {
  const pid = handle?.panePid;
  if (!Number.isSafeInteger(pid) || pid <= 0) return "invalid";
  if (handle.tmuxTransport === "wsl") {
    return probeWslPaneProcessFn(pid, handle.paneStartedAt ?? null, {
      transport: "wsl",
      distro: handle.tmuxDistro ?? null,
      route: handle.tmuxRoute ?? null,
    });
  }
  return probeNativeProcessFn(pid);
}

/** Poll until a pane process is gone, or the budget runs out. Never throws. */
export async function waitForPartnerPaneExit(handle, budgetMs, options = {}) {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    if (probePartnerPaneProcess(handle, options) === "absent") return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return probePartnerPaneProcess(handle, options) === "absent";
}

/**
 * Release a lease without ever letting cleanup break a turn.
 *
 * Retention is the safe direction, so a failure here is logged and dropped: a
 * lease that outlives its turn is reclaimed by the sweep, while an exception
 * thrown out of a `catch` block would replace the real error with a cleanup one.
 */
function releaseLeaseQuietly(lease, log, options = {}) {
  if (!lease) return;
  try {
    const { released, reason } = releaseLease(lease, options);
    if (!released && reason) {
      log(`Runtime lease ${lease.id} retained: ${reason}`);
    }
  } catch (err) {
    log(`Runtime lease ${lease.id} could not be released: ${err.message}`);
  }
}

export async function runPartnerCommand({
  partnerAgent,
  partnerCommand,
  prompt,
  projectPath,
  model,
  reasoningEffort,
  speed = null,
  toolProfile,
  timeoutMs,
  log,
  tempPrefix,
  responseInstruction,
  sessionDir,
  engine: requestedEngine = null,
  runtimeContext = null,
  // Decided by the start-tool preflight and carried through the runner. Without
  // it the turn re-validates on stricter terms than the start call used and
  // rejects a model the caller explicitly allowed.
  allowUnknownModel = false,
}) {
  const normalizedAgent = normalizeAgent(partnerAgent, "codex");
  const partnerDisplay =
    tryGetAdapter(normalizedAgent)?.displayName ?? getAgentDisplayName(normalizedAgent);
  const resolvedAdapter = getAdapter(normalizedAgent);
  const normalizedToolProfile = normalizeToolProfile(toolProfile, resolvedAdapter);

  if (!sessionDir) {
    throw new Error("Partner invocation requires sessionDir");
  }

  const turnId = `${tempPrefix || normalizedAgent}-${Date.now()}-${crypto
    .randomBytes(4)
    .toString("hex")}`;
  // Containment is proven HERE, not later inside config isolation.
  //
  // This is the first write of the turn, and it happens ~60 lines before
  // buildInvocationFromAdapter()/runHeadlessTurn() reach
  // assertManagedSessionPath(). So an unvalidated sessionDir still got a
  // `turns/<id>/prompt.md` -- the full prompt text -- written into it, and only
  // then was the call refused. The refusal was correct and far too late: the
  // audit that said "every credential-writing path is contained" missed that a
  // prompt is written first, into a directory nobody had checked.
  const turnDir = assertManagedSessionPath(sessionDir, path.join(sessionDir, "turns", turnId), {
    fn: "runPartnerCommand turn directory",
  });

  // Runtime availability is deliberately checked after containment. Whether
  // tmux/WSL is installed must not decide if an unsafe session path is refused.
  const selectedRuntimeContext = runtimeContext
    ? validatedRuntimeContext(runtimeContext, {
        adapterId: resolvedAdapter.id,
        partnerAgent: normalizedAgent,
        partnerCommand,
        projectPath,
        requestedEngine,
      })
    : await resolvePartnerRuntimeContext({
        partnerAgent: normalizedAgent,
        partnerCommand,
        projectPath,
        requestedEngine,
        log,
      });
  const engine = selectedRuntimeContext.engine;
  const runtimePartnerCommand =
    selectedRuntimeContext.tmuxTransport === "wsl"
      ? selectedRuntimeContext.partnerCommand
      : findBinary(partnerCommand, process.env, {
          excludedRoots: [projectPath],
        });
  if (!runtimePartnerCommand) {
    throw new Error(
      `Partner command ${JSON.stringify(partnerCommand)} is not an executable absolute path or on an absolute PATH entry`
    );
  }

  fs.mkdirSync(turnDir, { recursive: true });

  const promptPath = path.join(turnDir, "prompt.md");
  const resultPath = path.join(turnDir, "result.md");
  const donePath = path.join(turnDir, "done.json");
  const capturePath = path.join(turnDir, "terminal-capture.txt");
  fs.writeFileSync(promptPath, prompt);

  // The per-turn runtime lease, allocated only for turns that actually write
  // runtime artifacts. An adapter that relocates nothing, delivers effort by
  // flag, and needs no MCP config file has nothing to project -- giving it a
  // lease would create an empty directory per turn and call it isolation.
  const lease = needsRuntimeArtifacts(resolvedAdapter)
    ? allocateLease({
        sessionId: path.basename(sessionDir),
        turnId,
        agent: normalizedAgent,
        engine,
        turnDir,
      })
    : null;

  if (engine === "headless") {
    return (
      await runHeadlessTurn({
        adapter: resolvedAdapter,
        lease,
        partnerCommand: runtimePartnerCommand,
        bootstrap: buildBootstrapPrompt({
          webSearch: resolvedAdapter.capabilities.webSearch,
          promptPath,
          resultPath,
          donePath,
          projectPath,
          responseInstruction,
        }),
        projectPath,
        sessionDir,
        turnDir,
        resultPath,
        donePath,
        model,
        reasoningEffort,
        speed,
        allowUnknownModel,
        toolProfile: normalizedToolProfile,
        timeoutMs,
        log,
        endSignalPath: path.join(sessionDir, "end_signal"),
      })
    ).trim();
  }

  // EVERY path from here releases the lease, including the ones that fail before
  // a pane exists.
  //
  // Credentials are projected by buildInvocationFromAdapter() below, which is
  // OUTSIDE the turn's own try/catch -- so a rendering error, an unwritable MCP
  // config or a malformed seeded settings file escaped both release paths. The
  // runner survives a failed turn, so that projection then sat on disk until the
  // whole session ended, which is the lifetime this design exists to bound.
  //
  // The inner catch already releases once a pane exists; reaching this one after
  // that is a no-op, because releaseLease() finds the directory gone.
  try {
    const sessionName = buildTmuxSessionName(
      path.basename(sessionDir),
      turnId
    );
    const [partnerPromptPath, partnerResultPath, partnerDonePath] = await Promise.all(
      [promptPath, resultPath, donePath].map((value) =>
        selectedRuntimeContext.toPartnerPath(value)
      )
    );
    const partnerProjectPath = selectedRuntimeContext.partnerProjectPath;
    const partnerPrompt = promptWithRuntimePathMapping(prompt, selectedRuntimeContext);
    if (partnerPrompt !== prompt) fs.writeFileSync(promptPath, partnerPrompt);
    const bootstrap = buildBootstrapPrompt({
      partnerDisplay,
      webSearch: resolvedAdapter.capabilities.webSearch,
      promptPath: partnerPromptPath,
      resultPath: partnerResultPath,
      donePath: partnerDonePath,
      projectPath: partnerProjectPath,
      responseInstruction,
    });
    // Whether the bootstrap goes in argv or gets pasted into the TUI is the
    // adapter's call, not a hardcoded per-agent branch: pass it either way and
    // let promptDelivery decide.
    const adapter = getAdapter(normalizedAgent);
    // The same catalog the start-tool preflight validated against. Without it this
    // check falls back to the manifest, and a live catalog that has widened a
    // model's effort set would let a session start and then have its every turn
    // refused here -- the two disagreeing about the same pair.
    const discoveredModels = await resolveDiscoveryForValidation(adapter, {
      model,
      projectPath,
      engine: "tmux-interactive",
      partnerCommand: runtimePartnerCommand,
      tmuxRoute: selectedRuntimeContext.tmuxRoute,
      log,
    });
    // `projecting` is recorded BEFORE this call, not after it: building the
    // invocation is what copies the credentials in, so a crash midway through
    // must leave a lease that says secrets MAY be present rather than one that
    // says none can be.
    if (lease) transitionLease(lease, "projecting");
    const { command, args, env, usesInitialPrompt, notices } =
      buildInvocationFromAdapter(adapter, {
        engine: selectedRuntimeContext.engine,
        partnerCommand: runtimePartnerCommand,
        projectPath,
        sessionDir,
        scratchDir: lease?.dir ?? null,
        sessionName,
        model,
        reasoningEffort,
        speed,
        toolProfile: normalizedToolProfile,
        initialPrompt: bootstrap,
        discoveredModels,
        applyOperatorDefault: true,
        allowUnknownModel,
      });

    // A dropped or adjusted option must be reported. If the host asked for an
    // effort level this partner cannot honor, it needs to know that before it
    // reasons about the reply as though the setting had applied.
    for (const notice of notices) {
      log(`Adapter "${adapter.id}": ${notice.message}`);
    }

    // Logging alone was not enough. The runner's log is not visible to the host,
    // so an error-severity finding -- an effort this MODEL rejects, say -- would
    // drop the flag, start the turn anyway, and leave the session reporting a
    // setting that was never applied. Refuse instead: the same check runs in
    // preflightPartner() before a session exists, so reaching here means the
    // options changed underneath us or a caller bypassed the start tools.
    const blocking = notices.filter((notice) => notice.severity === "error");
    if (blocking.length) {
      // A turn rejected here has projected credentials but will never spawn, so
      // the lease is removable immediately and on the strongest possible grounds:
      // the API invariant says no process-creating call has been made.
      releaseLeaseQuietly(lease, log, { consumerAbsent: true });
      throw new Error(
        `Adapter "${adapter.id}" cannot run this turn as requested: ` +
          blocking.map((notice) => notice.message).join("; ")
      );
    }
    const tmuxInvocation = await prepareTmuxInvocation(
      {
        cwd: projectPath,
        command,
        args,
        env,
      },
      { route: selectedRuntimeContext.tmuxRoute }
    );

    // Native config remains authoritative. Only when its normal isolation pass
    // found no Codex login do we ask the exact WSL distro selected above to copy
    // ~/.codex/auth.json directly into the already-proven lease directory.
    if (
      adapter.id === "codex" &&
      lease &&
      tmuxInvocation.tmuxTransport === "wsl" &&
      typeof env.CODEX_HOME === "string" &&
      typeof tmuxInvocation.env.CODEX_HOME === "string"
    ) {
      const nativeCodexHome = leasePath(lease, env.CODEX_HOME, {
        fn: "WSL Codex auth target",
      });
      const seed = await seedWslCodexAuth({
        nativeCodexHome,
        wslCodexHome: tmuxInvocation.env.CODEX_HOME,
        route: tmuxInvocation.tmuxRoute,
      });
      if (
        [
          "wsl-auth-missing",
          "wsl-auth-too-large",
          "wsl-copy-failed",
          "wsl-copy-unconfirmed",
        ].includes(seed.reason)
      ) {
        log(
          `Codex authentication was not available from the selected WSL distribution (${seed.reason}); the partner may request login`
        );
      }
    }
    if (lease) transitionLease(lease, "ready");

    const timeoutHint =
      typeof timeoutMs === "number" && Number.isFinite(timeoutMs)
        ? timeoutMs
        : null;
    const terminalBaseState = {
      runtime: "tmux-interactive",
      agent: normalizedAgent,
      display_name: partnerDisplay,
      session_name: sessionName,
      pane_target: `${sessionName}:0.0`,
      tmux_transport: tmuxInvocation.tmuxTransport,
      tmux_distro: tmuxInvocation.tmuxDistro,
      tmux_launcher: tmuxInvocation.tmuxLauncher,
      tmux_control_binary: tmuxInvocation.tmuxControlBinary,
      tmux_socket_name: tmuxInvocation.tmuxSocketName,
      cwd: tmuxInvocation.cwd,
      command: tmuxInvocation.command,
      args: tmuxInvocation.args,
      turn_dir: turnDir,
      prompt_path: promptPath,
      result_path: resultPath,
      done_path: donePath,
      timeout_hint_ms: timeoutHint,
      tool_profile: normalizedToolProfile,
      model: model || null,
      reasoning_effort: reasoningEffort || null,
      speed,
      status: "starting",
      started_at: new Date().toISOString(),
    };

    let handle = null;
    let state = writeTerminalState(sessionDir, terminalBaseState, { active: true });

    try {
      log(
        `Invoking ${partnerDisplay} interactively via ${tmuxInvocation.tmuxTransport === "wsl" ? "WSL tmux" : "tmux"} session "${sessionName}" (prompt: ${prompt.length} chars, tool profile: ${normalizedToolProfile}, timeout hint: ${timeoutHint ? `${timeoutHint / 1000}s` : "none"})`
      );

      // Recorded BEFORE the pane can exist. tmux session names are deterministic
      // and chosen by us, so the identity is already known here -- which closes
      // the identity-less `spawning` window entirely for this engine. A crash
      // between this line and the next still leaves a lease that names exactly
      // what to probe.
      if (lease) {
        transitionLease(lease, "spawning", {
          consumer: {
            kind: "tmux",
            session_name: sessionName,
            tmux_transport: tmuxInvocation.tmuxTransport,
            tmux_distro: tmuxInvocation.tmuxDistro,
            tmux_launcher: tmuxInvocation.tmuxLauncher,
            tmux_control_binary: tmuxInvocation.tmuxControlBinary,
            tmux_socket_name: tmuxInvocation.tmuxSocketName,
          },
        });
      }
      handle = await startTmuxSession({
        sessionName,
        cwd: tmuxInvocation.cwd,
        command: tmuxInvocation.command,
        args: tmuxInvocation.args,
        env: tmuxInvocation.env,
        route: tmuxInvocation.tmuxRoute,
        socketName: tmuxInvocation.tmuxSocketName,
      });
      if (lease) {
        const paneStartedAt = handle.panePid
          ? handle.tmuxTransport === "wsl"
            ? tmuxPaneProcessStartTime(handle.panePid, {
                transport: handle.tmuxTransport,
                distro: handle.tmuxDistro,
                route: handle.tmuxRoute,
              })
            : processStartTime(handle.panePid)
          : null;
        handle.paneStartedAt = paneStartedAt;
        transitionLease(lease, "active", {
          // The pane's process as well as the pane. Releasing on the session alone
          // demonstrably reclaimed the home while the partner was still shutting
          // down, and it then recreated the directory to flush its cache.
          consumer: {
            kind: "tmux",
            session_name: sessionName,
            tmux_transport: handle.tmuxTransport,
            tmux_distro: handle.tmuxDistro,
            tmux_launcher: handle.tmuxLauncher,
            tmux_control_binary: handle.tmuxControlBinary,
            tmux_socket_name: handle.tmuxSocketName,
            pane_pid: handle.panePid ?? null,
            // Distinguishes "we could not identify this pane" from "this record
            // predates pane identities"; see probeConsumer.
            pane_pid_unavailable: handle.panePidUnavailable === true,
            // Qualifies the pid against reuse; WSL PIDs are never probed as
            // native Windows processes.
            pane_started_at: paneStartedAt,
          },
        });
      }
      state = writeTerminalState(
        sessionDir,
        {
          ...state,
          pane_target: handle.paneTarget,
          pane_id: handle.paneId || null,
          status: "readying",
        },
        { active: true }
      );

      await waitForInteractiveReady({
        agent: normalizedAgent,
        handle,
        log,
        partnerDisplay,
        sessionDir,
        capturePath,
        acceptBusy: usesInitialPrompt,
      });

      state = writeTerminalState(
        sessionDir,
        {
          ...state,
          status: "running",
        },
        { active: true }
      );

      if (!usesInitialPrompt) {
        await sendTextToTmux(handle, bootstrap, { enter: false });
        await new Promise((resolve) => setTimeout(resolve, 750));
        await sendTextToTmux(handle, "", { enter: true, submitDelayMs: 0 });
        await waitForPromptSubmission({
          agent: normalizedAgent,
          handle,
        log,
        partnerDisplay,
        sessionDir,
        capturePath,
        resultPath,
        donePath,
        });
      }

      const response = await waitForSidecarCompletion({
        partnerDisplay,
        agent: normalizedAgent,
        sessionDir,
        turnDir,
        resultPath,
        donePath,
        handle,
        capturePath,
        log,
      });

      const finalCapture = await captureAndPersist(handle, capturePath, log);
      const verdict = await terminateTmuxSession(handle);
      writeTerminalState(
        sessionDir,
        {
          ...state,
          status: "complete",
          completed_at: new Date().toISOString(),
          last_capture_path: finalCapture?.path || null,
        },
        { active: false }
      );
      // The credentials go the moment the process holding them is PROVEN gone.
      //
      // "Proven gone" means the PROCESS, not the pane. Releasing on the tmux
      // verdict alone reclaimed the home while codex was still shutting down, and
      // it then recreated the directory to flush its models cache -- leaving an
      // unattributable orphan on every turn. So wait briefly for the pane's
      // process to exit, then let releaseLease() do the full proof rather than
      // asserting absence from here.
      //
      // The wait is short and bounded because it is a courtesy, not a guarantee: a
      // partner that takes longer simply keeps its lease, and the sweep reclaims
      // it once the process can be shown gone.
      //
      // And the release only happens once that is ESTABLISHED. `owned` proves
      // this process created the lease, not that nothing is using it -- so if
      // the partner outlives the grace period, the lease stays and the sweep
      // takes it later. Without this gate, a partner still running after the
      // wait would have its recreated home deleted on the strength of ownership
      // alone.
      let partnerExited = true;
      if (lease && verdict === "absent" && handle?.panePid) {
        partnerExited = await waitForPartnerPaneExit(handle, PARTNER_EXIT_GRACE_MS);
      }
      if (partnerExited) {
        releaseLeaseQuietly(lease, log);
      } else if (lease) {
        log(
          `${partnerDisplay} is still running after its pane closed; runtime lease ${lease.id} retained for the sweep`
        );
      }

      return response.trim();
    } catch (err) {
      const finalCapture = handle
        ? await captureAndPersist(handle, capturePath, log)
        : null;
      let finalCapturePath = finalCapture?.path || persistCaptureText(capturePath, err.captureText, log);
      if (!finalCapturePath && fs.existsSync(capturePath)) {
        finalCapturePath = capturePath;
      }
      const cancelled = isPartnerTurnCancelledError(err);

      // Once a pane exists, every exit from this function must take it down.
      //
      // Cleanup used to run only for cancellation and PartnerTerminalFailureError,
      // leaving any other exception's pane alive under status
      // "error_waiting_for_end". Nothing ever attached to such a pane -- that
      // status is written here and read nowhere -- so it was not a resume path,
      // just a pane nobody owned. It also could not be reclaimed later:
      // terminateCurrentPartnerTerminal() resolves exactly one handle out of
      // current_terminal.json, and the next turn overwrites that file. A single
      // ordinary error (a partner naming a result_path outside its turn directory
      // trips a plain Error in readCompletion) was enough to strand a pane for the
      // lifetime of the session.
      if (handle) {
        try {
          await terminateTmuxSession(handle);
        } catch (cleanupErr) {
          log(`Failed to terminate ${partnerDisplay} tmux session: ${cleanupErr.message}`);
        }
      }
      // A spawn that failed AFTER the pane existed carries the pane's process out
      // with the error. Record it before releasing: without it the lease is judged
      // on the session name alone, and a session teardown does not prove the
      // process it ran has exited -- which is the whole reason pane_pid exists.
      if (
        lease &&
        !handle &&
        (err?.panePid || err?.panePidUnavailable === true)
      ) {
        try {
          const tmuxTransport = err.tmuxTransport ?? tmuxInvocation.tmuxTransport;
          const tmuxDistro = err.tmuxDistro ?? tmuxInvocation.tmuxDistro;
          const tmuxLauncher = err.tmuxLauncher ?? tmuxInvocation.tmuxLauncher;
          const tmuxControlBinary =
            err.tmuxControlBinary ?? tmuxInvocation.tmuxControlBinary;
          const tmuxSocketName = err.tmuxSocketName ?? tmuxInvocation.tmuxSocketName;
          const paneStartedAt =
            tmuxTransport === "wsl"
              ? tmuxPaneProcessStartTime(err.panePid, {
                  transport: "wsl",
                  distro: tmuxDistro,
                  route: tmuxInvocation.tmuxRoute,
                })
              : processStartTime(err.panePid);
          transitionLease(lease, "spawning", {
            consumer: {
              kind: "tmux",
              session_name: err.sessionName,
              tmux_transport: tmuxTransport,
              tmux_distro: tmuxDistro,
              tmux_launcher: tmuxLauncher,
              tmux_control_binary: tmuxControlBinary,
              tmux_socket_name: tmuxSocketName,
              pane_pid: err.panePid,
              pane_pid_unavailable: err.panePidUnavailable === true,
              pane_started_at: paneStartedAt,
            },
          });
        } catch {
          // Best effort; the release below still refuses without a proof.
        }
      }
      // Every exit from this function releases the lease if it can. A failed turn
      // has exactly the same credential copy on disk as a successful one, and it
      // is the failure paths -- not the happy path -- that left 176 of them behind.
      releaseLeaseQuietly(lease, log);

      const { last } = readTerminalState(sessionDir);
      const alreadyTerminated =
        last?.session_name === state.session_name && last.status === "terminated";
      // Report what is actually true after cleanup rather than assuming it worked:
      // a pane that survived termination is a fact the host needs.
      // Anything short of a proven absence counts as "may still be up". Reporting
      // a pane we could not check as cleanly gone would clear current_terminal.json
      // and tell the host the terminal is down -- the two things that must not
      // happen while a partner might still be holding a live session.
      const terminalStillAlive = handle
        ? (await probeTmuxSession(handle.sessionName, handle).catch(() => "unknown")) !== "absent"
        : false;
      if (!alreadyTerminated) {
        writeTerminalState(
          sessionDir,
          {
            ...state,
            status: cancelled
              ? "cancelled"
              : terminalStillAlive
                ? "error_terminal_leaked"
                : "failed",
            ...(terminalStillAlive ? {} : { completed_at: new Date().toISOString() }),
            last_capture_path: finalCapturePath,
            ...(cancelled ? {} : { error: err.message }),
          },
          { active: terminalStillAlive }
        );
      }
      throw err;
    }
  } catch (setupErr) {
    releaseLeaseQuietly(lease, log);
    throw setupErr;
  }
}

async function waitForInteractiveReady({
  agent,
  handle,
  log,
  partnerDisplay,
  sessionDir,
  capturePath,
  acceptBusy = false,
}) {
  const endSignalPath = path.join(sessionDir, "end_signal");
  const deadline = Date.now() + 45000;
  const handledStartupPrompts = new Set();
  let lastSnapshot = "";
  while (Date.now() <= deadline) {
    if (fs.existsSync(endSignalPath)) {
      throw new PartnerTurnCancelledError(`${partnerDisplay} interactive turn was cancelled by end_dialog`);
    }
    // Only a proven absence ends the turn. See waitForSidecarCompletion for why
    // an unprovable one must not.
    if ((await probeTmuxSession(handle.sessionName, handle)) === "absent") {
      const persistedCapturePath = persistCaptureText(capturePath, lastSnapshot, log);
      throw new PartnerTerminalFailureError(
        `${partnerDisplay} tmux session exited before the interactive prompt was ready` +
          (lastSnapshot ? `; terminal: ${lastSnapshot.slice(-1000)}` : "") +
          (persistedCapturePath ? `; capture: ${persistedCapturePath}` : ""),
        "terminal_exited"
      );
    }
    await throwIfPartnerPaneExited(handle, capturePath, log, partnerDisplay);
    try {
      lastSnapshot = await captureTmuxPane(handle, { lines: 80 });
    } catch {
      lastSnapshot = "";
    }
    throwIfPartnerTerminalFailed(lastSnapshot, partnerDisplay, agent);

    const startupPrompt = lastSnapshot
      ? detectStartupPrompt(agent, lastSnapshot)
      : null;
    if (
      startupPrompt &&
      !handledStartupPrompts.has(startupPrompt.kind)
    ) {
      log(`${partnerDisplay} interactive session showed ${startupPrompt.kind}; sending ${startupPrompt.description}`);
      await respondToStartupPrompt(handle, startupPrompt);
      handledStartupPrompts.add(startupPrompt.kind);
      await new Promise((resolve) => setTimeout(resolve, 1000));
      continue;
    }

    if (lastSnapshot && isInteractiveReady(agent, lastSnapshot)) {
      persistCaptureText(capturePath, lastSnapshot, log);
      return;
    }

    if (acceptBusy && lastSnapshot && isInteractiveBusy(agent, lastSnapshot)) {
      persistCaptureText(capturePath, lastSnapshot, log);
      return;
    }

    await new Promise((resolve) => setTimeout(resolve, 1000));
  }

  log(
    `${partnerDisplay} interactive prompt did not show a ready marker before bootstrap; attempting paste anyway` +
      (lastSnapshot ? ` (last capture: ${lastSnapshot.slice(-500)})` : "")
  );
  persistCaptureText(capturePath, lastSnapshot, log);
}

/**
 * Answer one detected startup interstitial using the interaction declared by
 * its adapter. Older numbered menus accept pasted text plus Enter; current
 * Claude workspace trust is an arrow-key menu whose safe default is "No" and
 * therefore needs real named keys rather than a pasted escape sequence.
 *
 * The injected senders keep the ordering contract directly testable without a
 * live partner CLI. Manifest validation guarantees exactly one response shape,
 * but retain the guard because this helper is exported and startup metadata can
 * also come from third-party adapters.
 */
export async function respondToStartupPrompt(
  handle,
  startupPrompt,
  { sendKey = sendKeyToTmux, sendText = sendTextToTmux } = {}
) {
  const hasInput = typeof startupPrompt?.input === "string";
  const hasKeys = Array.isArray(startupPrompt?.keys) && startupPrompt.keys.length > 0;
  if (hasInput === hasKeys) {
    throw new Error("Startup prompt response must declare exactly one of input or keys");
  }

  if (hasKeys) {
    for (const key of startupPrompt.keys) {
      await sendKey(handle, key);
    }
    return;
  }

  await sendText(handle, startupPrompt.input, {
    enter: true,
    submitDelayMs: 0,
  });
}

async function waitForPromptSubmission({
  agent,
  handle,
  log,
  partnerDisplay,
  sessionDir,
  capturePath,
  resultPath,
  donePath,
}) {
  const endSignalPath = path.join(sessionDir, "end_signal");
  const startedAt = Date.now();
  let deadline = startedAt + POST_SUBMIT_VERIFY_MS;
  let retriedEnter = false;
  let lastSnapshot = "";
  let submissionObserved = false;

  while (Date.now() <= deadline) {
    if (fs.existsSync(endSignalPath)) {
      throw new PartnerTurnCancelledError(`${partnerDisplay} interactive turn was cancelled by end_dialog`);
    }
    if (fs.existsSync(donePath) || fs.existsSync(resultPath)) return;

    if ((await probeTmuxSession(handle.sessionName, handle)) === "absent") {
      throw new PartnerTerminalFailureError(
        `${partnerDisplay} tmux session exited after prompt submission`,
        "terminal_exited"
      );
    }
    await throwIfPartnerPaneExited(handle, capturePath, log, partnerDisplay);

    try {
      lastSnapshot = await captureTmuxPane(handle, { lines: 80 });
      persistCaptureText(capturePath, lastSnapshot, log);
    } catch {
      lastSnapshot = "";
    }
    throwIfPartnerTerminalFailed(lastSnapshot, partnerDisplay, agent);
    if (lastSnapshot.includes(SUBMISSION_MARKER)) {
      submissionObserved = true;
    }

    const activity = analyzeTerminalActivity(lastSnapshot, agent, { alive: true });
    if (
      activity.state === "thinking" ||
      activity.state === "working" ||
      activity.state === "running_command" ||
      activity.state === "reading" ||
      activity.state === "writing"
    ) {
      return;
    }

    if (
      !retriedEnter &&
      Date.now() - startedAt > POST_SUBMIT_RETRY_TRIGGER_MS &&
      isInteractiveReady(agent, lastSnapshot)
    ) {
      log(`${partnerDisplay} still appears idle after prompt paste; retrying Enter once`);
      await sendTextToTmux(handle, "", { enter: true, submitDelayMs: 0 });
      retriedEnter = true;
      deadline = Date.now() + POST_SUBMIT_RETRY_MS;
    }

    await new Promise((resolve) => setTimeout(resolve, 1000));
  }

  const finalActivity = analyzeTerminalActivity(lastSnapshot, agent, {
    alive: true,
  });
  if (!submissionObserved && finalActivity.state === "idle_prompt") {
    throw new PartnerTerminalFailureError(
      `${partnerDisplay} prompt submission failed: the partner remained at its input prompt and the submitted turn was never observed`,
      "prompt_submission_failed"
    );
  }

  log(
    `${partnerDisplay} activity could not be confirmed after prompt submission; continuing to wait for explicit completion or end_dialog` +
      (lastSnapshot ? ` (last capture: ${lastSnapshot.slice(-500)})` : "")
  );
}

async function waitForSidecarCompletion({
  partnerDisplay,
  agent,
  sessionDir,
  turnDir,
  resultPath,
  donePath,
  handle,
  capturePath,
  log,
}) {
  const endSignalPath = path.join(sessionDir, "end_signal");
  let lastProgressLog = 0;
  let lastFailureCheck = 0;
  let lastLivenessWarning = 0;

  while (true) {
    if (fs.existsSync(endSignalPath)) {
      throw new PartnerTurnCancelledError(`${partnerDisplay} interactive turn was cancelled by end_dialog`);
    }

    const completion = readCompletion({ turnDir, resultPath, donePath });
    if (completion) {
      if (completion.warning) log(completion.warning);
      if (completion.status === "error") {
        throw new PartnerTerminalFailureError(
          `${partnerDisplay} reported an interactive turn error: ${completion.error || completion.result}`,
          "sidecar_error"
        );
      }
      return completion.result;
    }

    // This loop polls for the whole length of a turn, which can be hours, so it
    // is the one most exposed to a single unlucky tmux call. The probe is
    // three-valued precisely for this: `unknown` covers a 10s exec timeout and a
    // tmux binary that momentarily would not spawn, and treating either as "the
    // pane exited" aborted turns that were running perfectly well. Only a proven
    // absence ends the turn; anything else waits, because the sidecar check at
    // the top of the loop still terminates it the moment real completion lands.
    const liveness = await probeTmuxSession(handle.sessionName, handle);
    if (liveness === "absent") {
      const persistedCapture = readOptionalText(capturePath);
      const inspection = await inspectPartnerTerminal(sessionDir).catch(() => null);
      throw new PartnerTerminalFailureError(
        `${partnerDisplay} tmux session exited before writing completion sidecars` +
          (persistedCapture ? `; terminal: ${persistedCapture.slice(-1000)}` : "") +
          (!persistedCapture && inspection?.capture?.text
            ? `; terminal: ${inspection.capture.text.slice(-1000)}`
            : ""),
        "terminal_exited"
      );
    }
    if (liveness === "unknown" && Date.now() - lastLivenessWarning > 60000) {
      lastLivenessWarning = Date.now();
      log(
        `${partnerDisplay} tmux liveness could not be determined; continuing to wait rather than assuming the pane exited`
      );
    }
    await throwIfPartnerPaneExited(handle, capturePath, log, partnerDisplay);

    const now = Date.now();
    const shouldLogProgress = now - lastProgressLog > 60000;
    if (
      shouldLogProgress ||
      now - lastFailureCheck > TERMINAL_FAILURE_CHECK_INTERVAL_MS
    ) {
      lastFailureCheck = now;
      const capture = await captureAndPersist(handle, capturePath, log);
      throwIfPartnerTerminalFailed(capture?.text, partnerDisplay, agent);
      if (!shouldLogProgress) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        continue;
      }
      lastProgressLog = now;
      const activity = analyzeTerminalActivity(capture?.text || "", agent, {
        alive: true,
      });
      log(
        `${partnerDisplay} interactive turn is still running in tmux session "${handle.sessionName}": ${activity.summary}`
      );
    }

    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

async function throwIfPartnerPaneExited(handle, capturePath, log, partnerDisplay) {
  if (!(await isTmuxPaneDead(handle))) return;
  const capture = await captureAndPersist(handle, capturePath, log);
  throw new PartnerTerminalFailureError(
    `${partnerDisplay} pane exited` +
      (capture?.text ? `; terminal: ${capture.text.trim().slice(-1000)}` : "") +
      (capture?.path ? `; capture: ${capture.path}` : ""),
    "terminal_exited"
  );
}

function throwIfPartnerTerminalFailed(captureText, partnerDisplay, agent) {
  const failure = detectPartnerTerminalFailure(captureText);
  if (!failure) return;
  const activity = analyzeTerminalActivity(captureText, agent, { alive: true });
  if (
    [
      "thinking",
      "working",
      "running_command",
      "reading",
      "writing",
      "starting",
    ].includes(activity.state)
  ) {
    return;
  }
  throw new PartnerTerminalFailureError(
    `${partnerDisplay} interactive turn cannot continue because ${failure.summary}`,
    failure.code
  );
}

function normalizeCapturedText(captureText) {
  return String(captureText || "")
    .replace(/\x1B\[[0-?]*[ -/]*[@-~]/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
}

async function captureAndPersist(handle, capturePath, log) {
  try {
    const capture = await captureTmuxPane(handle, { lines: 240 });
    persistCaptureText(capturePath, capture, log);
    return { path: capturePath, text: capture };
  } catch (err) {
    log(`Failed to capture tmux pane for ${handle.sessionName}: ${err.message}`);
    return null;
  }
}

function persistCaptureText(capturePath, capture, log) {
  if (!capturePath || !capture) return null;
  try {
    fs.writeFileSync(capturePath, capture);
    return capturePath;
  } catch (err) {
    log(`Failed to persist tmux pane capture at ${capturePath}: ${err.message}`);
    return null;
  }
}

function readOptionalText(filePath) {
  try {
    return filePath && fs.existsSync(filePath)
      ? fs.readFileSync(filePath, "utf-8")
      : null;
  } catch {
    return null;
  }
}

function isInteractiveBusy(agent, snapshot) {
  if (detectStartupPrompt(agent, snapshot)) return false;
  const activity = analyzeTerminalActivity(snapshot, agent, { alive: true });
  return [
    "thinking",
    "working",
    "running_command",
    "reading",
    "writing",
  ].includes(activity.state);
}

// Readiness and startup-interstitial detection are adapter data now. These
// wrappers keep the existing call sites unchanged while the matching itself
// comes from the manifest's marker sets. See src/tui/markers.mjs for the scope
// rules, which are not uniform across marker classes.
function adapterTuiFor(agent) {
  return tryGetAdapter(agent)?.tui ?? null;
}

function isInteractiveReady(agent, snapshot) {
  return isReady(adapterTuiFor(agent), snapshot);
}

function detectStartupPrompt(agent, snapshot) {
  const tui = adapterTuiFor(agent);
  return detectStartupPromptFromTui(tui, snapshot, {
    readyWins: Boolean(tui?.suppressStartupWhenReady),
  });
}
