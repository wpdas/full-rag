---
name: release
description: Publish a new version of full-rag, with the version number, title and notes prepared from everything done since the last release. Use when the user asks to release, publish or cut a version, bump the version, or write release notes.
---

# Release

`make release` does the mechanical part: checks, `package.json`, tag, push and GitHub release. Your part is
to choose the version and to write the title and the notes. Never do its steps by hand.

## 1. Look at what changed

```bash
git fetch --tags origin main && git status -sb
make release-notes
git log --stat "$(git describe --tags --abbrev=0 --match 'v[0-9]*' 2>/dev/null || git rev-list --max-parents=0 HEAD)..HEAD"
```

The release takes what is committed and pushed to `main`. If there are changes outside it, say so and ask
whether they should go in; commit or push them only with the user's agreement. If nothing changed since the
last release, say that and stop.

Read the diff of anything whose effect the commit subject does not make clear.

Check that `README.md` describes what this version delivers: features, defaults, setup steps and commands.
If it does not, propose the correction and get it into `main` before releasing.

## 2. Choose the version

While the major version is 0:

| Change | Example |
| --- | --- |
| Breaks callers or needs action: API, `.env`, reindexing | 0.1.3 -> 0.2.0 |
| New feature | 0.1.3 -> 0.2.0 |
| Only fixes, docs or internal changes | 0.1.3 -> 0.1.4 |

From 1.0.0 on, a breaking change raises the major version. Going to 1.0.0 is the user's decision. The first
release uses the version already in `package.json`.

## 3. Write the title and the notes

In English, to a file outside the repository, such as the session's scratchpad.

- Title: `vX.Y.Z: <the main change in a few words>`.
- Sections, only those with content: `Breaking changes`, `Added`, `Changed`, `Fixed`.
- `Upgrading` is **always** there, because machines may update on their own. Say which settings are new,
  renamed or removed, and whether documents must be indexed again; or that nothing is needed.
- Write for who runs the service: the effect, not the implementation. Join commits about one thing and leave
  out what has no effect on them.
- The repository is public: no private names, addresses, keys or details of other projects.

## 4. Confirm and publish

Show the user, in their language, the version and why, and the exact title and notes. **Wait for a clear
yes**: publishing is public. Then:

```bash
make release VERSION=X.Y.Z TITLE="vX.Y.Z: ..." NOTES=/path/to/notes.md YES=1
```

- If the checks fail, nothing was published. Show the failure; do not work around it.
- If it says that the tag was pushed but the GitHub release failed, run the same command again.

Finish with the link of the release.
