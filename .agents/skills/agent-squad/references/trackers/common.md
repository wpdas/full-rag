# Trackers: what every adapter must do

Each tracker file says how to do these five things. The coordinator uses whichever access method
`tracker.access` names, and falls back in this order: MCP, CLI, browser, paste.

1. **Read** an issue: title, description, acceptance criteria, labels, status, comments, linked issues, and
   attachments that matter (designs, logs).
2. **Create** an issue for a request that has none: title, context, acceptance criteria as a checklist,
   labels. Show the draft to the operator before creating it.
3. **Comment** with the result (only with the operator's agreement or `autoComment: true`): state, branch, PR,
   what was checked, what is left. Keep it under 1,500 characters; details live in the PR.
4. **Move** the issue to another status, only when the operator asks or the team's workflow says so.
5. **Link** the branch or PR to the issue (key in the branch name and PR title is usually enough).
6. **Read attachments** (screenshots, PDFs, files) and linked documents, saving copies the squad needs in
   `.squad/runs/<KEY>/attachments/`. Uploading new files needs the operator's agreement, and many CLIs cannot
   do it: then use the browser or MCP, or leave the file local and mention it in a comment.

## Issue template

```
## Context
<the problem, who it affects, links>

## Acceptance criteria
- [ ] <observable, verifiable>
- [ ] <...>

## Out of scope
<optional>
```

## Browser fallback

When the tracker has no MCP server or CLI available but the harness has a browser tool (Claude in Chrome,
OpenCode or Codex browser tools, Playwright MCP):

- Open the issue URL (`tracker.url` + key) in a new tab, read the page text, close the tab you opened.
- The operator must already be signed in; never type credentials.
- Creating or commenting through the browser is an outward action: confirm with the operator first, and
  prefer giving them the text to paste when the form is complex.

## Paste fallback

If nothing else works, ask the operator to paste the issue (or its export). Never invent its content.
