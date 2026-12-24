---
name: agent-squad
description: Sets up and runs a squad of AI coding agents for a project (coordinator, analyst, developer, QA, reviewer, documenter, devops) that works in Claude Code, OpenCode and Codex, with a model per role (Claude, GPT or local models through Ollama, LM Studio, llama.cpp or vLLM). Scans the project, writes agent-ready docs (AGENTS.md), asks which models and issue tracker to use (GitHub, GitLab, Jira, Linear, Notion, Azure DevOps or local files), and generates every harness's agent files from one config. Use when the user wants to set up agents, subagents or an agent team for a project, update an existing squad, choose models per role, connect agents to an issue tracker, or start a task with the squad ("start task X", "work on issue 123", or a request with no issue yet, which the squad first turns into one with acceptance criteria).
license: MIT
metadata:
  version: "0.3.0"
---

# Agent squad

One config, `.squad/squad.json`, describes the squad: the roles, the model each role uses in each harness, the
issue tracker and how strict the gates are. A script turns it into the files each harness reads. The human is
the **operator** and talks to the **coordinator**; the coordinator dispatches the other roles and checks their
work.

Pick the mode from the request and the project:

- **init**: there is no `.squad/squad.json`. Set the squad up (steps 1 to 6).
- **update**: `.squad/squad.json` exists and the user wants to change roles, models, tracker or rigor, or the
  project changed a lot. Re-scan, show what changes, edit the config, re-render (steps 1, 4, 5, 6; ask only
  what changes). `.squad/workflow.md` and `.squad/roles/*.md` are never rewritten: compare them with
  `<skill>/templates/` and propose the rules they are missing, keeping what the project changed.
- **task**: the user asks to start or continue a task ("start PROJ-42", "work on #123", "build X"). Go to
  [Running a task](#running-a-task).

`<skill>` below is the folder this file is in.

## 1. Scan the project

Read [references/scan.md](references/scan.md) and collect, without reading the whole codebase: language and
framework, package manager, the build, test, lint, typecheck and e2e commands, test file locations, CI, deploy
targets, existing agent docs (`AGENTS.md`, `CLAUDE.md`, `.cursor/rules`, `.github/copilot-instructions.md`,
`.claude/agents/`, `.opencode/`, `.codex/`), which harness CLIs are installed, and which tracker the repo
already uses (git remote, issue references in commits, MCP servers configured). Run commands only to read.

Summarize what you found in a few lines, including the gaps (no tests, no README, no lint), before asking
anything.

## 2. Documentation

Agents work as well as the docs they read. Following [references/scan.md](references/scan.md#documentation):

- If `AGENTS.md` is missing or thin, draft it: overview, setup and commands, layout, conventions, testing,
  gotchas. Keep it short and operational; long explanations go to `docs/`.
- Propose `docs/architecture.md` only for projects with more than a handful of modules and no such doc.
- Never overwrite existing docs: show the additions as a diff and apply what the operator accepts.
- Existing `CLAUDE.md`, Cursor or Copilot rules with real content: move shared content to `AGENTS.md` only with
  the operator's agreement, and leave a `@AGENTS.md` import in `CLAUDE.md`.

## 3. Wizard

Ask the questions in [references/wizard.md](references/wizard.md), in at most two rounds, with your
recommendation first and the scan's findings as defaults. Use your harness's question tool when it has one
(for example AskUserQuestion); otherwise ask in one numbered message. The questions cover: harnesses, team
profile, rigor, a model per role (see [references/models.md](references/models.md)), the tracker and how to
reach it (see `references/trackers/`), what may run without approval, before/after evidence for visible
changes, and whether the coordinator becomes the default agent. These choices carry cost, privacy and risk: they are the operator's, not defaults to hide.

## 4. Write the config

Write `.squad/squad.json` following [references/config.md](references/config.md) (a full example is in
`<skill>/templates/squad.example.json`). A role whose model is not native to a harness becomes a **relay** there,
`{"via": "<harness>", "model": "<id>"}`: see [references/harnesses.md](references/harnesses.md#relays). In
update mode, change only what the operator approved.

## 5. Render

```sh
node <skill>/scripts/render.mjs --project <project root> --dry-run   # show what would change
node <skill>/scripts/render.mjs --project <project root>
```

It writes `.squad/workflow.md` and `.squad/roles/*.md` (only if missing: from then on they belong to the
project), the agent files of each harness (`.claude/agents/`, `.opencode/agents/`, `.codex/agents/`), the squad
section of `AGENTS.md`, `CLAUDE.md` (if missing), the Claude Code guard hook, and a `.gitignore` entry for
`.squad/runs/`. It refuses to overwrite agent files it did not generate: if it reports skipped files, show
them to the operator and rerun with `--force` only with their agreement. Show them the `notes` too: they say when an
`effort` was not applied or not checked in OpenCode.

Then adapt `.squad/roles/*.md` to the project: real commands, test layout, modules that need care. Keep the
role files about how this project works; harness details stay in the generated files.

## 6. Verify and hand over

- Run the project's lint and format check, with the operator's agreement if it is slow. If it complains about the
  generated files (`.squad/`, `.claude/`, `.opencode/`, `.codex/`), propose ignoring those paths in the linter's
  config (Biome, ESLint, Prettier...). Do not reformat them: the next render would undo it.
- Check each harness loads the agents: `opencode debug agents` (OpenCode), the `/agents` list (Claude Code),
  asking Codex which subagents it can spawn (the project must be trusted in Codex).
- If a role uses a local model in OpenCode, check that it reasons
  ([test](references/models.md#check-that-it-reasons)).
- If there is a relay, run its command once with a trivial brief and confirm a handoff comes back.
- Tell the operator: the files created, how to start (`claude --agent coordinator`, `opencode --agent
  coordinator`, or plain `codex`), and how to ask for a task. Suggest committing `.squad/` and the agent files.

## Running a task

You are the coordinator: read `.squad/roles/coordinator.md` and `.squad/workflow.md` and follow them. In short:

1. Fetch the issue from the tracker in `.squad/squad.json` (CLI, MCP, browser, or local file, per
   `references/trackers/<type>.md` and `common.md`). If it cannot be reached, ask the operator to paste it.
2. No issue, or a vague one? The analyst (or you, without one) drafts it: title, context, acceptance criteria,
   split into several tasks if it is big, plus open questions. Ask the operator the questions in one round,
   create the issues after they agree, and continue with the first key.
3. Write the spec in `.squad/runs/<KEY>/spec.md`, branch, dispatch the developer, then QA (and the reviewer),
   loop on rejections up to the cycle limit, update the acceptance criteria in the tracker, and report.

If `.squad/squad.json` does not exist, offer to run init first.

## Rules

- Anything that pushes, merges, deploys, publishes, deletes outside the task branch, or posts in the tracker
  needs the operator's confirmation, whatever else they allowed. The one exception is `tracker.autoComment: true`, for
  comments and acceptance criteria.
- Do not create roles the project will not use: each role costs context and money.
- A model without refusals ("uncensored", "abliterated") never gets network, upload or unattended shell tools.
- Keep secrets out of `.squad/` and the generated files: relays read keys from the environment or a key helper.
