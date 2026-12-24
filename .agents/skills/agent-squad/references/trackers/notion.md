# Notion

**Access**: Notion's official MCP server (the operator connects it and shares the task database with the
integration), or the browser with `tracker.url` = the database URL.

- `tracker.project` is the task database name or URL. Write down in `tracker.notes` the property names the team
  uses (for example `Status`, `Assignee`, `Acceptance criteria`, an `ID` property).
- A task is a page in that database: read its properties and its body. Acceptance criteria are usually a
  to-do list in the body.
- Updating the criteria: read the page with `notion-fetch`, then use `notion-update-page` with `update_content`, which
  replaces only the text it matches: one replacement per to-do, copied exactly as it was read. It skips what does not
  match, so read the warnings it returns. If the criteria are a property, update that property.
- Key format: the database's unique `ID` property if it has one (for example `TASK-12`); otherwise use a short
  slug of the title and keep the page URL in the spec.
- Creating a task: a new page in the database with the title, the properties the team fills in, and the
  template from [common.md](common.md) as the body.
