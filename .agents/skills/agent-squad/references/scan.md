# Scanning a project and writing agent-ready docs

## What to collect

Read manifests and config, not the whole codebase. Stop as soon as each item is known.

| Item | Where to look |
| --- | --- |
| Language, framework, package manager | `package.json` + lockfile, `pyproject.toml`/`uv.lock`/`poetry.lock`, `go.mod`, `Cargo.toml`, `pom.xml`/`build.gradle`, `Gemfile`, `composer.json`, `*.csproj`, `mix.exs` |
| Commands: install, build, test, lint, typecheck, format, e2e | `scripts` in `package.json`, `Makefile`, `justfile`, `Taskfile.yml`, `tox.ini`/`noxfile.py`, CI workflow steps, README |
| Test layout | test runner config (`jest.config.*`, `vitest.config.*`, `pytest.ini`, `playwright.config.*`), folders named `test`, `tests`, `__tests__`, `spec`, `e2e` |
| CI and deploy | `.github/workflows/`, `.gitlab-ci.yml`, `azure-pipelines.yml`, `Dockerfile`, `vercel.json`, `fly.toml`, `terraform/`, `k8s/` |
| Monorepo | `pnpm-workspace.yaml`, `turbo.json`, `nx.json`, `lerna.json`, Cargo or Go workspaces: record per-package commands |
| Existing agent docs | `AGENTS.md` (any folder), `CLAUDE.md`, `.claude/`, `.opencode/`, `opencode.json(c)`, `.codex/`, `.cursor/rules/`, `.cursorrules`, `.github/copilot-instructions.md`, `.windsurfrules`, `GEMINI.md` |
| Existing squad | `.squad/squad.json` (then this is update mode) |
| Tracker | `git remote -v` (GitHub, GitLab, Azure DevOps), issue keys in `git log --oneline -50` (`#123`, `PROJ-123`, `AB#123`), MCP servers in `.mcp.json`, `opencode.json`, `~/.codex/config.toml`, links in README |
| Harnesses installed | `command -v claude opencode codex` |
| Tracker CLIs | `command -v gh glab jira acli az linear`; `gh auth status` |
| Local model servers | ask; or check `curl -s localhost:11434/api/tags` (Ollama), `localhost:1234/v1/models` (LM Studio), `localhost:8080/v1/models` (llama.cpp), `localhost:8000/v1/models` (vLLM) |

Check that the commands you record actually exist (a script name in `package.json`, a target in the
`Makefile`). Do not run builds or tests during the scan unless the operator agrees: they can be slow or have
side effects.

Also record how to run a **single test file** and put it in `project.extraAllowedCommands`: developer and QA use
it constantly, and the guard blocks what is not listed.

## Documentation

### AGENTS.md

`AGENTS.md` is the shared instruction file for coding agents ([agents.md](https://agents.md)). Codex, OpenCode,
Cursor, Copilot, Gemini CLI and others read it; Claude Code reads it through `@AGENTS.md` in `CLAUDE.md`. Codex
reads at most 32 KiB of it by default: keep it short.

Sections, in this order, each only if there is something real to say:

```markdown
# AGENTS.md

<one paragraph: what the project is and who uses it>

## Setup and commands
- Install: `...`
- Dev server: `...`
- Test (all / one file): `...` / `...`
- Lint, typecheck, format: `...`

## Layout
- `src/api/`: ...
- `src/web/`: ...

## Conventions
- <naming, error handling, imports, patterns the code really follows>

## Testing
- <framework, where tests live, how to write a new one, fixtures, what CI runs>

## Gotchas
- <things that broke before or surprise newcomers: env vars, generated files, slow tests>

<!-- agent-squad:start --> ... generated, do not edit ... <!-- agent-squad:end -->
```

Rules for writing it:

- Write what the code shows, verified by reading it. Mark guesses as questions for the operator instead.
- Commands are copy-pasteable and exact. Include the single-test form: agents run it constantly.
- No marketing, no history, no duplicate of the README. Link to `docs/` for long topics.
- In a monorepo, put a short `AGENTS.md` in each package with its own commands; the nearest one wins.
- Language: `project.docsLanguage` (default English).

### CLAUDE.md

If it does not exist, it is just `@AGENTS.md` (the renderer creates it). If it exists with content, keep the
Claude-only parts there and import the shared file with an `@AGENTS.md` line.

### docs/

Propose, only when missing and useful:

- `docs/architecture.md`: components, data flow, external services, where state lives. A Mermaid diagram helps
  agents and people alike.
- `docs/decisions/NNNN-title.md` (ADRs), when the team makes decisions worth remembering.

Never create docs nobody asked for in a small project: an accurate `AGENTS.md` beats five stale files.
