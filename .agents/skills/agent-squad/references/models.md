# Choosing a model per role

## Principle

A strong model plans and judges; cheaper models execute a well-closed spec; QA checks by *running* things, so
the loop catches what a cheaper developer gets wrong. Spend where a mistake costs the most: the spec, the
review of risky changes, and the decision to escalate.

## Tiers

Think in tiers, then map each tier to a model the operator can use. Model names change often: list what is
available instead of trusting this file (`opencode models`, the `/model` picker in Claude Code and Codex, the
provider's docs).

| Role | Tier | Why |
| --- | --- | --- |
| coordinator | strong | Wrong specs and wrong calls cost the most. |
| analyst | balanced | Reading and mapping code; no final decisions. |
| developer | balanced; fast for mechanical changes; local if the operator wants | Executes a closed spec, with QA in the loop. |
| qa | balanced | Value comes from running tests and reporting precisely. Must be at least as reliable as the developer it checks. |
| reviewer | strong for security, data or architecture changes; balanced otherwise | Judgment on subtle problems. |
| documenter | fast | Writing from a known diff. |
| devops | balanced | Mistakes have outside effects, but every risky step needs the operator. |

## Mapping by provider

- **Claude** (Claude Code aliases; in OpenCode use `anthropic/<full model id>`): strong = `opus` (or `fable`,
  if the operator prefers it); balanced = `sonnet`; fast = `haiku`. Claude Code also accepts full ids and
  `inherit`.
- **OpenAI** (Codex, or `openai/<id>` in OpenCode): pick the current flagship for strong, a mini model for fast.
  Codex also takes `model_reasoning_effort` per agent (the `effort` field in `squad.json`).
- **Local** (Ollama, LM Studio, llama.cpp, vLLM): see below. Use only for roles with a closed spec and QA in the
  loop.
- **Effort**: `effort` in `squad.json` is passed as `effort` (Claude Code) and `model_reasoning_effort`
  (Codex). In OpenCode, add the variant to the model id (`provider/model#high`) as `opencode models` lists it.

Mixing providers inside one harness:

| Harness | Native | Other providers |
| --- | --- | --- |
| OpenCode | any configured provider, per agent | (none needed) |
| Claude Code | Claude models only: every subagent uses the session's endpoint | relay through OpenCode or Codex |
| Codex | the session's provider (OpenAI, or `--oss` local) | relay through OpenCode or Claude Code |

So the most flexible setup for mixed models is OpenCode, and in Claude Code or Codex a foreign model is reached
through a relay ([harnesses.md](harnesses.md#relays)).

## Local models

Expect a capable local coding model (tens of billions of parameters, served with an OpenAI- or
Anthropic-compatible API) to sit about one step below the smallest current Claude model on precise,
well-specified tasks. In a test the author ran on 2026-12-15 (120 script-graded questions, one run per model),
a 35B mixture-of-experts model with high reasoning effort:

- scored 86/90 against 89/90 for Claude Haiku on the basic set, and 27/30 against 30/30 on the hard set;
  Sonnet and Opus scored full marks;
- failed on spec details (a cron field, a diff format, indentation) and long arithmetic, not on the task itself;
- **fixed 9 of the 9 coding tasks it had failed once QA sent back the failing cases** (input, expected, got):
  eight in one round, the last in two;
- dropped to 78/90 with reasoning turned off; an "uncensored" variant of the same model did worse (81/90) and
  reasoned four times less.

What this means for the squad:

- A local model is a reasonable **developer** (or documenter) when the spec is closed and QA runs real tests.
  Without the QA loop, use a small Claude or GPT model instead.
- Turn reasoning on (high effort or the model's thinking mode). Raise the client's output limit: long reasoning
  answers passed 30k tokens.
- Not for coordinator, QA, or the reviewer of critical changes.
- Privacy is partial: the coordinator (a cloud model) still reads the spec and the code it integrates.
- Check which model the server really loaded: some servers ignore the requested name.

### Wiring a local model

- **OpenCode** (simplest): Ollama is detected at `http://127.0.0.1:11434`; LM Studio (`:1234/v1`) and vLLM
  (`:8000/v1`) are built in; anything OpenAI-compatible (llama.cpp's `llama-server`, a remote box) goes under
  `providers` in the operator's OpenCode config with `"package": "@opencode/ai/providers/openai-compatible"`
  and a `baseURL`. The model id is then `<provider>/<model>`.
- **Codex**: `--oss --local-provider ollama|lmstudio`, or a `[model_providers.<id>]` with `base_url` in the
  *user* config (`~/.codex/config.toml`; project config cannot define providers). Codex needs a Responses API
  endpoint; check with a real run.
- **Claude Code**: only through a server that speaks the Anthropic Messages API, by starting a separate
  `claude` process with `ANTHROPIC_BASE_URL` (and a key from `apiKeyHelper` or the environment). Anthropic does
  not support non-Claude models this way: it can break on updates. Prefer the OpenCode relay.

Put server addresses and keys in user config or environment variables, never in `.squad/squad.json` unless
they are non-secret and the same for everyone on the team.
