# GitLab Issues

**Access**: `glab` CLI (check `glab auth status`) or a GitLab MCP server. `tracker.project` is `group/project`.

```sh
glab issue view 42 --repo group/project --comments
glab issue create --repo group/project --title "<title>" --description "$(cat .squad/runs/<KEY>/issue.md)" --label <label>
glab issue note 42 --repo group/project --message "$(cat .squad/runs/<KEY>/comment.md)"
glab mr create --draft --title "<KEY>: <title>" --description "Closes #42"   # only with the operator's agreement
```

- Key format: `#42`. Branch `feat/42-short-slug`.
