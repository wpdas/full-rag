# Azure DevOps Boards

**Access**: `az` CLI with the `azure-devops` extension (`az extension add --name azure-devops`, then
`az devops configure --defaults organization=https://dev.azure.com/<org> project=<project>`), or the Azure DevOps
MCP server.

```sh
az boards work-item show --id 123
az boards work-item create --type "User Story" --title "<title>" --description "$(cat .squad/runs/<KEY>/issue.md)"
az boards work-item update --id 123 --discussion "$(cat .squad/runs/<KEY>/comment.md)"
```

- Key format `AB#123` (links commits and PRs to the work item). Branch `feat/123-short-slug`.
- Acceptance criteria usually live in the `Microsoft.VSTS.Common.AcceptanceCriteria` field: read it, not just
  the description.
- Updating them: that field is HTML, and checklists are documented only for PRs and wikis. If the team already writes
  marks in it, read it again, change only the marks and send it whole with
  `az boards work-item update --id 123 --fields "Microsoft.VSTS.Common.AcceptanceCriteria=<html>"`. Otherwise comment with
  `--discussion`: each criterion and its result.
- Descriptions are HTML; convert the template from [common.md](common.md) when creating.
