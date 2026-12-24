# Linear

**Access**: Linear's official remote MCP server (the operator connects it once in the harness), or the browser
with `tracker.url` = `https://linear.app/<workspace>/issue/`.

- `tracker.project` is the team key (`ENG`). Key format `ENG-123`; Linear suggests a branch name per issue:
  use it.
- Read the issue with its sub-issues and comments; acceptance criteria are usually a checklist in the
  description.
- Updating the criteria: the MCP server can update issues. Read the description again, change only the marks of its
  checklist and send it back; if the text it returns shows no boxes, comment with each criterion and its result.
- Create issues in the team from `tracker.project`, with the template in [common.md](common.md).
- Linking: a PR whose title or branch contains the key is linked automatically when the GitHub integration is on.
