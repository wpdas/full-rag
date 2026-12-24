# Jira

**Access**, in order of preference:

1. **Atlassian's official remote MCP server** (Jira and Confluence): the operator connects it once in the
   harness; the coordinator then reads, creates and comments on work items through its tools.
2. **Atlassian CLI** (`acli`, authenticated once by the operator):

   ```sh
   acli jira workitem view PROJ-42
   acli jira workitem create --project PROJ --type Task --summary "<title>" --description "$(cat .squad/runs/<KEY>/issue.md)"
   acli jira workitem comment create --key PROJ-42 --body "$(cat .squad/runs/<KEY>/comment.md)"
   ```

   Check the exact subcommands with `acli jira workitem --help`; they change between versions.
3. Browser, with `tracker.url` set to the site (`https://<site>.atlassian.net/browse/`).

- `tracker.project` is the project key (`PROJ`). Key format `PROJ-42`; branch `feat/PROJ-42-short-slug`.
- Acceptance criteria may live in a custom field or in the description: read both.
- Updating them: if they are in a field of their own, read it with `getJiraIssue` and update it with `editJiraIssue` (MCP
  server). If they are in the description, use a comment with each criterion and its result: we found no official
  confirmation of markable boxes there, and rewriting the description can lose its formatting.
- Status changes follow the board's workflow; never move an item without the operator's say-so.
- Jira descriptions use Atlassian Document Format through the API; plain text or Markdown through the CLI and
  MCP is converted for you.
