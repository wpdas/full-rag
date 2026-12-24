# Trackers: what every adapter must do

Each tracker file says how to do the things below. The coordinator uses whichever access method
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
7. **Update the acceptance criteria** before the task closes: see below.

## Updating the acceptance criteria

An issue must not close with its criteria unmarked, or marked without proof.

- **Who**: the coordinator only, from QA's verdict per criterion. The developer never marks its own work.
- **When**: after the gates pass and before the merge or the close. If a task is delivered in parts, after each approved
  part.
- **What**: mark only what QA confirmed with a test or a command. A criterion that failed or was not checked stays
  unmarked, with the reason in the result comment, and the operator hears about it before anything closes.
- **How**: the first of these the tracker offers:
  1. a native checklist, or Markdown boxes in the description: mark them (`- [ ]` to `- [x]`);
  2. a field of its own for the criteria: update that field;
  3. nothing to mark, or no permission to edit: one comment with each criterion and its result.
- **Care**: read the current text right before editing and change only the marks. Someone may have edited the issue since
  the task started, and many tools replace the whole description. If a criterion is new or its text changed, QA has not
  checked it: leave it unmarked and tell the operator. Read the issue again afterwards to confirm the result.
- **Permission**: it is an outside action, under the same rule as comments: `autoComment: true` or the operator's
  agreement. Ask once per task, not per item, together with the result comment. With `paste` access, give the operator
  the text to paste. The `local` tracker is a file in the repository, not an outside action: no need to ask.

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
