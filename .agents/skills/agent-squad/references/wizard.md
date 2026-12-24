# Wizard

Ask in at most two rounds. Put your recommendation first, fill defaults from the scan, and skip questions whose
answer is already known (in update mode, ask only about what changes). Question tools often allow at most four
questions per call: round 1 is the four below, round 2 the rest (in two calls if needed).

## Round 1

1. **Harnesses**: where will the squad run? (multi-select) Claude Code, OpenCode, Codex. Default: the ones
   installed.
2. **Team profile**:
   - *lite* (recommended for small projects): coordinator, developer, QA.
   - *standard*: lite + analyst + reviewer + documenter. The analyst writes the tasks: drafts issues from loose
     requests, splits big ones, and brings back questions.
   - *full*: standard + devops.
   - *custom*: pick roles one by one.
3. **Rigor**:
   - *light* (recommended to start): QA always, review for risky changes, no SHA stamps.
   - *strict*: QA and review on every change, approvals bound to the commit SHA, verdicts posted on the PR,
     separate worktrees. Worth it for teams, regulated code, or many agents in parallel.
4. **Tracker**: where tasks live. GitHub Issues, Jira, Linear, Notion, Azure DevOps, GitLab, local files
   (`.squad/tasks/`). Default: what the scan found.

## Round 2

5. **Models per role**: show a proposal built from [models.md](models.md) for the harnesses chosen, as one line
   per role (`developer: sonnet (Claude Code), anthropic/claude-sonnet-5-5 (OpenCode)`), and ask whether to keep
   it, make it cheaper, make it stronger, or bring in a local model (then: which server, which model, which
   roles; default *developer only*). For a local model in OpenCode, native or through a relay, also ask the reasoning
   **level**, from the variants the model has: recommend *high* for the developer, and say that without one it may not
   reason at all. Write it as `effort`, then run [the reasoning test](models.md#check-that-it-reasons) and show the
   result. Use model ids exactly as the harness lists them (`opencode models`, the
   `/model` picker); if a provider is not connected yet, say so and tell the operator how to connect it.
6. **Tracker access**: how agents reach it. Options in order of preference: an MCP server already configured,
   the official CLI (`gh`, `glab`, `acli`, `az`), the browser (Claude in Chrome or another browser tool, only
   if the harness has one), or "I will paste issues". Also: the project/board/database to use, and whether the
   coordinator may comment on issues and mark their acceptance criteria without asking (`autoComment`, default no).
7. **Approvals**: what runs without asking. Default: reading, the project's test/lint/typecheck commands and
   read-only git. Always asks: push, deploy, publish, delete, posting in the tracker, installing packages.
   Extra commands to allow go to `project.extraAllowedCommands`.
8. **Evidence** (only when the project has a UI, a CLI or an API whose output a person looks at): capture
   before/after evidence for each problem found? Default *user-facing changes only*, kept local. Ask for the
   screenshot command if the scan did not find one (for web apps, `npx playwright screenshot <url> <file>`
   needs Playwright installed), and whether evidence should be committed.
9. **Default agent**: make the coordinator the default session agent in Claude Code and OpenCode? Default
   *no*: the operator starts it with `--agent coordinator` or asks for the squad in a plain session, and other
   sessions work as usual.

Also confirm, without a separate question when the scan is clear: the commands and test globs found, the base
branch, and the docs language.

## After the answers

Show the final squad in a short list (role, model per harness, relay if any), and the files that will be
created. Write the config and render after the operator agrees.
