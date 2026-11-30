# tmux.exe crash — findings report (2026-11-30)

Written while you were away. **Nothing in your `~/.tmux.conf`, your PowerShell profile, or pi's settings
was changed.** This file is the whole story in one read; the long-form detail is in the three companion
docs listed at the bottom.

---

## TL;DR

- **pi never crashed.** `tmux.exe` died (v3.6a-win32.7, `arndawg.tmux-windows`, winget package,
  unmodified), and every pane on that server died with it — that is the "clean abort" of the agent
  session and the dropped SSH connection you saw. `~/.pi/agent/crashes.json` is empty for all of them.
- Six server deaths captured today, all one identical signature: `c0000005` (access violation, reading
  one byte) at **`tmux.exe+0x9a068`**, WER bucket `e0e9646d37655da58ba806256eb6890e`.
- Root cause: **a pointer narrowed through a 32-bit `long`**. On Windows `long` is 32 bits (LLP64); tmux
  hands the two terminfo *string* parameters to its own `tparm()` through `(long)`, and `tparm()`'s `%s`
  operator casts them back to pointers and dereferences the truncated address.
- Trigger: **OSC 8 hyperlinks.** In this build `Hls` is the *only* capability in the hardcoded terminfo
  table that contains `%s`, so the fault can only be the hyperlink write path. pi prints file links;
  tmux tries to draw one; the server dies.
- Why only `pi-remote`: a **nested tmux client** (what `pi-remote` creates) advertises the `hyperlinks`
  feature; your SSH-attached client does not. No `hyperlinks` ⇒ tmux never emits `Hls` ⇒ no crash.
- **Two independent one-line fixes were verified today**, plus a list of fixes that demonstrably do not
  work. See "Pick a fix".
- There is nothing to upgrade to: `v3.6a-win32.7` is the fork's newest release, and a patched rebuild is
  impossible on this machine (no `cl`/`cmake`/`vcpkg`/gcc installed).

---

## 1. The fingerprint that identified it

In every dump, `rcx` (the pointer being dereferenced) is a live heap address missing its upper half —
and the *full* pointer is still sitting in the captured memory:

```
pid 14496: rcx = 0x000000009eb18e30   heap holds 0x2549eb18e30   (rbx = 0x2549eb3d018)
pid 39512: rcx = 0x00000000e0610290   heap holds 0x1ace0610290   (rbx = 0x1acdff1c278)
pid 46640: rcx = 0x00000000d4a84da0   heap holds 0x29bd4a84da0   (rbx = 0x29bd4ae34c8)
pid 34116: rcx = 0x00000000529df320   heap holds 0x2b7529df320   (rbx = 0x2b7529db678)
pid 28856: rcx = 0x0000000093699f10   heap holds 0x1e293699f10   (rbx = 0x1e2936b8cc8)
pid 46380: rcx = 0x000000003c33f590   heap holds 0x1da3c3...      (the real-pi repro, see §4)
```

So it is not a use-after-free or a heap corruption: it is a **32-bit truncation of a valid pointer**.

## 2. The code

Narrowing site — `tty-term.c` (fork). These are the only two tmux helpers that pass *strings* to
terminfo, and both cast them through `long`:

```c
/* tty_term_string_s   (line ~908)  */ s = tparm((char *)x, (long)a, 0, 0, 0, 0, 0, 0, 0, 0);
/* tty_term_string_ss  (line ~928)  */ s = tparm((char *)x, (long)a, (long)b, 0, 0, 0, 0, 0, 0, 0, 0);
```

Fault site — the fork's own `tparm()` in `win32/win32-compat.c` (no ncurses in this statically linked
build), the `%s` operator's copy loop:

```
9a058:  4a 8b 4c c4 68      mov   rcx, [rsp+rax*8+0x68]    ; saved %p parameter (already truncated)
9a05f:  48 85 c9            test  rcx, rcx
9a068:  0f b6 01            movzx eax, byte ptr [rcx]      ; c0000005 here, in every crash
9a090:  42 88 04 37         mov   byte ptr [r14+rdi], al   ; copy into tp
```

Capability strings, from the fork's hardcoded Windows terminfo table (`win32/win32-terminfo.c:169`) —
note that this is the **only** entry in the whole table containing `%s`:

```c
{ "Hls",   "\033]8;%p1%s;%p2%s\033\\", 0, 0, 1 },     /* OSC 8 hyperlink: id ; uri */
{ "Cs",    "\033[%p1%d q",             0, 0, 1 },     /* %d, harmless */
```

Two extra facts that make the diagnosis airtight:

- `tty_term_read_list()` (`tty-term.c:710`) **ignores the terminal name on Windows** and always loads
  that hardcoded table — measured: clients attaching with `TERM=dumb`, `TERM=xterm` and
  `TERM=xterm-256color` all got the identical capability set, and all crashed.
- The only tmux calls that reach `tparm()` with a string are `tty.c:2566` (`TTYC_HLS`, hyperlinks),
  `tty.c:2136` (`TTYC_MS`, images) and `tty.c:813` (`TTYC_CS`, sixel colour) — and `Ms`/`Cs` are not in
  this build's table. **Hyperlinks are the only possible trigger.**

---

## 3. Why it happens with `pi-remote` and not with plain `pi`

`pi-remote` is `tmux new-session -A -s pi ("pi " + $args)` — a **nested tmux client** started inside a
pane of the same server. Measured on the same machine:

| client | how it reaches tmux | terminal features reported |
|---|---|---|
| your SSH client (session `main`) | SSH socket | `256,bpaste,focus,margins,rectfill,RGB,title` — **no `hyperlinks`** |
| a nested client / any client started inside a pane | ConPTY pane | `256,bpaste,ccolour,clipboard,hyperlinks,cstyle,focus,margins,mouse,overline,rectfill,RGB,strikethrough,title,usstyle` |

No `hyperlinks` in the client's set ⇒ tmux never writes `Hls` to that client ⇒ the broken code is never
executed. pi emits the OSC 8 links into the pane either way; tmux simply never forwards them to your SSH
client. That is the whole difference between "pi in main never crashes" and "pi-remote crashes".

It also means your current safety in `main` is **incidental**, not designed: any client that reaches tmux
through a console/ConPTY path can advertise `hyperlinks`.

## 4. End-to-end proof with the real pi

Verbose-logged server (`tools/tmux-verbose.ps1`), client attached from a pane, `pi` started exactly like
`pi-remote`, one prompt: *"read docs/ssh-remote.md and list its section headings, mention the file path"*.

```
hyperlink (id=31060-1) file:///C:/Repos/GitHub_Me/HumbelPi/docs      <- pi's OSC 8 link parsed and stored
...
tty_draw_line: cell 10 empty 1, bg 36976698; state: current SAME, next EMPTY
CON: \033[38;2;167;152;215m                                          <- the link's colour written to the client
<the process dies here — no \033]8; byte ever reaches the client>
```

Dump `tmux.exe.46380.dmp`: `c0000005 READ=0 at module+0x9a068`, `rcx=0x3c33f590` — same offset and
bucket as the five real crashes. Control run with `PI_HYPERLINKS=0`: **0** hyperlinks stored, server
alive. Synthetic run (`tools/repro/link2.mjs`): died after 47 stored links.

**One pi-rendered file link is enough.** The 1.5–3.5 minute delay before a crash in real use is just how
long pi takes to print its first link into a pane that a hyperlink-capable client is drawing.

---

## 5. Fix options — tested on this machine today

Every "verified" row below is an A/B on a throwaway socket (`tmux -S <name> ...`), your `main` session
never touched.

| # | Fix | Verified? | Cost |
|---|---|---|---|
| 1 | `set -ga terminal-overrides ',*:Hls@'` in `~/.tmux.conf` (trailing `@` removes the capability) | **yes, twice** — synthetic payload A/B, then a real `pi` run using the exact prompt that killed the unpatched server: survived the first draw, a re-attach and a resize redraw | OSC 8 links become plain text inside tmux |
| 2 | `PI_HYPERLINKS=0` (env var) or `"terminal": { "hyperlinks": false }` in `~/.pi/agent/settings.json` | **yes** — identical nested-client setup and identical prompt: default stored 1 link and died; with the switch, **0** links stored and survived | no clickable links from pi (paths still printed as text) |
| 3 | Both 1 + 2 | by composition | same costs, belt and braces |
| 4 | Do not nest clients — `new-window` / `switch-client` instead of `new-session -A -s pi` | partially: the SSH client provably lacks `hyperlinks`, pane/console clients provably have it | keeps links, but only safe while *every* attached client is hyperlink-free — fragile |
| 5 | Patch `tty-term.c` (`(intptr_t)` instead of `(long)`, two lines) and rebuild | patch site proven by disassembly; **cannot build here** (no compiler/vcpkg on this machine) | needs the fork's maintainer |
| 6 | A tmux build where `long` is 64-bit (MSYS2/Cygwin tmux, WSL tmux) or upstream tmux linked with ncurses `tiparm_s` (upstream master uses `tiparm_s`/`tiparm`; the `(long)` form exists there only as the no-ncurses fallback — which is exactly the Windows case) | not installed here | loses this fork's ConPTY and job-object work (the SSH-survival behaviour you rely on) |
| 7 | Extra insurance: also remove `',*:Ms@'` and `',*:Cs@'` | not needed (`Hls` is the only `%s` capability), harmless | disables image passthrough / sixel palette |

## 6. Things that do NOT work (all tried today)

| Tried | Result |
|---|---|
| Change the client's `TERM` (`dumb`, `xterm`, `xterm-256color`) | **crashed in all three** — capabilities are hardcoded, `TERM` is ignored |
| `set -g default-terminal "screen-256color"` | no effect on client capabilities, same reason |
| `set -ga terminal-features ',*:!hyperlinks'` | `invalid option` — this build has no feature-removal syntax |
| `terminal-overrides ',*:Hls@,*:Ms@,*:Cs@'` on one line | `invalid option` — one capability per `set -ga` line |
| `terminal-overrides ',*:Hls='` (empty instead of `@`) | `empty value` — rejected |
| `pipe-pane` (to capture raw pane bytes) | **kills the server immediately**, even with no client attached — separate bug, see §8 |
| Upgrade tmux | `v3.6a-win32.7` **is** the latest release of the fork; upstream fixes are irrelevant because the truncation is Windows-LLP64 specific |

## 7. Pick a fix (my recommendation, not applied)

Least surprising first:

```tmux
# ~/.tmux.conf — closes the crash for every program, not just pi
set -ga terminal-overrides ',*:Hls@'
```

Ready to run (it backs up the config first, refuses to double-apply, `-Revert` restores):

```powershell
& C:\Repos\GitHub_Me\HumbelPi\tools\tmux-hyperlink-fix.ps1          # apply
& C:\Repos\GitHub_Me\HumbelPi\tools\tmux-hyperlink-fix.ps1 -Show    # inspect only
& C:\Repos\GitHub_Me\HumbelPi\tools\tmux-hyperlink-fix.ps1 -Revert  # undo
```

If you want to keep clickable links everywhere except where it is dangerous:

```powershell
function pi-remote {
    $env:PI_HYPERLINKS = '0'              # keep OSC 8 out of the nested session
    tmux new-session -A -s pi ("pi " + ($args -join ' '))
}
```

or globally for pi, in `~/.pi/agent/settings.json`:

```json
{ "terminal": { "hyperlinks": false } }
```

Two gotchas:

- A client's capability set is fixed **at attach time**: after changing tmux config, detach and re-attach
  (or `tmux kill-server`) — already-attached clients keep the old set.
- `tmux list-clients -F '#{client_termfeatures}'` still prints `hyperlinks` after `Hls@`. That label is
  cosmetic; what matters is that the capability is gone so `tty_term_string()` returns `""` and nothing is
  expanded. The A/B above is the proof it works.

---

## 8. Other bugs found on the way (same build)

- **`pipe-pane` terminates the server instantly**: `tmux -S x pipe-pane -t x:0 'cat >> file'` →
  `server exited unexpectedly`, no minidump written, even with no client attached. Consequence: raw pane
  byte capture is unusable here, so the `-v` server log is the only way to see what tmux parsed.
- **Running the server with `-v` can crash it** with a *different* fault: `c0000409`
  (STATUS_STACK_BUFFER_OVERRUN) at `module+0xb00a5`, inside the log-formatting path (`log.c`, format
  `"%lld.%06d %s%s"`) while logging `screen_write_mode_clear: CURSOR_BLINKING`; WER bucket
  `fde044cf6eb9ec6d4e5cdc0bfe225729`. Verbose runs on this build are therefore unreliable — but they did
  yield the hyperlink trace in §4 before dying.
- **`-v` is dropped when tmux spawns its own server** (`proc.c` re-execs as `tmux.exe -D` only), so
  `tmux -v <command>` logs the *client* and leaves the crashing process silent. That is why
  `tools/tmux-verbose.ps1` exists (it launches the daemon itself with `-v -D` on a private socket).
- Secondary weaknesses in the same helper, worth reporting with the patch: `tparm()` reads nine varargs
  unconditionally (`for (i = 0; i < 9; i++) params[i] = va_arg(ap, intptr_t);`) even for one- or
  two-parameter capabilities; `static char buf[4096]` is a shared, non-reentrant buffer; `%s` performs no
  validation of the stored value.

## 9. What is proven, what is still inference

Proven by reproduction:
- the truncation, the fault instruction, and that hyperlinks are the only reachable trigger on this build;
- that a real `pi` session in the `pi-remote` topology produces the hyperlink and dies at that offset;
- that both mitigations (§5 rows 1 and 2) prevent it;
- that `TERM`/`default-terminal` changes cannot help.

Still inference (honest caveat):
- I have no verbose log for the five *real* crashes (they happened on the silent server), so their link to
  hyperlinks rests on the identical offset, identical WER bucket, identical truncated-pointer pattern, and
  the fact that nothing else in this build can reach the fault.
- The reason your SSH-attached client ends up without the `hyperlinks` feature was measured but not traced
  to a specific line of the fork (the client binary sends its feature set to the server in
  `MSG_IDENTIFY_FEATURES`, and console/ConPTY clients get the larger set).

## 10. Evidence and files

Repo (`C:\Repos\GitHub_Me\HumbelPi`):

- `docs/tmux-crash-findings-2026-11-30.md` — this file
- `docs/tmux-crash.md` — full analysis: dumps, registers, disassembly, repro, A/B, patch
- `docs/tmux-crash-fix-options.md` — the tested fix matrix in table form
- `docs/tmux-crash-upstream-issue.md` — ready-to-post issue for `arndawg/tmux-windows`, with the patch
- `tools/tmux-hyperlink-fix.ps1` — apply/revert mitigation 1 (timestamped backup, `-Show`, `-Revert`)
- `tools/tmux-verbose.ps1`, `tools/tmux-crash-watch.ps1` — verbose server + evidence watcher (pre-existing)
- `tools/repro/` — `link2.mjs` payload, `md2.py`/`trunc.py` minidump parsers, README

Machine (`%LOCALAPPDATA%`):

- minidumps `CrashDumps\tmux.exe.{28856,34116,39512,46640,14496,31728,44628,10156,12896,47816,40000,31960,34640,46380}.dmp`
  (`34640` = synthetic under `-v`, `46380` = **real pi** under `-v`, both `+0x9a068`)
- WER reports `C:\ProgramData\Microsoft\Windows\WER\ReportArchive\AppCrash_tmux.exe_*`
- frozen evidence `pi-crash-capture\evidence\2026-11-30_{134442,144640,145105}`
- verbose logs `pi-crash-capture\vlog-synthetic\` (2.6 MB), `vlog-pi-default\` (12 MB, the §4 trace),
  `vlog-pi-hyperlinks-off\` (33 MB, the surviving control run)
- analysis scratch scripts `Temp\pidiag\{md2,trunc,deep,ptr}.py` + the variant harness

## 11. Decisions made while unattended

1. **No mitigation applied.** Both fixes change terminal behaviour (links become plain text), so I left
   them as a documented one-liner plus the `tools/tmux-hyperlink-fix.ps1` script. Assumption: you would
   rather choose that yourself.
2. **Assumption recorded:** I treat any console/ConPTY-attached client as potentially hyperlink-capable
   (measured), so I do **not** recommend the topology change (§5 row 4) as the primary fix. Your `main`
   session is currently safe only incidentally.
3. **No software installed** (no MSYS2/Cygwin tmux, no compiler toolchain, no tmux replacement) — installing
   toolchains is your decision, not mine. §5 rows 5–6 stay "for the maintainer / for you to decide".
4. **Two real pi (LLM) runs** were spent on validation, on isolated sockets with short prompts, because a
   synthetic payload alone could not prove that pi itself emits the links.
5. **Test hygiene:** every experiment used its own socket (`-S vlog vlog2 vlog3 fx e2e pc watch m* v* t*
   mit repro2 diag*`) and all of them were killed afterwards; a stray `C:\c` folder created by a bad path
   argument was deleted; your `main` session (server pid 15192) was never touched and is intact.

## 12. Current state

- Your tmux server: pid 15192, session `main`, attached — untouched and alive.
- No test servers or verbose servers left running.
- `~/.tmux.conf`, `Microsoft.PowerShell_profile.ps1`, `~/.pi/agent/settings.json`: unchanged.
- Next action is yours: pick §5 row 1, row 2, or both; and optionally post `docs/tmux-crash-upstream-issue.md`.
