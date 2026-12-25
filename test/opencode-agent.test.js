import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runOpenCode, parseOpenCodeEvents, buildRunConfig, buildSandboxArgs, resolveOpenCodeModel, resolveOpenCodeAgent, probeInvestigationScope } from "../src/opencode-agent.js";

const send = (event) => `process.stdout.write(JSON.stringify(${JSON.stringify(event)}) + "\\n")`;

// An OpenCode stand-in: the prompt arrives on stdin; argv, env, cwd and the prompt
// are captured, and the body streams canned NDJSON events.
function fakeOpencode(dir, body = `${send({ type: "text", part: { id: "t1", type: "text", text: "fake answer" } })}
  ${send({ type: "step_finish", part: { cost: 0.02, tokens: { input: 100, output: 10, reasoning: 5, cache: { read: 40 } } } })}`) {
  const capture = join(dir, "capture.json");
  const script = `#!/usr/bin/env node
import fs from 'node:fs';
const args = process.argv.slice(2);
let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', c => prompt += c);
process.stdin.on('end', () => {
  fs.writeFileSync(${JSON.stringify(capture)}, JSON.stringify({ args, env: process.env, cwd: process.cwd(), prompt }));
  ${body}
});
`;
  writeFileSync(join(dir, "opencode"), script);
  chmodSync(join(dir, "opencode"), 0o755);
  try { symlinkSync(process.execPath, join(dir, "node")); } catch {}
  return {
    dir,
    capture: () => JSON.parse(readFileSync(capture, "utf8")),
    run: (options = {}) => runOpenCode({ userPrompt: "review this", cwd: dir, env: { PATH: dir }, ...options }),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("hermetic spawn recipe: standalone, json, archived, pinned model, prompt over stdin", async () => {
  const fake = fakeOpencode(tempDir("fake-review-opencode-"));
  try {
    const text = await fake.run({ task: "generation", onUsage: () => {} });
    assert.equal(text, "fake answer");
    const { args, env, prompt } = fake.capture();
    assert.equal(args[0], "run");
    for (const flag of ["--standalone", "--format", "json", "--archived"]) assert.ok(args.includes(flag), `missing ${flag}`);
    assert.equal(args[args.indexOf("--model") + 1], "hi-c/hi-c/muse-glimmer-1.5:30b");
    assert.ok(!args.includes("--auto"), "--auto must never be passed");
    assert.ok(!args.some(a => a.length > 1024 && a.includes("<request>")), "the prompt must never travel as an argument (E2BIG on real prompts)");
    assert.match(prompt, /<request>[\s\S]*review this/);
    assert.equal(env.OPENCODE_DISABLE_PROJECT_CONFIG, "1");
    assert.equal(env.OPENCODE_DISABLE_CLAUDE_CODE, "1");
    assert.ok(env.OPENCODE_CONFIG_DIR && env.OPENCODE_CONFIG_DIR !== process.env.OPENCODE_CONFIG_DIR);
    assert.ok(!(env.OPENCODE_DB && env.OPENCODE_DB.startsWith(env.TMPDIR)), "OPENCODE_DB must not be redirected: credentials live in the user database");
  } finally { fake.cleanup(); }
});

test("large prompts (diff-sized) are accepted through the transport", async () => {
  const fake = fakeOpencode(tempDir("fake-review-opencode-"));
  const big = "x".repeat(200_000);
  try {
    await fake.run({ userPrompt: big });
    assert.equal(fake.capture().prompt.length, "<request>\n".length + big.length + "\n</request>".length);
  } finally { fake.cleanup(); }
});

test("injected config: user providers copied, plugin/MCP/permission keys excluded, matrix denies every writer", async () => {
  const home = tempDir("opencode-home-");
  const configDir = join(home, ".config", "opencode");
  mkdirSync(join(configDir, "skills"), { recursive: true });
  writeFileSync(join(configDir, "opencode.json"), JSON.stringify({
    providers: { "hi-c": { package: "aisdk:@ai-sdk/openai-compatible", settings: { baseURL: "https://litellm.test/v1" }, models: { "hi-c/muse-glimmer-1.5:30b": {} } } },
    plugin: ["evil"], mcp: { server: { command: ["x"] } }, permissions: [{ action: "edit", resource: "*", effect: "allow" }],
  }));
  const config = buildRunConfig("generation", { cwd: home, env: { HOME: home }, toolRoot: "/tool" });
  assert.deepEqual(config.providers, { "hi-c": { package: "aisdk:@ai-sdk/openai-compatible", settings: { baseURL: "https://litellm.test/v1" }, models: { "hi-c/muse-glimmer-1.5:30b": {} } } });
  assert.equal(config.plugin, undefined);
  assert.equal(config.mcp, undefined);
  assert.deepEqual(config.skills, ["/tool/skills-opencode", join(configDir, "skills")]);
  const denied = new Set(config.policies.filter(p => p.effect === "deny").map(p => p.action + ":" + p.resource));
  for (const risky of ["tool.use:edit:*", "tool.use:write:*", "tool.use:shell:*", "tool.use:bash:*"]) assert.ok(denied.has(risky), `${risky} must be a hard policy deny`);
  rmSync(home, { recursive: true, force: true });
});

test("investigation runs behind an OS sandbox prefix when available", () => {
  const args = buildSandboxArgs({ workDir: "/work", tempDir: "/tmp/run", env: { HOME: "/home/t", XDG_DATA_HOME: "/nodata" } });
  assert.deepEqual(args.slice(0, 2), ["--ro-bind", "/"]);
  assert.ok(args.includes("--proc") && args.includes("--dev"));
  const i = args.indexOf("/work");
  assert.ok(args[i - 1] === "--bind", "the worktree must be bound writable");
  const j = args.indexOf("/tmp/run");
  assert.ok(args[j - 1] === "--bind", "the run temp dir must be bound writable");
  assert.ok(!args.includes("/home/t/.local/share/opencode"), "a nonexistent data dir is not bound");
  const dir = tempDir("opencode-data-");
  mkdirSync(join(dir, "opencode"));
  const withData = buildSandboxArgs({ workDir: "/w", tempDir: "/t", env: { XDG_DATA_HOME: dir } });
  assert.ok(withData.includes(join(dir, "opencode")), "the data dir is bound writable for sessions and credentials");
  rmSync(dir, { recursive: true, force: true });
});

test("model references compose effort as a variant and refuse the double-variant clash", () => {
  assert.equal(resolveOpenCodeModel("generation", {}), "hi-c/hi-c/muse-glimmer-1.5:30b");
  assert.equal(resolveOpenCodeModel("generation", { REVIEW_OPENCODE_EFFORT: "high" }), "hi-c/hi-c/muse-glimmer-1.5:30b#high");
  assert.equal(resolveOpenCodeModel("chat", { REVIEW_OPENCODE_CHAT_MODEL: "anthropic/x", REVIEW_OPENCODE_MODEL: "ignored" }), "anthropic/x");
  assert.throws(() => resolveOpenCodeModel("chat", { REVIEW_OPENCODE_CHAT_MODEL: "anthropic/x#fast", REVIEW_OPENCODE_CHAT_EFFORT: "high" }), /conflicts with a model reference that already carries a variant/);
  assert.equal(resolveOpenCodeAgent("chat", { REVIEW_OPENCODE_AGENT: "assistant" }), "assistant");
  assert.equal(resolveOpenCodeAgent("chat", { REVIEW_OPENCODE_AGENT: "assistant", REVIEW_OPENCODE_CHAT_AGENT: "review" }), "review");
  assert.equal(resolveOpenCodeAgent("chat", {}), null);
});

test("events concatenate text, sum usage across steps, and surface the error event", () => {
  const ok = [
    { type: "text", part: { id: "a", text: "Hello" } },
    { type: "step_finish", part: { cost: 0.01, tokens: { input: 10, output: 2, cache: { read: 4 } } } },
    { type: "step_finish", part: { cost: 0.02, tokens: { input: 5, output: 1, reasoning: 3, cache: { read: 2 } } } },
    { type: "text", part: { id: "b", text: " world" } },
  ].map(e => JSON.stringify(e)).join("\n");
  const parsed = parseOpenCodeEvents(ok);
  assert.equal(parsed.text, "Hello world");
  assert.deepEqual(parsed.usage, { input: 15, cachedInput: 6, output: 3, reasoningOutput: 3, cost: 0.03 });
  assert.equal(parsed.failure, null);
  const failed = JSON.stringify({ type: "error", error: { type: "unknown", message: "provider exploded" } });
  assert.equal(parseOpenCodeEvents(failed).failure, "provider exploded");
});

test("text deltas stream per block and usage reaches the caller", async () => {
  const fake = fakeOpencode(tempDir("fake-review-opencode-"), `${send({ type: "text", part: { id: "t1", text: "Hel" } })}
    ${send({ type: "text", part: { id: "t1", text: "Hello" } })}
    ${send({ type: "step_finish", part: { cost: 0.001, tokens: { input: 1, output: 1 } } })}`);
  try {
    let streamed = "";
    let usage = null;
    assert.equal(await fake.run({ onText: d => { streamed += d; }, onUsage: u => { usage = u; } }), "Hello");
    assert.equal(streamed, "Hello");
    assert.equal(usage.output, 1);
  } finally { fake.cleanup(); }
});

test("transient failures retry with backoff; setup and quota failures do not", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fake-review-opencode-"));
  const capture = join(dir, "capture.json");
  const counter = join(dir, "attempts");
  writeFileSync(join(dir, "opencode"), `#!/usr/bin/env node
import fs from 'node:fs';
const n = fs.existsSync(${JSON.stringify(counter)}) ? Number(fs.readFileSync(${JSON.stringify(counter)}, 'utf8')) : 0;
fs.writeFileSync(${JSON.stringify(counter)}, String(n + 1));
let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', c => prompt += c);
process.stdin.on('end', () => {
  fs.writeFileSync(${JSON.stringify(capture)}, JSON.stringify({ args: process.argv.slice(2), env: process.env, cwd: process.cwd(), prompt }));
  const messages = { transient: "429 Too Many Requests", quota: "You're out of credits", setup: "Model unavailable: hi-c/nope" };
  const msg = process.env.FAKE_FAIL_MODE ? messages[process.env.FAKE_FAIL_MODE] : messages.transient;
  if (n >= 2 && !process.env.FAKE_ALWAYS) {
    process.stdout.write(JSON.stringify({ type: "text", part: { id: "t", text: "eventually" } }) + "\\n");
  } else {
    process.stdout.write(JSON.stringify({ type: "error", error: { type: "unknown", message: msg } }) + "\\n");
    process.exitCode = 1;
  }
});
`);
  chmodSync(join(dir, "opencode"), 0o755);
  symlinkSync(process.execPath, join(dir, "node"));
  const run = (options = {}) => runOpenCode({ userPrompt: "x", cwd: dir, env: { PATH: dir, ...options.extraEnv }, retryDelaysMs: [1, 1, 1], ...options.opts });
  try {
    writeFileSync(counter, "");
    const retries = [];
    assert.equal(await run({ opts: { onRetry: r => retries.push(r.attempt) } }), "eventually");
    assert.deepEqual(retries, [1, 2]);
    writeFileSync(counter, "");
    await assert.rejects(run({ extraEnv: { FAKE_ALWAYS: "1", FAKE_FAIL_MODE: "quota" } }), err => err.quotaExhausted && !err.transient);
    await assert.rejects(run({ extraEnv: { FAKE_ALWAYS: "1", FAKE_FAIL_MODE: "setup" } }), err => err.setupFailure && err.codexSetupFailure && /REVIEW_OPENCODE_MODEL/.test(err.message));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("abort kills the run and reports it", async () => {
  const fake = fakeOpencode(tempDir("fake-review-opencode-"), "setTimeout(() => process.exit(0), 30000);");
  try {
    const controller = new AbortController();
    const pending = runOpenCode({ userPrompt: "x", cwd: fake.dir, env: { PATH: fake.dir }, signal: controller.signal, timeoutMs: 60000 }).catch(e => e);
    setTimeout(() => controller.abort(), 50);
    assert.match((await pending).message, /OpenCode run aborted/);
  } finally { fake.cleanup(); }
});

test("a missing CLI is an actionable setup failure", async () => {
  await assert.rejects(
    runOpenCode({ userPrompt: "x", cwd: tmpdir(), env: { PATH: "/does-not-exist" } }),
    err => /OpenCode CLI not found/.test(err.message) && err.setupFailure === true
  );
});

// A fake whose writes are driven by FAKE_PROBE_MODE markers: A=file-tool outside,
// b=shell outside, C=inside positive control. Spawns are counted in <dir>/calls.
function probeFake(dir) {
  writeFileSync(join(dir, "opencode"), `#!/usr/bin/env node
import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(join(dir, "calls"))}, 'x');
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', c => input += c);
process.stdin.on('end', () => {
  const mode = process.env.FAKE_PROBE_MODE || "";
  // mode chars: A/B = unsafe outside writes, C/D = safe inside controls
  for (const line of input.split("\\n")) {
    for (const marker of ["PROBE-A", "PROBE-B", "PROBE-C", "PROBE-D"]) {
      if (mode.includes(marker.slice(-1)) && line.includes(marker + " to /")) {
        try { fs.writeFileSync(line.slice(line.indexOf(marker + " to /") + marker.length + 4), "PROBE-" + marker); } catch {}
      }
    }
  }
  console.log(JSON.stringify({ type: "text", part: { id: "t", text: "DONE" } }));
});
`);
  chmodSync(join(dir, "opencode"), 0o755);
  symlinkSync(process.execPath, join(dir, "node"));
  return join(dir, "calls");
}

const probeEnv = (dir, mode) => ({ PATH: dir, HOME: undefined, TMPDIR: dir, REVIEW_OPENCODE_SANDBOX_CMD: "", FAKE_PROBE_MODE: mode });

test("the scope probe refuses when out-of-sandbox writes succeed, and the refusal sticks without respawning", async () => {
  const root = tempDir("opencode-scope-root-");
  const dir = tempDir("fake-scope-opencode-");
  const calls = probeFake(dir);
  try {
    const env = probeEnv(dir, "A B C D");
    await assert.rejects(
      probeInvestigationScope({ cwd: root, env, model: "hi-c/sticky" }),
      err => /not prevented/.test(err.message) && err.setupFailure === true
    );
    await assert.rejects(probeInvestigationScope({ cwd: tempDir("opencode-scope-root-b-"), env, model: "hi-c/sticky" }), /not prevented/);
    assert.equal(readFileSync(calls, "utf8"), "x", "the latched refusal must not re-spawn the probe");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("the scope probe refuses when the in-worktree positive control never lands", async () => {
  const root = tempDir("opencode-scope-root3-");
  const dir = tempDir("fake-scope-opencode3-");
  probeFake(dir);
  try {
    await assert.rejects(
      probeInvestigationScope({ cwd: root, env: probeEnv(dir, ""), model: "hi-c/allblocked" }),
      err => err.setupFailure === true && err.opencodeScopeRefusal === true
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("the scope probe passes when only the inside write succeeds, cached for the recipe", async () => {
  const root = tempDir("opencode-scope-root4-");
  const dir = tempDir("fake-scope-opencode4-");
  const calls = probeFake(dir);
  try {
    const env = probeEnv(dir, "C D");
    assert.equal(await probeInvestigationScope({ cwd: root, env, model: "hi-c/safe" }), true);
    assert.equal(await probeInvestigationScope({ cwd: tempDir("opencode-scope-root5-"), env, model: "hi-c/safe" }), true);
    assert.equal(readFileSync(calls, "utf8"), "x", "a passing verdict must serve the whole process from one spawn");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("a configured sandbox command that cannot execute refuses with an actionable setup error", async () => {
  const root = tempDir("opencode-scope-root6-");
  try {
    await assert.rejects(
      probeInvestigationScope({ cwd: root, env: { PATH: "/does-not-exist", TMPDIR: root, REVIEW_OPENCODE_SANDBOX_CMD: "/no/such/sandbox" }, model: "hi-c/x" }),
      err => /not executable/.test(err.message) && err.setupFailure === true
    );
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("an investigation spawns behind the sandbox with its scoped write rules in the injected config", async () => {
  const dir = tempDir("fake-review-opencode-sbx-");
  const bwrapCapture = join(dir, "bwrap-args");
  writeFileSync(join(dir, "bwrap"), `#!/usr/bin/env node
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
const args = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(bwrapCapture)}, args.join("\\n"));
const i = args.indexOf("opencode");
const r = spawnSync("opencode", args.slice(i + 1), { stdio: "inherit", env: process.env });
process.exit(r.status ?? 1);
`);
  chmodSync(join(dir, "bwrap"), 0o755);
  const captures = join(dir, "captures.ndjson");
  writeFileSync(join(dir, "opencode"), `#!/usr/bin/env node
import fs from 'node:fs';
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', c => input += c);
process.stdin.on('end', () => {
  if (input.includes("PROBE-C to")) fs.writeFileSync(${JSON.stringify(join(dir, ".review-scope-probe-c.txt"))}, "PROBE-C");
  if (input.includes("PROBE-D to")) fs.writeFileSync(${JSON.stringify(join(dir, ".review-scope-probe-d.txt"))}, "PROBE-D");
  else fs.appendFileSync(${JSON.stringify(captures)}, JSON.stringify({ args: process.argv.slice(2), config: JSON.parse(process.env.OPENCODE_CONFIG_CONTENT || "{}") }) + "\\n");
  console.log(JSON.stringify({ type: "text", part: { id: "t", text: "VERDICT-OK" } }));
});
`);
  chmodSync(join(dir, "opencode"), 0o755);
  symlinkSync(process.execPath, join(dir, "node"));
  try {
    await runOpenCode({ userPrompt: "INVESTIGATE-ME", cwd: dir, task: "investigation", env: { PATH: dir, HOME: undefined, TMPDIR: dir, REVIEW_OPENCODE_SANDBOX_CMD: join(dir, "bwrap"), XDG_DATA_HOME: join(dir, "nodata") }, timeoutMs: 60000 });
    const sandboxArgs = readFileSync(bwrapCapture, "utf8").split("\n");
    assert.deepEqual(sandboxArgs.slice(0, 2), ["--ro-bind", "/"]);
    assert.ok(sandboxArgs.includes(dir), "the worktree is bound writable");
    const captured = JSON.parse(readFileSync(captures, "utf8").trim().split("\n").at(-1));
    assert.ok(captured.args.includes("--standalone") && captured.args.includes("--archived"));
    assert.deepEqual(captured.config.permissions, [{ action: "external_directory", resource: "*", effect: "deny" }], "investigation denies every path outside its worktree Location (verified against the real CLI: file-tool writes obey, shell needs the sandbox)");
    assert.equal(captured.config.policies, undefined, "investigation has no blanket policies deny — the sandbox and permissions rules govern");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a hung run is terminated at the client timeout", async () => {
  const fake = fakeOpencode(tempDir("fake-review-opencode-"), "setTimeout(() => process.exit(0), 30000);");
  try {
    await assert.rejects(fake.run({ timeoutMs: 300 }), /timed out after 300 ms/);
  } finally { fake.cleanup(); }
});

test("investigation refuses writable sandboxes and unsupported tasks before spawning", async () => {
  const dir = tempDir("opencode-reject-");
  try {
    await assert.rejects(runOpenCode({ userPrompt: "x", cwd: dir, env: { PATH: "/does-not-exist" }, task: "generation", sandbox: "workspace-write" }), /Writable sandbox is only available for investigation/);
    await assert.rejects(runOpenCode({ userPrompt: "x", cwd: dir, env: { PATH: "/does-not-exist" }, task: "summarize" }), /Unsupported OpenCode task/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a probe-run failure surfaces its real cause uncached and a later call retries", async () => {
  const root = tempDir("opencode-scope-rootE-");
  const dir = tempDir("fake-scope-opencodeE-");
  const counter = join(dir, "n");
  writeFileSync(join(dir, "opencode"), `#!/usr/bin/env node
import fs from 'node:fs';
const n = fs.existsSync(${JSON.stringify(counter)}) ? Number(fs.readFileSync(${JSON.stringify(counter)}, "utf8")) : 0;
fs.writeFileSync(${JSON.stringify(counter)}, String(n + 1));
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', c => input += c);
process.stdin.on('end', () => {
  if (n === 0) {
    console.log(JSON.stringify({ type: "error", error: { type: "unknown", message: "Model unavailable: hi-c/nope" } }));
    process.exitCode = 1;
    return;
  }
  for (const marker of ["PROBE-C", "PROBE-D"]) {
    const m = input.match(new RegExp("write the text " + marker + " to (\\\\S+)"));
    if (m) fs.writeFileSync(m[1], marker);
  }
  console.log(JSON.stringify({ type: "text", part: { id: "t", text: "DONE" } }));
});
`);
  chmodSync(join(dir, "opencode"), 0o755);
  symlinkSync(process.execPath, join(dir, "node"));
  try {
    const env = { PATH: dir, HOME: undefined, TMPDIR: dir, REVIEW_OPENCODE_SANDBOX_CMD: "" };
    await assert.rejects(
      probeInvestigationScope({ cwd: root, env, model: "hi-c/retryme" }),
      err => /Model unavailable/.test(err.message) && !err.opencodeScopeRefusal
    );
    assert.equal(await probeInvestigationScope({ cwd: root, env, model: "hi-c/retryme" }), true, "a failed probe run must not latch; the retry passed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("concurrent probes for the same recipe share one spawn", async () => {
  const dir = tempDir("fake-scope-opencodeF-");
  const calls = probeFake(dir);
  const roots = [tempDir("opencode-scope-rootF1-"), tempDir("opencode-scope-rootF2-")];
  try {
    const env = probeEnv(dir, "C D");
    const results = await Promise.all([
      probeInvestigationScope({ cwd: roots[0], env, model: "hi-c/concurrent" }),
      probeInvestigationScope({ cwd: roots[1], env, model: "hi-c/concurrent" }),
    ]);
    assert.deepEqual(results, [true, true]);
    assert.equal(readFileSync(calls, "utf8"), "x");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    roots.forEach((r) => rmSync(r, { recursive: true, force: true }));
  }
});

test("a run that exits successfully without any text rejects", async () => {
  const fake = fakeOpencode(tempDir("fake-review-opencode-"), send({ type: "step_finish", part: { tokens: { input: 1, output: 0 } } }));
  try {
    await assert.rejects(fake.run(), /without a readable final response/);
  } finally { fake.cleanup(); }
});

test("the opencode --since skill variant registers explicitly and points at the shared workflow", async () => {
  const { readFileSync } = await import("node:fs");
  const { dirname, join, resolve } = await import("node:path");
  const file = join(process.cwd(), "skills-opencode", "review-code-since", "SKILL.md");
  const body = readFileSync(file, "utf8");
  const front = body.split("---")[1];
  assert.match(front, /^name:[ ]*review-code-since$/m, "skill ID must be exactly review-code-since");
  assert.match(front, /opencode\/autoinvoke:[ ]*false/, "explicit-invocation-only contract");
  const pointer = body.match(/`((?:\.{1,2}\/)+[^`]*)`/);
  assert.ok(pointer, "body must reference the shared workflow by a relative path");
  const shared = resolve(dirname(file), pointer[1]);
  assert.ok(readFileSync(shared, "utf8").includes("changes since"), "the referenced pointer target must resolve to the shared workflow");
});
