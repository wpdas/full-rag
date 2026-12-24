# Harnesses

What the renderer generates for each harness, how roles call each other there, and what was verified.
Verified on 2026-12-21 with Claude Code 2.1.354, OpenCode 2.5.1 and Codex CLI 0.179.0. Formats move fast: if a
harness stops loading the files, check its docs and fix `scripts/render.mjs`, not the generated files.

## Claude Code

- **Files**: `.claude/agents/<role>.md` (frontmatter `name`, `description`, `tools`, `model`, `effort`).
  The coordinator has no `tools` line, so it inherits every tool, including MCP servers for the tracker.
- **Start**: `claude --agent coordinator` (or `"agent": "coordinator"` in `.claude/settings.json` when
  `defaultAgent` is true). A plain session works normally, and becomes the coordinator when the operator asks
  for the squad ("start task X").
- **Calls**: the coordinator delegates with the Agent tool. Roles with `canCall` get the Agent tool too; their
  prompt names whom they may consult.
- **Limits**: `tools` takes bare tool names, so command and path limits are enforced by a guard hook:
  `.squad/hooks/squad-guard.mjs`, registered once as a `PreToolUse` hook in `.claude/settings.json`. Claude
  Code passes the acting agent as `agent_type`; the guard looks up its limits in `.squad/hooks/guards.json`
  and blocks (exit 2) commands outside the role's list and edits outside its globs. It parses the command line
  (quotes, operators, line breaks, redirections) and checks options that turn a read into a write, such as
  `git branch -D` or `git checkout <ref> -- <path>`. It also refuses `.env` files and private keys, and changes
  to its own configuration. It prevents mistakes, it is **not a sandbox**: a role that edits code and runs tests
  can run anything through them. Hooks declared in an agent's
  own frontmatter did not fire in tests, which is why the hook lives in project settings.
- **Agent teams** (`CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1`): experimental peer messaging between teammates.
  The squad does not depend on it; the generated agent types can be used as teammates if the operator wants.

## OpenCode

- **Files**: `.opencode/agents/<role>.md` (v2 format: `description`, `mode`, `model` as `provider/model`,
  `permissions` as an ordered list of `{action, resource, effect}`; the last matching rule wins). `effort` becomes a
  variant, `provider/model#variant` ([rules](config.md#effort-in-opencode)).
- **Start**: `opencode --agent coordinator` (or `default_agent` in `opencode.json`).
- **Calls**: the coordinator is `mode: primary` and starts the others (`mode: subagent`) through the subagent
  tool. `permissions` with `action: subagent` allow exactly the roles in `canCall`.
- **Limits**: native. Edits are allowed by glob (tests, `**/*.md`), shell by command prefix, everything else
  asks. Workers (`<role>-worker`, used by relays) turn every `ask` into `deny`, because `opencode run` cannot
  answer prompts.
- Check: `opencode debug agents` lists the agents with their resolved model and permissions.

## Codex

- **Files**: `.codex/agents/<role>.toml` (`name`, `description`, `developer_instructions`, `model`,
  `model_reasoning_effort`). There is no coordinator file: the main Codex session is the coordinator through
  the squad section of `AGENTS.md`.
- **Trust**: Codex loads project `.codex/` only for trusted projects (trust it once interactively, or
  `codex exec --trust`).
- **Calls**: subagents are on by default in current releases; the coordinator spawns them by name.
- **Limits**: sandbox and approval policy come from the parent session, not the agent file. Per-role limits are
  prompt-level only. Run Codex with `--sandbox workspace-write` and approvals on.
- **Models**: an agent file cannot set `model_provider`. A role on another provider is a relay.

## Relays

A role whose model is not native to a harness is configured as
`"models": { "<harness>": { "via": "<other harness>", "model": "<id>" } }`. In that harness the role's agent
file becomes a thin relay (a cheap model with Read, Write and Bash) that:

1. writes the brief to `.squad/runs/<task>/<role>-brief.md`, with the Write tool and not the shell;
2. runs the worker non-interactively in the other harness;
3. returns the worker's handoff unchanged, or `BLOCKED` if it failed. It never does the work itself.
   In OpenCode the relay can read only `.squad/runs/`: a local model with access to the code answered the brief
   itself instead of calling the worker (seen on 2026-12-22).

Worker commands generated:

| via | Command | Worker definition |
| --- | --- | --- |
| `opencode` | `opencode run --agent <role>-worker -m <model>[#<effort>] --format json "<brief>"` | `.opencode/agents/<role>-worker.md`, hidden, asks become denies |
| `claude-code` | `claude -p --agent <role>-worker --model <model> --permission-mode dontAsk --allowedTools '<list>' --output-format json "<brief>"` | `.claude/agents/<role>-worker.md` |
| `codex` | `codex exec -m <model> [--oss --local-provider <p>] [-c model_reasoning_effort=<effort>] -s workspace-write --ephemeral -o <result> "<brief>"` | none: the prompt points at `.squad/roles/<role>.md` |

Optional fields: `effort`, `env` (non-secret environment variables, for example a local server address) and,
for Codex, `localProvider`.

Notes:

- `opencode run -m` replaces the agent file's model, variant included, so the renderer writes the variant in both
  (checked on 2026-12-24 with OpenCode 2.6.7).
- `limits.workerSteps` (default 100) becomes `steps` in OpenCode workers, so one that repeats itself does not run forever.
  At the limit OpenCode turns the tools off and the model answers with what it has; if that is no handoff, the relay
  reports `BLOCKED`. It does not stop a single command that hangs, and Claude Code and Codex workers have no such limit.
  Tested on 2026-12-24 with OpenCode 2.6.7 and a limit of 5: the worker returned a `BLOCKED` handoff.
- A relay may run the worker, `mkdir` and `git status` (plus `ls` and `cat` in Claude Code), and its instructions list
  them: otherwise it loses calls to harmless commands that are denied, such as `echo` or `git -C <folder> status`.
- Workers can take minutes; the relay runs them in the background when its shell has a time limit (Claude
  Code's Bash stops at 10 minutes).
- A relay from Codex runs inside Codex's sandbox: the worker may need network access to reach its model.
- Verified: an OpenCode worker on a local model, relayed from the squad files, read the workflow, ran allowed
  commands, had `curl` and `git push` denied, and returned a well-formed handoff.
- `--allowedTools` takes one comma-separated value; a prompt after a space-separated list is swallowed as a
  tool name.
