import { test } from "node:test";
import assert from "node:assert/strict";
import { providerLabel, chatAssistantName, tipProgressText } from "../src/agent-labels.js";

test("provider labels are three-way with historical fallbacks", () => {
  for (const [provider, expected] of [
    ["claude", "Claude Code"],
    ["codex", "Codex"],
    ["opencode", "OpenCode"],
    [undefined, "Codex"],
    ["", "Codex"],
  ]) assert.equal(providerLabel(provider), expected, `providerLabel(${provider})`);

  for (const [provider, expected] of [
    ["claude", "Claude"],
    ["codex", "Codex"],
    ["opencode", "OpenCode"],
    [undefined, "Claude"],
  ]) assert.equal(chatAssistantName(provider), expected, `chatAssistantName(${provider})`);

  assert.equal(tipProgressText("claude"), "Claude Code is checking the full code…");
  assert.equal(tipProgressText("opencode"), "OpenCode is checking the full code and running relevant tests…");
  assert.equal(tipProgressText(undefined), "Codex is checking the full code and running relevant tests…");
});
