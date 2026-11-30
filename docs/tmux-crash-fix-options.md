# Ways to fix the tmux hyperlink crash — measured, not guessed

Companion to `docs/tmux-crash.md` (root cause) and `docs/tmux-crash-upstream-issue.md` (report draft).
Everything below was tested today on this machine, on throwaway sockets (`-S <name>`), never on `main`.

## The bug in one line

`win32/win32-terminfo.c:169` ships exactly **one** capability that takes a string parameter —

```c
{ "Hls",   "\033]8;%p1%s;%p2%s\033\\", 0, 0, 1 },   /* the only %s in the whole table */
```

— and `tty-term.c` passes those two `char *` through a 32-bit `long` into the fork's own `tparm()`,
which dereferences the truncated address (`c0000005` at `tmux.exe+0x9a068`). `Hls` is used only for
drawing OSC 8 hyperlinks, so **hyperlinks are the only possible trigger** on this build.

## End-to-end proof that this is *your* crash

Verbose-logged server (`tools/tmux-verbose.ps1`), client attached from a pane, real `pi` run:

```
hyperlink (id=31060-1) file:///C:/Repos/GitHub_Me/HumbelPi/docs      <- pi's OSC 8 link parsed
...
tty_draw_line: cell 10 empty 1, bg 36976698; state: current SAME, next EMPTY
CON: \033[38;2;167;152;215m                                          <- link colour written
<process dies here, before any \033]8; byte reaches the client>
```

Dump: `c0000005 READ=0 at module+0x9a068`, `rcx=0x3c33f590` (low half of a live heap pointer,
`rbx=0x1da3c3635a8`). Same offset, same WER bucket `e0e9646d…` as all five of your real crashes.
Logs kept in `%LOCALAPPDATA%\pi-crash-capture\vlog-pi-default\` (and the synthetic payload run in
`vlog-synthetic\`, the suppressed-link control run in `vlog-pi-hyperlinks-off\`).

Threshold is tiny: **one** stored hyperlink that has to be drawn is enough (the synthetic run died
after 47, the real `pi` run after 1). Minutes pass before a crash only because it takes pi that long
to print its first file link into a pane that a hyperlink-capable client is drawing.

## Why `pi-remote` and not plain `pi`

| client | how it attaches | terminal features |
|---|---|---|
| your SSH client (`main`) | SSH socket | `256,bpaste,focus,margins,rectfill,RGB,title` — **no `hyperlinks`** |
| a `pi-remote` nested client, or any client started inside a pane | ConPTY pane | `…clipboard,hyperlinks,cstyle,mouse,…` — **`hyperlinks`** |

No `hyperlinks` in the client's set ⇒ tmux never emits `Hls` to it ⇒ the broken code is never reached.
pi emits the link into the pane either way; tmux just never forwards it to your SSH client.

## Option table

| # | Fix | Layer | Verified today | Cost |
|---|---|---|---|---|
| 1 | `set -ga terminal-overrides ',*:Hls@'` (trailing `@` = remove capability) | tmux config | **yes, twice** — synthetic payload A/B, and a real `pi` run with the prompt that crashed the unpatched server: survived the first draw, a re-attach and a resize redraw | OSC 8 links become plain text in tmux |
| 2 | `PI_HYPERLINKS=0` (env) or `terminal.hyperlinks: false` (pi setting) | pi | **yes** — same nested-client setup, same prompt: default stored 1 link and died; with `PI_HYPERLINKS=0` stored **0** links and survived | no clickable file links from pi (paths still printed) |
| 3 | Options 1 + 2 together | both | by composition | same costs |
| 4 | Don't nest clients (`new-window` / `switch-client` instead of `new-session -A -s pi`) | your wrapper | partially — the SSH client provably lacks `hyperlinks`; a console/pane client provably has it | keeps links, but only safe as long as every attached client is hyperlink-free |
| 5 | Patch `tty-term.c` (`(intptr_t)` instead of `(long)`), rebuild | tmux source | patch site proven by disassembly; **cannot build here** (no `cl`/`cmake`/`vcpkg`/gcc on this machine) | none for the user, needs the maintainer |
| 6 | Use a tmux build where `long` is 64-bit (MSYS2/Cygwin tmux, WSL tmux, or upstream tmux + ncurses `tiparm_s`) | toolchain | not installed here; upstream master confirmed to use `tiparm_s`/`tiparm` with a `(long)` fallback only when ncurses is absent | loses this fork's ConPTY/job-object work (SSH-survival) |
| 7 | Also remove `',*:Ms@'` and `',*:Cs@'` | tmux config | not needed for this crash (`Hls` is the only `%s` capability), harmless insurance | kills image passthrough / sixel palette |

## Things that do NOT work (all tested)

| Tried | Result |
|---|---|
| Changing `TERM` for the client (`dumb`, `xterm`, `xterm-256color`) | **crashed in all three** — this build ignores `TERM`: `tty_term_read_list()` always loads the hardcoded Windows table |
| `set -g default-terminal "screen-256color"` | no effect on client capabilities (same reason) |
| `set -ga terminal-features ',*:!hyperlinks'` | `invalid option` — this build has no feature-removal syntax |
| `terminal-overrides ',*:Hls@,*:Ms@,*:Cs@'` in one line | `invalid option` — must be one capability per `set -ga` line |
| `terminal-overrides ',*:Hls='` (empty instead of `@`) | `empty value` — rejected |
| `pipe-pane` (to capture raw pane bytes) | **kills the server immediately**, even with no client attached — separate bug in this build, avoid it |
| Upgrading tmux | `v3.6a-win32.7` **is** the newest release of the fork; upstream tmux fixes are irrelevant because the truncation is Windows-LLP64-specific |

## Recommended shape for your setup

Least surprising first, cheapest to undo:

```tmux
# ~/.tmux.conf  - closes the crash for every program, not just pi
set -ga terminal-overrides ',*:Hls@'
```

```powershell
# profile - or scoped to just the risky nested sessions
function pi-remote {
    $env:PI_HYPERLINKS = '0'          # keep OSC 8 out of the nested session
    tmux new-session -A -s pi ("pi " + ($args -join ' '))
}
```

or in `~/.pi/agent/settings.json` if you want it global for pi:

```json
{ "terminal": { "hyperlinks": false } }
```

Notes:
- A capability set is fixed **per client at attach time**: after changing tmux config, detach and
  re-attach (or `tmux kill-server`) — existing clients keep the old set.
- `#{client_termfeatures}` still prints `hyperlinks` after `Hls@` (the feature *label* stays); what
  matters is that the capability is gone, so `tty_term_string()` returns `""` and nothing is expanded.
  Proof it works: with the override, the hyperlink storm run survived; without it, it died.
- `tools/tmux-hyperlink-fix.ps1` applies/reverts option 1 (with a timestamped backup of
  `~/.tmux.conf`, `-Show` to inspect, `-Revert` to restore). Nothing was applied to your config.
