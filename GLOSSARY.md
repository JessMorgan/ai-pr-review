# AI PR Review

A review tool that narrates pull requests as interactive walkthroughs and lets the reviewer verify, comment, and approve in one place. This glossary fixes the vocabulary the tool and its docs use for providers, agent work, and review artifacts.

## Language

**Provider**:
The AI backend that performs agent tasks for a review run — one of Claude, Codex, or OpenCode. Recorded per walkthrough as `aiProvider`.
_Avoid_: model, backend, engine

**Model**:
A specific LLM a provider is asked to use for one agent task, configured per provider and task. Distinct from the provider: one provider serves many models.
_Avoid_: provider

**Agent (OpenCode)**:
A named persona inside OpenCode's own configuration that shapes how a run behaves. Selected per task; never a provider or a model.
_Avoid_: agent task, subagent

**Agent task**:
One unit of AI work performed while generating or maintaining a walkthrough — generation, patch, verification, investigation, chat, repair, research, or explanation.
_Avoid_: job, prompt

**Walkthrough**:
The narrated interpretation of a PR (or of changes since a checkpoint) that the tool generates and renders. The unit that is cached, versioned, and reviewed.
_Avoid_: report (reserved for the exported HTML form), summary

**Scoped review**:
A walkthrough of only the changes after a chosen checkpoint (a submitted review, a commit, or the previous walkthrough), produced by `--since` mode. It never replaces the full walkthrough of the PR.
_Avoid_: delta report, incremental review

**Checkpoint**:
The baseline a scoped review explains changes after: a submitted review (by URL or `review:LOGIN`), a commit/ref, or `last-walkthrough`.
_Avoid_: anchor, baseline (baseline is the git base of the diff; the checkpoint maps to one)

**Fallback chain**:
The single allowed provider switch after a failed agent task, always forward through Claude → Codex → OpenCode, never backward, and never for generation.
_Avoid_: retry (retries re-run the same provider), failover

**Pinned generation**:
Generation runs on the selected provider and fails loudly rather than producing a walkthrough from another one, so a walkthrough's `aiProvider` always names its true author.
_Avoid_: strict provider

**Investigation worktree**:
The disposable Git worktree in which a review-tip check may edit files and run commands, including one-off tests written to settle the check. Its results are recorded as evidence; its files do not outlive the check.
_Avoid_: sandbox (the OS-level bwrap boundary around the worktree is a separate, second layer)

**Scope probe**:
The empirical test that decides whether investigations may run on a given machine: writes outside the worktree must be blocked and writes inside must succeed, or every investigation on that machine refuses with a setup error.
_Avoid_: capability check

**Snapshot (pinned)**:
An immutable checkout of a specific revision under the repository cache, used for research and explanation. Because these reads can be shared across reviews, provider runs for those tasks get read-only tools.
_Avoid_: clone, mirror

**Review tip**:
A flagged concern generated with the walkthrough, then settled by an investigation into the full code as verified, a standing concern, or blocked information.
_Avoid_: warning, note ("finding" is a real field name in a settled tip's verdict JSON, not a narrative term for tips themselves)
