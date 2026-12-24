# Local tasks (no tracker)

Tasks live in the repository, in `.squad/tasks/`, one file per task. Good for solo projects and prototypes.

- Key format `SQ-<n>`: take the next number after the highest file in the folder.
- File `.squad/tasks/SQ-7.md`:

  ```markdown
  ---
  id: SQ-7
  title: Add CSV export to the reports page
  status: open        # open | in-progress | done | dropped
  created: 2026-12-21
  ---

  ## Context
  ...

  ## Acceptance criteria
  - [ ] ...
  ```

- Attachments of a local task live next to it, in `.squad/tasks/SQ-7/` (committed with the task), and the
  task's `## References` section lists them. Keep large or private files out of the repository.
- The coordinator marks the criteria QA confirmed (`- [x]`) once the gates pass, as in [common.md](common.md), updates
  `status`, and adds a `## Result` section at the end
  (branch, SHA, checks). Commit the task file with the change.
- To move to a real tracker later, create the issues from these files and switch `tracker` in `squad.json`.
