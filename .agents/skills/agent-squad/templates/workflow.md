# Squad workflow

This file is how the squad works in this project. It was created by agent-squad and now belongs to the project:
edit it when the way of working changes. It describes **how to work**, not what happened: incidents and history
go to the tracker or the changelog.

`rigor` in `.squad/squad.json` picks the rule set: **light** (default) or **strict**. Rules marked *(strict)*
apply only in strict mode.

## People and roles

- **Operator**: the human. Gives tasks, answers questions, approves anything with an outside effect.
- **Coordinator**: the only role that talks to the operator. Turns requests into specs, dispatches, checks
  gates, reports. Never writes production code.
- **Other roles** (`.squad/roles/`): do one kind of work and hand back to the coordinator.

Work moves through the coordinator (hub and spoke). A role may consult another role directly with a *question*
when its `canCall` list allows it (for example, the developer asks the analyst where something lives), but
finished work always goes back to the coordinator, which decides what comes next. This keeps one owner of the
task state, and it works the same in every harness.

## Task states

```
NEW -> REFINED -> IN_DEV -> DEV_READY -> IN_QA -> (IN_REVIEW) -> APPROVED -> DONE
                     ^                     |            |
                     +------ CHANGES ------+------------+
any state -> BLOCKED (needs the operator) -> back to where it stopped
```

- **NEW**: the task exists (issue or request). The coordinator reads it.
- **REFINED**: there is a spec (below) and the operator did not object. Light mode: the coordinator decides
  when the spec is clear. Strict mode: the operator confirms the acceptance criteria.
- **IN_DEV / DEV_READY**: the developer works on the task branch and hands off with the commit SHA.
- **IN_QA / IN_REVIEW**: QA checks every acceptance criterion; the reviewer reads the diff. Light mode: review
  runs when the change touches security, data, public contracts or architecture, or when the operator asks.
  Strict mode: always, in parallel with QA.
- **CHANGES**: QA or review rejected. Back to the developer with the report.
- **APPROVED**: all required gates passed on the same SHA. The documenter runs if docs are affected,
  and the coordinator updates the acceptance criteria in the tracker (below) before any merge or close.
- **DONE**: the coordinator reported to the operator and, if configured, to the tracker. Opening the PR,
  merging and closing the issue follow the operator's instructions.

**Cycle limit**: after `limits.maxReviewCycles` rejections (default 3), stop and escalate to the operator with
options: rewrite the spec, split the task, or move the work to a stronger model.

## The spec

Written by the coordinator (with the analyst when needed), saved in `.squad/runs/<task>/spec.md`:

```
task: <KEY> — <title>
goal: <one or two sentences>
context: <why, links to the issue and docs>
scope: <files or modules expected to change>
out of scope: <what must not change>
acceptance criteria:            (same numbers and order as in the issue)
  1. <observable, verifiable statement>
  2. ...
checks: <commands that must pass: test, lint, typecheck>
references: <attachments and links that matter, with what each one shows>
```

The closer the spec, the cheaper the model that can implement it.

## Handoff message

Every role ends its turn with this block, at most 12 lines. The coordinator relays it; no one rewrites it.

```
[HANDOFF] task: <KEY> | from: <role> | to: <role or coordinator> | state: <STATE>
branch: <branch> | sha: <full SHA or "none">
summary: <what was done, one or two lines>
checks: <commands run and their result>
criteria: <QA only: 1 pass | 2 fail | 3 not checked (reason), numbered as in the issue>
evidence: <test names, report path, evidence/F<n> pairs, PR or comment link>
not_covered: <what was not checked, or "none">
risks: <what could break, denied commands, open questions, or "none">
next: <the action you expect, for example "qa: verify criteria 1-3">
```

## Gates

- **QA** (always): every acceptance criterion is checked by a test or a reproducible command. Each failure is
  reported as case, expected, got, and the command that shows it. Verdict: `APPROVED` or `REJECTED`.
- **Review** (see IN_REVIEW above): only real problems, each with file, line, the scenario that breaks and a
  suggested fix. Verdict: `APPROVED` or `REJECTED`.
- *(strict)* A verdict is valid only for the SHA it names. Any new commit voids earlier approvals.
- *(strict)* Each verdict is posted on the PR as `<QA | REVIEW> — <APPROVED | REJECTED> at <full SHA>`, and the
  coordinator checks both before APPROVED.
- *(strict)* QA and review run in separate worktrees at the same SHA, so they do not disturb each other.
- *(strict)* New tests must pass five times in a row; mocks must follow the real contract.

## Acceptance criteria in the tracker

After the gates pass and before the merge or the close (or after each approved part, if the task is delivered in parts),
the coordinator updates the criteria in the issue. The developer never marks its own work.

- Mark only what QA confirmed with a test or a command. The rest stays unmarked, with the reason, and the operator is told
  before anything closes.
- Mark the checklist or the boxes in the description; without them, update the criteria field; without anything to mark,
  or without permission to edit, comment with each criterion and its result.
- Read the current text right before editing and change only the marks: someone may have edited the issue, and many tools
  replace the whole description. A criterion that is new or was reworded has not been checked: leave it unmarked.
- It follows the same rule as comments (`tracker.autoComment` or the operator's agreement), asked once per task. With the
  `local` tracker the task is a file in the repository: no need to ask.

## Attachments and references

People and other agents share material with the squad: screenshots, mockups, PDFs, logs, links, documents,
reports from other AI tools. Nothing shared is lost or retyped from memory:

- Files go to `.squad/runs/<KEY>/attachments/`, keeping the original name (prefix a number if two collide).
  Links stay links. Material that is already attached to the issue in the tracker is read from there.
- The spec and the issue list each item under `references`: the path or URL, its kind, who shared it, and what
  in it matters for the task ("mockup: the total line moves under the coupon field").
- Every role reads the references its work depends on, with its harness's tools: images and PDFs can be read
  as files, links fetched, tracker attachments read through the tracker's access method.
- New files go to the tracker only with the operator's agreement (uploading is an outside action). Many tracker
  CLIs cannot upload; then the file stays local and the issue mentions it.
- Never store secrets, credentials or personal data in attachments; ask the operator to redact them.

## Evidence: before and after

When a task fixes or improves something you can see (a screen, a page, a report, a CLI output, an API
response), the squad keeps proof of what changed. This matters most in loops where QA keeps finding problems:
each one gets a record, and the operator sees every fix without rerunning anything.

- Each problem found gets an id, `F1`, `F2`, ..., in order, for the whole task.
- **Before**: captured when the problem is first seen: by the analyst reproducing a reported bug, by QA when a
  check fails, or the operator's own screenshot from the attachments.
- **After**: captured by QA at the SHA that fixes it, with the same steps, viewport and data as the before.
- Files: `.squad/runs/<KEY>/evidence/F<n>-<slug>-before.<ext>` and `...-after.<ext>`. Screens as `.png` (the
  project's `screenshot` command, or a browser tool if the role has one); terminal and API output as `.txt`,
  which is easier to diff than a picture.
- `.squad/runs/<KEY>/evidence/evidence.md` indexes them, one row per finding: id, what is wrong, acceptance
  criterion, before file and SHA, after file and SHA, status (open, fixed, won't fix).
- `evidence` in `.squad/squad.json` says when to capture (`screens: "ui"` for user-facing changes only,
  `"always"`, or `"off"`) and whether evidence is committed. With `commit: true`, the coordinator copies the
  task's `evidence/` to `.squad/evidence/<KEY>/` at close and commits it on the task branch; by default it stays
  local in the run folder.
- The coordinator's final report lists the pairs. Posting them on the PR or the issue follows the same rule as
  any other outside action.

## Run state

`.squad/runs/<task>/` (not committed) holds `spec.md`, the briefs sent to relayed roles, reports,
`attachments/`, `evidence/` and `state.md`: the current state and one line per handoff. A new session resumes a task by reading it.

## Branches and commits

- One branch per task: `<type>/<KEY>-<short-slug>` (type: feat, fix, chore, docs, refactor).
- Commit messages cite the task key. Only the developer, documenter and devops commit.

## Always ask the operator

Push, merge, deploy, publish, delete outside the task branch, change CI secrets, post in the tracker or edit an issue
*(except comments and acceptance criteria when `tracker.autoComment` is true)*, and install new dependencies.
