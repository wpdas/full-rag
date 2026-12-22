# `.squad/squad.json`

The single source of truth. The renderer validates it and stops with a list of problems if something is wrong.
Full example: `templates/squad.example.json`.

```jsonc
{
  "version": 1,
  "project": {
    "name": "acme-web",
    "docsLanguage": "en",                 // language of generated docs
    "commands": {                         // used in docs and in each role's shell allowlist
      "install": "npm ci", "build": "npm run build", "test": "npm test",
      "lint": "npm run lint", "typecheck": "npx tsc --noEmit", "format": "...", "e2e": "npx playwright test",
      "screenshot": "npx playwright screenshot" // optional: how QA, developer and analyst capture screens
    },
    "testGlobs": ["**/*.test.ts", "e2e/**"], // files QA may edit (default: common test patterns)
    // More commands roles with shell "project" may run. A command allows any arguments after it, except for
    // make, just and task, where each target is listed. Include the way to run a single test.
    "extraAllowedCommands": ["make check", "npx vitest run"]
  },
  "harnesses": ["claude-code", "opencode", "codex"],
  "rigor": "light",                      // "light" | "strict"
  "limits": { "maxReviewCycles": 3 },
  "defaultAgent": false,                 // true: coordinator becomes the default agent (Claude Code, OpenCode)
  "evidence": {
    "screens": "ui",                     // before/after captures: "ui" (user-facing changes), "always", "off"
    "commit": false                      // true: copy evidence to .squad/evidence/<KEY>/ and commit it at close
  },
  "tracker": {
    "type": "github",                    // github | gitlab | jira | linear | notion | azure-devops | local
    "access": "cli",                     // cli | mcp | browser | paste | files
    "project": "acme/acme-web",          // repo, project key, team, database or board
    "url": "https://...",                // for browser access
    "baseBranch": "main",
    "autoComment": false,                // may the coordinator comment on issues without asking?
    "createMissing": true                // create an issue for requests that have none
  },
  "roles": {
    "<role id>": {
      "enabled": true,                   // false keeps the entry but generates nothing
      "base": "developer",               // catalog role to inherit from (default: the id itself)
      "description": "...",              // required for custom roles; overrides the catalog text
      "models": {                        // per harness; omitted = inherit the session model
        "claude-code": "sonnet",
        "opencode": "anthropic/claude-sonnet-5-5",
        "codex": { "via": "opencode", "model": "ollama/qwen3-coder", "effort": "high", "env": {} }
      },
      "effort": "high",                  // low | medium | high | xhigh | max (where the harness supports it)
      "edit": "all",                     // all | tests | docs | none  (coordinator: squad)
      "shell": "project",                // all | project | read | none
      "web": false,                      // WebFetch/WebSearch
      "canCall": ["analyst"],            // roles it may consult directly ("*" = all)
      "claudeTools": ["Read", "Grep"]    // escape hatch: exact Claude Code tool list
    }
  }
}
```

## Role catalog defaults

| Role | edit | shell | canCall | effort |
| --- | --- | --- | --- | --- |
| coordinator (required) | squad (`.squad/**`) | all | all roles | high |
| analyst | none | read | none | |
| developer | all | project | analyst | |
| qa | tests | project | none | |
| reviewer | none | read | analyst | high |
| documenter | docs | read | none | |
| devops | all | all | none | |

- `shell: project` = the project's test, lint, typecheck and format commands (plus `build` for the developer
  and `e2e` for QA), `extraAllowedCommands`, and read-only commands (`git status/diff/log/show`, `ls`, `cat`,
  `head`, `tail`, `wc`, `rg`, `grep`).
- `shell: read` = the read-only commands only.
- Roles that edit files (`edit` all, tests or docs) may also run `git add`, `git commit`, `git switch` and
  `git checkout`, to commit on the task branch. Push is not on any list: it goes through the coordinator and the operator.
- Every role may also write in `.squad/runs/**` (notes, reports, attachments, evidence), whatever its `edit`.
- The coordinator cannot be a relay: it must run natively in each harness the squad uses.
- Browser tools for screenshots: the coordinator inherits every tool, MCP servers included. Other roles in
  Claude Code get a fixed tool list; to give QA a browser MCP, set `claudeTools` with the MCP tool names, or rely
  on the `screenshot` command, which works in every harness.

## Custom roles

Any id works if it has a `description` or a `base`. Example, a security reviewer on a strong model:

```json
"security": { "base": "reviewer", "description": "Reviews changes that touch auth, payments or personal data, against OWASP ASVS. Use for those changes only.", "models": { "claude-code": "opus" } }
```

The renderer creates `.squad/roles/security.md` from the base role's template; adapt it.
