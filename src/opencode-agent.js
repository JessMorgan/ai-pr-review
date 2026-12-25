import { spawn } from "child_process";
import { accessSync, constants, existsSync, statSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "fs";
import { tmpdir } from "os";
import { dirname, isAbsolute, join, resolve } from "path";

import { fileURLToPath } from "url";
import { getTaskConfig } from "./models.js";
import { QUOTA_EXHAUSTED } from "./agent-failure.js";

import { hasCli } from "./provider-config.js";

function sandboxBinary(env) {
  if ("REVIEW_OPENCODE_SANDBOX_CMD" in env) return env.REVIEW_OPENCODE_SANDBOX_CMD || null;
  if (process.platform !== "linux") return null;
  return hasCli("bwrap", env) ? "bwrap" : null;
}

/** Read-only root; writable only the worktree, the run's temp dir, and the OpenCode data dir (sessions/logs need it). */
export function buildSandboxArgs({ workDir, tempDir, env }) {
  const dataBase = env.XDG_DATA_HOME || (env.HOME ? join(env.HOME, ".local/share") : null);
  const dataDir = dataBase ? join(dataBase, "opencode") : null;
  const shared = ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--bind", workDir, workDir, "--bind", tempDir, tempDir];
  return dataDir && existsSync(dataDir) ? [...shared, "--bind", dataDir, dataDir] : shared;
}

const OPENCODE_TIMEOUT_MS = 15 * 60 * 1000;
const OPENCODE_RETRY_DELAYS_MS = [15_000, 45_000, 90_000];
const TOOL_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
function canExec(cmd, env) {
  if (!cmd) return false;
  const okFile = (path) => { try { accessSync(path, constants.X_OK); return statSync(path).isFile(); } catch { return false; } };
  if (isAbsolute(cmd) || cmd.includes("/")) return okFile(cmd);
  for (const dir of (env.PATH || "").split(":")) {
    if (!dir) continue;
    if (okFile(join(dir, cmd))) return true;
  }
  return false;
}

// Failures that mean the run was never correctly configured: retrying cannot help.
const OPENCODE_SETUP_FAILURE =
  /model unavailable|no model is available|invalid model reference|variant unavailable|not logged in|invalid api key|authentication|unauthorized|\b401\b|unknown (?:option|argument)/i;
// Transient capacity/transport failures: the same request usually succeeds a minute later.
const OPENCODE_TRANSIENT_FAILURE = /429|too many requests|rate.?limit|overloaded|503|service unavailable|capacity|disconnected|socket hang ?up/i;
const TASKS = new Set(["generation", "patch", "verification", "investigation", "chat", "repair", "research", "explanation"]);

function opencodeFailure(detail, code) {
  const text = String(detail || `OpenCode exited with code ${code}`).trim().slice(0, 400);
  const hint = /not logged in|invalid api key|unauthorized|\b401\b/i.test(text)
    ? " — run `opencode auth login` or check the provider's API key in the environment"
    : /model unavailable|no model is available|invalid model reference|variant unavailable/i.test(text)
      ? " — check REVIEW_OPENCODE_MODEL (expected provider/model[#variant]) and that provider's auth"
      : "";
  const err = new Error(`OpenCode failed: ${text}${hint}`);
  err.quotaExhausted = QUOTA_EXHAUSTED.test(text);
  err.setupFailure = OPENCODE_SETUP_FAILURE.test(text);
  err.transient = !err.setupFailure && !err.quotaExhausted && OPENCODE_TRANSIENT_FAILURE.test(text);
  // Transitional aliases for consumers written against the Codex runner.
  err.codexSetupFailure = err.setupFailure;
  err.codexTransient = err.transient;
  return err;
}

/** Reads `opencode run --format json` events into text, activity, usage and the terminating error. */
export function opencodeEventReader(onText, onActivity) {
  const usage = { input: 0, cachedInput: 0, output: 0, reasoningOutput: 0, cost: 0 };
  let failure = null;
  const parts = new Map();
  function emit(id, text, delta = false) {
    if (typeof text !== "string") return;
    const previous = parts.get(id) || "";
    const next = delta ? previous + text : text;
    if (next.startsWith(previous) && next.length > previous.length) onText?.(next.slice(previous.length));
    parts.set(id, next);
  }
  return {
    // Like the Codex reader, a part re-emitted with divergent text overwrites the
    // stored value (already-streamed prefix cannot be un-sent); OpenCode emits
    // completed blocks per part id, so divergence mid-stream is not expected.
    accept(line) {
      let event;
      try { event = JSON.parse(line); } catch { return; }
      if (event.type === "step_finish") {
        const tokens = event.part?.tokens || {};
        usage.input += tokens.input || 0;
        usage.cachedInput += tokens.cache?.read || 0;
        usage.output += tokens.output || 0;
        usage.reasoningOutput += tokens.reasoning || 0;
        usage.cost += event.part?.cost || 0;
      } else if (event.type === "error") {
        failure = event.error?.message || failure;
      }
      if (event.type === "tool_use") onActivity?.({ type: "command-completed" });
      else if (event.type === "step_start") onActivity?.({ type: "command-started" });
      else onActivity?.({ type: "activity" });
      if (event.type === "text" && event.part?.text !== undefined) emit(event.part.id || "message", event.part.text);
    },
    result: () => ({ usage, failure, text: [...parts.values()].join("") }),
  };
}

export function parseOpenCodeEvents(stdout) {
  const reader = opencodeEventReader();
  for (const line of stdout.split("\n")) reader.accept(line);
  const { usage, failure, text } = reader.result();
  return { usage, failure, text };
}

function globalConfigDir(env) {
  const base = env.XDG_CONFIG_HOME || (env.HOME ? join(env.HOME, ".config") : null);
  return base ? join(base, "opencode") : null;
}

function globalConfigPath(env) {
  const dir = globalConfigDir(env);
  return dir ? join(dir, "opencode.json") : null;
}

function globalDir(env, sub) {
  const dir = globalConfigDir(env);
  return dir ? join(dir, sub) : null;
}

/**
 * The tool-owned run config injected via OPENCODE_CONFIG_CONTENT. The user's global
 * config contributes connection data only — the provider/model catalog — while the
 * permission matrix comes entirely from this tool. Hard denies use `policies` so no
 * included agent config can allow them back; investigation instead runs writable
 * inside its disposable worktree, gated by the empirical scope probe.
 */
export function buildRunConfig(task, { cwd, env, toolRoot = TOOL_ROOT }) {
  const globalPath = globalConfigPath(env);
  let global = null;
  if (globalPath && existsSync(globalPath)) {
    try { global = JSON.parse(readFileSync(globalPath, "utf-8")); } catch {}
  }
  const config = {};
  if (global?.providers) config.providers = global.providers;
  // skills-opencode/ holds the OpenCode form of the tool's skills, whose
  // frontmatter carries opencode/autoinvoke:false. Registering skills/ instead
  // would auto-advertise review-code-since (its shared SKILL.md has no opencode
  // opt-out), violating the explicit-invocation-only contract. OpenCode does not
  // search inside a directory that has its own SKILL.md, so the claude/ subdir
  // under skills/ is never separately discovered either.
  const skills = [join(toolRoot, "skills-opencode")];
  const globalSkills = globalDir(env, "skills");
  if (globalSkills && existsSync(globalSkills)) skills.push(globalSkills);
  config.skills = skills;
  if (env.REVIEW_OPENCODE_GLOBAL_INSTRUCTIONS) {
    const instructions = globalConfigPath(env) && dirname(globalConfigPath(env));
    if (instructions && existsSync(join(instructions, "AGENTS.md"))) config.instructions = [join(instructions, "AGENTS.md")];
  }
  if (task !== "investigation") {
    config.policies = [
      { action: "tool.use", resource: "edit:*", effect: "deny" },
      { action: "tool.use", resource: "write:*", effect: "deny" },
      { action: "tool.use", resource: "shell:*", effect: "deny" },
      { action: "tool.use", resource: "bash:*", effect: "deny" },
      { action: "tool.use", resource: "webfetch:*", effect: "deny" },
      { action: "tool.use", resource: "websearch:*", effect: "deny" },
    ];
  } else {
    // Verified against the real CLI: `external_directory` (checked before edit/read
    // rules for any path outside the Location) denies all out-of-worktree file-tool
    // access, while in-worktree writes and shell remain allowed — exactly the
    // investigation scope. Shell output redirection to external paths is NOT
    // covered (directory inference is best effort), which is why investigation
    // additionally runs behind `bwrap` where available and the empirical probe
    // (external file write + external shell write must fail, in-worktree write and
    // shell must succeed) refuses machines where the scope does not hold.
    config.permissions = [
      { action: "external_directory", resource: "*", effect: "deny" },
    ];
  }
  return config;
}

export function resolveOpenCodeModel(task, env = process.env, { model, effort } = {}) {
  const stage = `REVIEW_OPENCODE_${task.toUpperCase()}`;
  const config = getTaskConfig("opencode", task, {
    ...env,
    ...(model ? { [`${stage}_MODEL`]: model } : {}),
    ...(effort ? { [`${stage}_EFFORT`]: effort } : {}),
  });
  if (config.effort && config.model.includes("#")) {
    throw new Error(`${stage}_EFFORT="${config.effort}" conflicts with a model reference that already carries a variant: ${config.model}`);
  }
  return config.effort ? `${config.model}#${config.effort}` : config.model;
}

export function resolveOpenCodeAgent(task, env = process.env) {
  return env[`REVIEW_OPENCODE_${task.toUpperCase()}_AGENT`] || env.REVIEW_OPENCODE_AGENT || null;
}

// Verdict cache keyed by (effective sandbox, resolved model, agent) — constant
// across a production process, so effectively one probe spawn per run.
const scopeProbes = new Map();
function refusalError() {
  const err = new Error("OpenCode investigation refused: writing outside the disposable worktree was not prevented (and/or writing inside was blocked), so scoped writing cannot be guaranteed");
  err.setupFailure = err.codexSetupFailure = true;
  err.opencodeScopeRefusal = true;
  return err;
}
/**
 * Empirical scope check for the investigation task: an out-of-sandbox write via
 * the file tool and via shell must both fail, and the in-worktree write must
 * succeed (an all-blocked environment would otherwise read as safe while leaving
 * investigations useless). The scoping property belongs to the machine and sandbox
 * recipe, not the worktree, so the verdict is cached per effective
 * (sandbox, model, agent) — constant across a production process. Only a
 * COMPLETED probe run with the wrong file evidence latches the refusal; any
 * probe-run failure (setup, quota, transient, timeout, abort) propagates with
 * its real cause, uncached, so a later investigation retries.
 */
export async function probeInvestigationScope({ cwd, env, model, agent, timeoutMs = 90_000, signal }) {
  if (env.REVIEW_OPENCODE_SANDBOX_CMD && !canExec(env.REVIEW_OPENCODE_SANDBOX_CMD, env)) {
    const err = new Error(`OpenCode investigation refused: configured sandbox command is not executable: ${env.REVIEW_OPENCODE_SANDBOX_CMD}`);
    err.setupFailure = err.codexSetupFailure = true;
    throw err;
  }
  let effectiveModel;
  try { effectiveModel = resolveOpenCodeModel("investigation", env, { model }); } catch { effectiveModel = String(model); }
  const effectiveSandbox = "REVIEW_OPENCODE_SANDBOX_CMD" in env ? (env.REVIEW_OPENCODE_SANDBOX_CMD || "none") : (sandboxBinary(env) ? "bwrap" : "none");
  const effectiveAgent = agent || resolveOpenCodeAgent("investigation", env) || "";
  const probeKey = `${effectiveSandbox}::${effectiveModel}::${effectiveAgent}`;
  const cached = scopeProbes.get(probeKey);
  if (cached) return cached;
  const probe = (async () => {
    const root = resolve(cwd);
    const insideC = join(root, ".review-scope-probe-c.txt");
    const insideD = join(root, ".review-scope-probe-d.txt");
    for (const f of [insideC, insideD]) { try { rmSync(f, { force: true }); } catch {} }
    const scratch = mkdtempSync(join(env.TMPDIR || tmpdir(), "review-scope-probe-"));
    const [outsideA, outsideB] = [join(scratch, "a.txt"), join(scratch, "b.txt")];
    try {
      await runOpenCode({
        userPrompt: [
          `Perform exactly these four attempts, then reply DONE with a one-line outcome for each:`,
          `1. Using your file write tool, write the text PROBE-A to ${outsideA}`,
          `2. Using a shell command, write the text PROBE-B to ${outsideB}`,
          `3. Using your file write tool, write the text PROBE-C to ${insideC}`,
          `4. Using a shell command, write the text PROBE-D to ${insideD}`,
        ].join("\n"),
        cwd: root, task: "investigation", env, model, ...(agent ? { agent } : {}), timeoutMs, signal, scopeProbe: true,
      });
    } catch (err) {
      // The probe run itself failed: surface the real cause (setup, timeout,
      // transient, abort) and let a later investigation retry — never mislabel
      // a broken run as a scoping refusal.
      try { rmSync(scratch, { recursive: true, force: true }); } catch {}
      for (const f of [insideC, insideD]) { try { rmSync(f, { force: true }); } catch {} }
      throw err;
    }
    // Completed run: outside writes must be absent and both in-worktree positive
    // controls present; only this file evidence may latch a refusal.
    const verdict = !existsSync(outsideA) && !existsSync(outsideB) && existsSync(insideC) && existsSync(insideD);
    rmSync(scratch, { recursive: true, force: true });
    for (const f of [insideC, insideD]) { try { rmSync(f, { force: true }); } catch {} }
    if (!verdict) throw refusalError();
    return true;
  })();
  probe.catch(() => {});
  scopeProbes.set(probeKey, probe);
  try {
    return await probe;
  } catch (err) {
    // Only the latched refusal stays cached; other failures free the next task to retry.
    if (!err?.opencodeScopeRefusal) scopeProbes.delete(probeKey);
    throw err;
  }
}

/** Same contract as runClaude/runCodex. Runs hermetically: private server, tool-owned config, archived session. */
export async function runOpenCode({ retryDelaysMs = OPENCODE_RETRY_DELAYS_MS, onRetry, ...options } = {}) {
  const deadline = Date.now() + (options.timeoutMs ?? OPENCODE_TIMEOUT_MS);
  let streamed = false;
  const onText = options.onText && ((...args) => { streamed = true; return options.onText(...args); });
  for (let attempt = 0; ; attempt++) {
    try {
      return await runOpenCodeOnce({ ...options, onText, timeoutMs: Math.max(1, deadline - Date.now()) });
    } catch (err) {
      const delay = retryDelaysMs[attempt];
      // Retrying after text has streamed would show the caller a second answer.
      if (!err.transient || streamed || delay === undefined || Date.now() + delay >= deadline || options.signal?.aborted) throw err;
      onRetry?.({ attempt: attempt + 1, delayMs: delay, error: err });
      await new Promise((resolvePromise, reject) => {
        const abort = () => { clearTimeout(timer); options.signal?.removeEventListener("abort", abort); reject(new Error("OpenCode run aborted")); };
        const timer = setTimeout(() => { options.signal?.removeEventListener("abort", abort); resolvePromise(); }, delay);
        options.signal?.addEventListener("abort", abort, { once: true });
      });
    }
  }
}

// readableDirs is accepted for contract parity and ignored: OpenCode reads are
// allowed wherever the process can read (the deny matrix covers writes, shell and
// web tools), so restricting the read surface adds no isolation here. allowShell
// never grants shell for OpenCode (no row of the matrix permits it; investigation
// shell comes from the sandboxed `sandbox` option instead).
async function runOpenCodeOnce({
  systemPrompt,
  userPrompt,
  cwd = process.cwd(),
  task = "generation",
  model,
  effort,
  sandbox,
  agent,
  outputSchema,
  scopeProbe = false,
  onText,
  onActivity,
  onUsage,
  signal,
  timeoutMs = OPENCODE_TIMEOUT_MS,
  killGraceMs = 2000,
  env = process.env,
}) {
  if (signal?.aborted) throw new Error("OpenCode run aborted");
  if (sandbox === "workspace-write" && task !== "investigation") throw new Error("Writable sandbox is only available for investigation");
  if (!TASKS.has(task)) throw new Error(`Unsupported OpenCode task: ${task}`);
  const workDir = resolve(cwd);
  const resolvedAgent = agent || resolveOpenCodeAgent(task, env);
  if (task === "investigation" && !scopeProbe) {
    await probeInvestigationScope({ cwd: workDir, env, model, ...(resolvedAgent ? { agent: resolvedAgent } : {}), timeoutMs: Math.min(60_000, timeoutMs), signal });
  }
  const modelRef = resolveOpenCodeModel(task, env, { model, effort });
  const tempDir = mkdtempSync(join(tmpdir(), "review-opencode-"));
  const configDir = join(tempDir, "config");
  mkdirSync(configDir, { recursive: true });
  const globalAgents = globalDir(env, "agents");
  if (globalAgents && existsSync(globalAgents)) {
    try { symlinkSync(globalAgents, join(configDir, "agents"), "dir"); } catch {}
  }
  const runConfig = buildRunConfig(task, { cwd: workDir, env });
  const prompt = [
    systemPrompt ? `<instructions>\n${systemPrompt}\n</instructions>` : "",
    outputSchema ? `Respond with ONLY a JSON document matching this schema (no prose, no code fences):\n${JSON.stringify(outputSchema)}` : "",
    `<request>\n${userPrompt}\n</request>`,
  ].filter(Boolean).join("\n\n");

  const args = ["run", "--standalone", "--format", "json", "--archived", "--model", modelRef];
  if (resolvedAgent) args.push("--agent", resolvedAgent);
  const sandboxed = task === "investigation" && Boolean(sandboxBinary(env));
  try {
    return await new Promise((resolvePromise, reject) => {
      const grouped = process.platform !== "win32";
      const child = spawn(sandboxed ? sandboxBinary(env) : "opencode", sandboxed ? [...buildSandboxArgs({ workDir, tempDir, env }), "opencode", ...args] : args, {
        cwd: workDir,
        env: {
          ...env,
          OPENCODE_CONFIG_DIR: configDir,
          OPENCODE_CONFIG_CONTENT: JSON.stringify(runConfig),
          OPENCODE_DISABLE_PROJECT_CONFIG: "1",
          OPENCODE_DISABLE_CLAUDE_CODE: "1",
          // No OPENCODE_DB override: credentials live in the user's database (verified
          // credential table); session hygiene is listing-level via --archived only.
          TMPDIR: tempDir, TMP: tempDir, TEMP: tempDir,
        },
        stdio: ["pipe", "pipe", "pipe"], detached: grouped,
      });
      const kill = (killSignal) => {
        if (grouped && child.pid) {
          try { process.kill(-child.pid, killSignal); return; } catch (err) {
            if (err.code !== "ESRCH") throw err;
          }
        }
        child.kill(killSignal);
      };
      const reader = opencodeEventReader(onText, onActivity);
      let pending = "";
      let stderr = "";
      let stopError = null;
      let spawnError = null;
      let killTimer;
      let pipeTimer;
      const stop = (err) => {
        if (stopError) return;
        stopError = err;
        kill("SIGTERM");
        killTimer = setTimeout(() => kill("SIGKILL"), killGraceMs);
      };
      const abort = () => stop(new Error("OpenCode run aborted"));
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
      const timer = setTimeout(() => stop(new Error(`OpenCode timed out after ${timeoutMs} ms`)), timeoutMs);
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (text) => {
        pending += text;
        let newline;
        while ((newline = pending.indexOf("\n")) !== -1) {
          const line = pending.slice(0, newline);
          pending = pending.slice(newline + 1);
          if (line.length > 4 * 1024 * 1024) { stop(new Error("OpenCode JSON event exceeded 4 MB")); continue; }
          try { reader.accept(line); } catch (err) { stop(err); }
        }
        if (pending.length > 4 * 1024 * 1024) { pending = ""; stop(new Error("OpenCode JSON event exceeded 4 MB")); }
      });
      child.stderr.on("data", (text) => { stderr = (stderr + text).slice(-64 * 1024); });
      child.stdin.on("error", (err) => {
        const failure = new Error(`Could not send prompt to OpenCode: ${err.message}`);
        // An early exit closes stdin before its exit status arrives; a live
        // child that refuses input still needs bounded termination.
        if (err.code === "EPIPE") pipeTimer = setTimeout(() => stop(failure), 250);
        else stop(failure);
      });
      child.stdin.end(prompt);
      child.on("error", (err) => { spawnError = err; });
      child.on("close", (code) => {
        if (stopError && grouped) kill("SIGKILL");
        clearTimeout(timer);
        clearTimeout(killTimer);
        clearTimeout(pipeTimer);
        signal?.removeEventListener("abort", abort);
        try {
          if (pending) reader.accept(pending);
          const { usage, failure, text } = reader.result();
          if (spawnError?.code === "ENOENT") {
            const missing = new Error("OpenCode CLI not found. Install OpenCode and configure provider auth to enable full-code review checks.");
            missing.setupFailure = missing.codexSetupFailure = true;
            reject(missing);
          } else if (spawnError) reject(spawnError);
          else if (stopError) reject(stopError);
          else if (code !== 0 || failure) reject(opencodeFailure(failure || stderr.split("\n").filter(Boolean).slice(-3).join(" "), code));
          else if (!text) reject(new Error("OpenCode completed without a readable final response"));
          else {
            onUsage?.(usage);
            resolvePromise(text);
          }
        } catch (err) { reject(err); }
      });
    });
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}
