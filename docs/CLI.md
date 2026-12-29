# The `fullrag` command

`fullrag` manages the API keys of the service from the machine that runs it. It is the safe way to
create, list, rotate and revoke keys, and to see the tenants: no editing of `.env`, no restart, and a
new key is never shown on the screen or written to a log.

It is two pieces:

- the **launcher**, `scripts/fullrag`, a bash script that works with bash 3.2 (macOS) and Linux. It
  finds the repository by following its own symlink, checks the service is running, and runs the
  program inside the `rag-api` container with `docker compose exec`. The machine needs only Docker,
  except for [`fullrag update`](#update), which runs on the host and needs git and curl too.
- the **program**, in TypeScript (`src/cli/`, built to `dist/cli/main.js`), which runs inside the
  container and talks to the keys file.

## Install

```bash
make install-cli        # links ~/.local/bin/fullrag to scripts/fullrag
```

`make install-cli` never replaces a file or a link that does not point to a `scripts/fullrag` — a
link to the launcher of another folder, a moved repository, is replaced, saying so — and it never
edits your shell profile: if `~/.local/bin` is not in your `PATH`, it prints the line to add.
Set `BIN_DIR` to choose another folder. `make uninstall-cli` removes only its own link. Both are safe
to repeat.

## How a new key reaches you

A new key is shown only once, so `fullrag` copies it to your clipboard instead of printing it:

- **Not over SSH**: the first available of `pbcopy`, `wl-copy` (when `WAYLAND_DISPLAY` is set),
  `xclip` or `xsel` (when `DISPLAY` is set). You get `Key "x" copied to the clipboard. It cannot be
  shown again: paste it now.`
- **Over SSH, or without those tools**: the OSC 52 sequence to your terminal. It cannot know whether
  the terminal took it, so it says `Sent to the clipboard of your terminal. Paste it now. If nothing
  came, type s to show it.`

After any copy — or if it failed — the prompt accepts `s` to show that key, so a failed copy never
loses it. Press Enter for the next key when more than one was created; the last one says
`Press Enter to finish, or s to show it`. If the delivery ends with keys not copied yet — an Enter
past a failed copy, the input ending, or an interrupt (Ctrl+C) — the launcher names them and says
how to replace them, exiting 1, or 130 when interrupted: if it was a new key, revoke it with
`fullrag keys revoke <name>` and create another; if it was a rotation, run
`fullrag keys rotate <name> --cancel` — the old key still works. Revoking a rotated key cuts the
old one that the application still uses, which is why the two cases differ. An interrupt after
every key was copied or shown says nothing. Over SSH, or without those tools, the launcher cannot
tell whether the terminal took the key: check that it pastes before you leave the prompt, because after
that it cannot be shown.

The key only ever lives in a shell variable and in pipes: never in an argument, an environment
variable, a file on the host or a log. Under the hood the launcher passes the program a random
handoff file in the container's `/dev/shm`; the program claims it before its first change — if it
cannot be opened, nothing is created — and writes `name<TAB>key` lines there with mode `0600`; the
launcher reads and removes it. If the write fails after the keys exist, the program takes back what
it created — revoking the pair in one change, or cancelling the rotation — and leaves alone a record
another change owns; if that fails too it names them and says what to do — for a rotation, only
`--cancel`: the new value was never delivered, and finishing the rotation would cut the only key the
application uses. If the launcher cannot read the file at all, it keeps it and says the key may
exist: `fullrag keys list` shows its name. If it was a new key, revoke it with
`fullrag keys revoke <name>` and create another; if it was a rotation, run
`fullrag keys rotate <name> --cancel`: the old key still works.

`--show` prints the keys as `name<TAB>key` lines on stdout instead of copying them, which is what a
script wants. **Without a terminal, `create` and `rotate` require `--show`** and refuse before
changing anything; the same rule applies without the handoff file (for example `pnpm cli` in
development).

## Commands

Run `fullrag` alone in a terminal for a menu; `fullrag help`, `--help` and `-h` print the help, and
`--version` the version. An unknown command or option exits 2; an expected failure is one line and
exits 1.

### The menu session

`fullrag` alone on a terminal is a session: the menu comes back after every action —
`Press Enter to go back to the menu` — and ends only with Quit, q or Esc in the menu, or Ctrl+D
at the pause (exit 0), Ctrl+C (exit 130), or a TERM or HUP signal (143, 129). Esc or q in a list of keys (Rotate, Revoke) shows the
menu again at once, with no pause. The Update item — when a new release is cached, see
[Update](#update) — runs the update from the session before the menu comes back. Every round runs
the launcher again, fresh, so the delivery of a new key is the same one action has; the screen is
cleared before the title, and what was on the screen before the session goes to the scrollback,
never erased. `fullrag <command>`, and `fullrag` without a terminal, do not change: one action, the
same output and the same exit codes.

### Opening the admin panel

In a session the menu offers **Open the admin panel**. The launcher reads the address the running
container really publishes — with one `docker port` of its port 3333, never `API_BIND` or `PORT`
from `.env`, which may have changed since — and offers the ones this machine can open: localhost,
and each private IPv4 of the machine when the port is published on every interface. Only an
address the machine can open is offered — `localhost` or an IPv4; a binding on another IPv6
address is not one. Choosing one prints the address and opens it in the browser: the system
chooses the opener, `open` on macOS and `xdg-open` elsewhere — on some Linux systems `open` is
another program — the latter only with a display, in the background and detached (`setsid` when
it exists), with every descriptor on `/dev/null`, so the menu never waits. Over SSH, or without an
opener, it prints the address and opens nothing; localhost over SSH opens only on the machine that
runs the service. An address that is not localhost is plain http — the admin key crosses the
network unencrypted — described in the list, in short, to be read at 80 columns, and the warning
repeated after the address, over SSH too. With the panel off it says to set
`ENABLE_ADMIN=true` and `ADMIN_KEY` in `.env` and run `make up`; when the service publishes no address
this machine can open, it says so. The admin key is never read, printed or put in the address.

### `keys create`

```bash
fullrag keys create [--tenant a[,b]] [--access pair|read|write] [--name n] [--show] [--yes]
```

Creates one key, or a pair when the access is `pair`. What is missing is asked in a terminal: the
tenant as a line, the access as the arrow menu of the choices, in order:

1. `One key to search, another to index (recommended for applications)` — a pair: `<name>-search`
   reads and `<name>-index` writes.
2. `Search only` — a single read-only key.
3. `Search, add, replace and delete` — a single read-write key.

An invalid tenant or name typed at a question explains itself and asks again.

The names: a pair gives `<base>-search` and `<base>-index`; a single key gives `<base>`. The base is
`--name`, or the first tenant — plus `-search` or `-index` for a single key without `--name`. A name
may have at most 64 characters: one over the limit is checked before anything is created, explains
the limit, and in a terminal asks for another base name. A taken name explains itself and, in a
terminal, asks for another one.

### `keys list`

```bash
fullrag keys list
```

A table of name, tenants, access, origin and created. The keys of `API_KEYS` appear as
`.env entry <n>`, origin `.env`, without a date. A pending rotation is marked `(rotating)`.

### `keys rotate`

```bash
fullrag keys rotate <name> [--show] [--yes]
fullrag keys rotate <name> --finish [--yes]
fullrag keys rotate <name> --cancel [--yes]
```

Creates and copies the new value. The old one still works until the rotation is finished: run
`fullrag keys rotate <name> --finish` once the application uses the new one. `--cancel` is the way
out when the new value was lost: the new key stops working and the old one goes on alone. Both ask
for confirmation. While a rotation is pending, a new one is refused.

### `keys revoke`

```bash
fullrag keys revoke <name> [--yes]
```

Shows the tenants and the access, and asks for confirmation (the default is no). The keys of
`API_KEYS` are not in the file: for a name such as `.env entry 1`, it explains that the key is
removed in `.env`, followed by `make up`.

### `tenants list`

```bash
fullrag tenants list
```

A table of tenant, documents and keys: the keys show by name with their access, `(read)` or
`(write)`; the keys of `API_KEYS` as `.env entry <n>`. If Qdrant or the configuration fails, the
tenants still show, with `?` as the document count and one line on stderr. The `keys` commands never
need Qdrant nor the rest of the configuration.

### `--yes`

Skips confirmations. Without a terminal, the commands that confirm (`rotate --finish`,
`rotate --cancel`, `revoke`) require it.

## Update

```bash
fullrag update [<tag>] [--yes]
```

Takes the installation to `<tag>` — the latest published release when it is omitted — and brings the
service up on it; it needs git and curl besides Docker, and the service running, because the backup is
taken from it. The update is one script on the host,
`scripts/update.sh`: it refuses, changing nothing, a tag that does not look like `v0.0.0`, one not
newer than the installed version, tracked files changed (a `git status` that fails is not a clean
tree), HEAD not an ancestor of the tag, or another update running — a lock in the git dir, live
while the pid it holds is an update (its args show `update.sh`; a live pid whose `ps` fails or
answers nothing is busy too) and taken over from a dead or unrelated one — the pid inside the moved
folder is checked against the one judged, or the lock goes back; a lock without a pid is busy while
it is young. It then shows the releases in between, oldest first, their titles and notes (clean of
control characters: they are text from the network), and the settings in the new `.env.example`
that the current one does not have, and asks `Update to vX? A backup is saved first. [y/N]` — the
default is no; `--yes` answers it, and without a terminal it is required. After the answer comes
the backup: the collection and the keys, strictly — a backup that is not whole fails, a missing
keys file is fine. Then the image of the running service gets its second name
(`<name>:before-update`) — the build gives the name to the new image, and the containerd image
store loses the old image's id with it; when the tag fails, one line says the old image could not
be kept and going back would rebuild it, and Docker's error stays hidden — and a marker of the
swap (`fullrag-update.unfinished`: the old commit and the target tag) is written just before the
repository goes to the tag by a fast-forward merge; the image is rebuilt while the old service
runs, and the new one is brought up with a bounded wait on its healthcheck. Any failure or
interruption after the merge goes back to the old version, with the service up again: the way
back's commands run where the terminal's signals do not reach — a second Ctrl+C cannot stop it —
the code is verified back before the service, and the old image keeps its second name through the
build — whatever the update had reached, the build may have moved the name already — so the way
back puts the name back through it and the service comes up without a build; when the name could
not be put back and the service had not been brought up again, the way back says so and keeps the
marker and the second name; without the saved image — no service ran, the tag failed — it goes
straight to a build, never bringing the bad image up again first. When the way back cannot finish,
the commands to do it by hand are printed, with the backup paths. The marker is removed only at a
full success, after a way back that is verified — HEAD, clean tree, the service up when it had to
be — or when git refused the merge cleanly and the swap never began; every other exit leaves it,
and the next run finds it, before "Already up to date" could say otherwise, and prints the way out
by the real state of the repository: finish the update or go back, when HEAD is the tag and the
tree is clean; put the service in step with the code, when HEAD is the old commit and the tree is
clean; put the service up at the code that is there — no reset, HEAD is elsewhere on purpose — when
HEAD is neither of the two with a clean tree; or `git reset --hard` to the old commit — discarding
the changes in tracked files, which `git status` shows as new files the update may have left — when
the tree is dirty. Each block of commands starts with the cd to the repository and ends with the
rm of the marker; the commands are joined with `&&`, one per line, indented and without the
`update:` prefix, the paths quoted for the shell: they can be pasted. A marker that cannot be read
says so, and prints only its path and a `git status` hint. A release that needs new settings or a
reindex is not refused: it is shown before the question. `.env` and the volumes are never written,
and `docker compose down -v` never runs.

The menu offers the update: the session checks for a new release once at its start, in the
background, every descriptor on `/dev/null`, so nothing waits — at most one attempt a day, also when
it failed, and one request even with several sessions open at once (an `mkdir` lock beside the
cache; without it, no request; the attempt is written before the request, so a cache that cannot be
written makes none either). The check is the redirect of the releases page —
`https://github.com/<owner>/<repo>/releases/latest` — which GitHub answers only when a release is
published: no API, no token, nothing about the installation, and no identifying data in the request;
`curl --disable` reads no `~/.curlrc` that could break it or send credentials. The repository comes
from the origin remote, in the https and ssh forms; not GitHub — nor an address that holds a token —
no check. `UPDATE_CHECK=false` in `.env` turns it off — also `0`, `no` or `off`, in any case, and
quotes, spaces, a trailing comment, CR and an `export` prefix, as Compose reads them — and hides the
item the cache already holds; the setting is read by the command only, never by the service.

The result is cached in the git dir (`fullrag-update`), written atomically. A failed check renews
only the time: the update the cache knows stays known — offline, the menu still shows it — and when
nothing was known, none is shown. When the cached tag is newer than the installed one, the menu shows
`Update (vX available)` as its first item — described `see what changed and install it`, with the
selection still starting at `Create keys` — and choosing it runs the update from the session: the
launcher runs `scripts/update.sh <tag>`, pauses, and when the version changed runs the new launcher
in place of the session, so the session goes on with the new version; otherwise the menu comes back.
A cancelled or failed update brings the menu back too; when the cache changed under the round and
the version is no longer known, the session says so and pauses. The menu rounds read the cache and
never ask, so the item appears at the next round when the check has just ended. No other command
checks: `fullrag update` asks directly and shows the error when offline.

## Backups and restore

`make backup` saves a snapshot of the collection and, beside it, the keys file as
`backups/keys_<date>.json` with mode `0600`, read through the running container. Without a keys file,
or with the API stopped, it says so and the documents are still backed up.

`make restore FILE=backups/<name>.snapshot` replaces the collection and does not touch the keys.

`make restore-keys FILE=backups/keys_<date>.json` replaces the API keys. It warns that keys revoked
after the backup was made may come back, and asks you to type `restore keys`. The program validates
the file and writes it with the lock and rename of the key store, so an invalid file changes nothing.
It runs the program with `docker compose run --rm`, so it works even while the service keeps
restarting. These use the hidden commands `keys export` and `keys import`.

## Development

`pnpm cli` runs the program on this machine instead of inside the container, reading `.env` when it
exists. Without the handoff file, `create` and `rotate` need `--show`, the same rule as without a
terminal.