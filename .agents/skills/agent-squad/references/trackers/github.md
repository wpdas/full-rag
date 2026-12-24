# GitHub Issues

**Access**: `gh` CLI (check `gh auth status`) or the GitHub MCP server. `tracker.project` is `owner/repo`.

```sh
gh issue view 123 --repo owner/repo --json number,title,body,labels,state,comments,url
gh issue create --repo owner/repo --title "<title>" --body-file .squad/runs/<KEY>/issue.md --label <label>
gh issue comment 123 --repo owner/repo --body-file .squad/runs/<KEY>/comment.md
gh issue edit 123 --repo owner/repo --add-label in-progress
gh pr create --draft --title "<KEY>: <title>" --body "Closes #123"   # only with the operator's agreement
```

- Key format: `#123` (branch `feat/123-short-slug`). `Closes #123` in the PR body closes the issue on merge.
- Acceptance criteria: boxes in the body. `gh issue edit` replaces the whole body, so save it, change only the marks and
  send it back at once. Do it before merging a PR that says `Closes #123`.

  ```sh
  gh issue view 123 --repo owner/repo --json body --jq .body > .squad/runs/<KEY>/issue-body.md
  gh issue edit 123 --repo owner/repo --body-file .squad/runs/<KEY>/issue-body.md
  ```
- Issue templates in `.github/ISSUE_TEMPLATE/`: follow them when creating issues.
- Projects (boards): `gh project item-list` / `gh project item-edit` if the team tracks status there.
