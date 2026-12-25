---
name: review-code-since
description: Explain only the changes to a PR or branch after a chosen commit, submitted review, or previous walkthrough. Use only when the user explicitly requests a changes-since or post-review walkthrough; ordinary code review and full-PR walkthrough requests do not invoke this skill.
metadata:
  opencode/autoinvoke: false
---

# Explain changes since a checkpoint (OpenCode)

Follow `../../skills/review-code-since/SKILL.md` relative to this file's resolved source location; it holds the shared workflow, CLI examples, baseline verification and report checks. OpenCode specifics:

- Run the generator with `--opencode` (or leave the user's saved default) so every agent task — research, writing, investigation — runs on OpenCode; scoped mode inherits the provider the generator resolves.
- The shared instruction to choose `--claude`, `--codex` or `--opencode` applies only when the user names that provider; otherwise retain the configured default.
