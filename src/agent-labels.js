/**
 * Single source of truth for how each AI provider is named and described to
 * the reviewer. Historical stored data predates provider recording: absent or
 * unknown provider values land on the surface's historical default (Codex for
 * deep-dive explanations, Claude for chat), exactly as before this file existed.
 */
export function providerLabel(provider) {
  return provider === "claude" ? "Claude Code" : provider === "opencode" ? "OpenCode" : "Codex";
}

export function chatAssistantName(provider) {
  return provider === "codex" ? "Codex" : provider === "opencode" ? "OpenCode" : "Claude";
}

export function tipProgressText(provider) {
  if (provider === "claude") return "Claude Code is checking the full code…";
  return `${provider === "opencode" ? "OpenCode" : "Codex"} is checking the full code and running relevant tests…`;
}
