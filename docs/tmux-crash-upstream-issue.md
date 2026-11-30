# Issue draft — ready to post

Target: https://github.com/arndawg/tmux-windows/issues/new
Tested: v3.6a-win32.7 (winget `arndawg.tmux-windows`, build stamp `0x69a39f70`, latest release)

---

## Title

Server access violation (`c0000005` at `tmux.exe+0x9a068`) when a pane contains OSC 8 hyperlinks

## Body

**Summary**

The server crashes with an access violation whenever tmux has to *write* a hyperlink to a client —
i.e. whenever the client's terminfo set has the `Hls` capability and a pane has hyperlink cells.
Reproducible in seconds with a synthetic payload; no ConPTY, no SSH, no nested client required.

On Windows (LLP64) `long` is 32 bits. `tty_term_string_s()` / `tty_term_string_ss()` cast the
`const char *` terminfo parameters to `long` before passing them to the fork's own `tparm()`
(`win32/win32-compat.c` — there is no ncurses on Windows). `tparm()` stores the varargs as
`intptr_t`, and the `%s` operator casts the stored value back to a pointer and walks it, with the
upper 32 bits of the address gone.

Fault site (function `0x99ecf..0x9a31b`, fault at `+0x199`), identical in all six captured dumps:

```
9a058:  4a 8b 4c c4 68      mov   rcx, [rsp+rax*8+0x68]    ; stack[] slot = saved %p parameter
9a05f:  48 85 c9            test  rcx, rcx
9a062:  0f 84 7e 02 00 00   je    ...
9a068:  0f b6 01            movzx eax, byte ptr [rcx]      ; c0000005 here, every time
9a090:  42 88 04 37         mov   byte ptr [r14+rdi], al   ; copy into buf (TPARM_BUF_SIZE 4096)
```

Pointer-truncation proof from the minidumps — `rcx` is the low half of a live heap pointer that is
still present in the captured memory:

| server pid | `rcx` dereferenced | full pointer found in the dump | `rbx` |
|---|---|---|---|
| 14496 | `0x000000009eb18e30` | `0x2549eb18e30` | `0x2549eb3d018` |
| 39512 | `0x00000000e0610290` | `0x1ace0610290` | `0x1acdff1c278` |
| 46640 | `0x00000000d4a84da0` | `0x29bd4a84da0` | `0x29bd4ae34c8` |
| 34116 | `0x00000000529df320` | `0x2b7529df320` | `0x2b7529db678` |
| 28856 | `0x0000000093699f10` | `0x1e293699f10` | `0x1e2936b8cc8` |

WER bucket for all of them: `e0e9646d37655da58ba806256eb6890e`
(`AppCrash_tmux.exe_b92060b451d8811045133c6f9a4892bea5115e10_1bf52657_*`).

The terminfo entry in question, from a `-v` log of a crashing server:

```
adding term xterm-256color
xterm-256color  47: Hls: (string) \\033]8;%p1%s;%p2%s\\033\\\\
```

**Reachable from:** `tty.c:2566` `tty_putcode_ss(tty, TTYC_HLS, id, uri)` (hyperlinks),
`tty.c:2136` `tty_putcode_ss(tty, TTYC_MS, flags, encoded)` (images),
`tty.c:813` `tty_putcode_s(tty, TTYC_CS, s)` (sixel colour) — all three go through the same
`(long)` narrowing.

**Why it can only be hyperlinks on this build**

`win32/win32-terminfo.c:169` is the only capability in the hardcoded Windows table that contains
`%s`:

```c
{ "Hls",   "\033]8;%p1%s;%p2%s\033\\", 0, 0, 1 },
```

and `tty_term_read_list()` (`tty-term.c:710`) ignores the terminal name on Windows — it always loads
that table. Confirmed by measurement: clients attaching with `TERM=dumb`, `TERM=xterm` and
`TERM=xterm-256color` all reported the same capability set (including `hyperlinks`) and all crashed.

**Minimal reproduction** (isolated socket, default config otherwise):

1. `tmux -S repro2 new-session -d -s repro`
2. Attach a client from a real terminal (so the client's terminfo is parsed): it reports
   `term=xterm-256color features=[...,hyperlinks,...]`
3. In a window of that session run a program that prints OSC 8 hyperlinks, e.g.
   `node link2.mjs` (5000 links, BEL-terminated; payload attached below).
4. Server dies within seconds. Same offset, same WER bucket.

Crash threshold is small: the verbose-logged run below died after 47 stored hyperlinks, the real-pi
run below after **one**. Adding a `detach-client` + `resize-window` after the output reproduces it
reliably within seconds.

**Real application (pi, an agent TUI)** — verbose-logged server, client attached from a pane, session
started as `tmux new-session -A -s pi pi`, then one prompt that makes pi reference a file:

```
hyperlink (id=31060-1) file:///C:/Repos/GitHub_Me/HumbelPi/docs
tty_draw_line: cell 10 empty 1, bg 36976698; state: current SAME, next EMPTY
CON: \033[38;2;167;152;215m
<process dies; no \033]8; byte is ever written to the client>
```

Same offset and bucket. The same run with the application's hyperlink output disabled stores zero
hyperlinks and survives.

A/B on the same machine minutes apart:

| run | `set -g terminal-overrides ',*:Hls@'` before the client attaches | result |
|---|---|---|
| control | no | crashed in round 1 |
| mitigated | yes | survived output + detach + resize, twice |

**Patch**

```diff
--- a/tty-term.c
+++ b/tty-term.c
@@ tty_term_string_s
-	s = tparm((char *)x, (long)a, 0, 0, 0, 0, 0, 0, 0, 0);
+	s = tparm((char *)x, (intptr_t)a, 0, 0, 0, 0, 0, 0, 0, 0);
@@ tty_term_string_ss
-	s = tparm((char *)x, (long)a, (long)b, 0, 0, 0, 0, 0, 0, 0, 0);
+	s = tparm((char *)x, (intptr_t)a, (intptr_t)b, 0, 0, 0, 0, 0, 0, 0, 0);
```

**Related weaknesses in the same helper** (would also fix)

- `tparm()` reads nine varargs unconditionally — `for (i = 0; i < 9; i++) params[i] = va_arg(ap,
  intptr_t);` — even when the capability takes one or two. Reading past the supplied arguments is
  undefined and leaves garbage parameters which `%s` will dereference.
- `static char buf[TPARM_BUF_SIZE]` is a shared static buffer (not reentrant, silently truncates at
  4096).
- The `%s` operator does no validation of the stored value.
- A typed expansion path would be safer: upstream tmux uses `tiparm_s(mask, pmask, ...)` /
  `tiparm()` and only falls back to `tparm((char *)x, (long)a, ...)` when ncurses is absent — which is
  precisely the situation on Windows, where the `(long)` fallback becomes the only code path.
- Separate bug: `pipe-pane` terminates the server immediately (`server exited unexpectedly`, no
  minidump), even when no client is attached.
- Separately: running with `-v` produced a *different* crash — `c0000409`
  (STATUS_STACK_BUFFER_OVER
RUN) at `module+0xb00a5` in the log-formatting path (`log.c`, format `"%lld.%06d %s%s"`) while
  logging `screen_write_mode_clear: CURSOR_BLINKING`. Bucket `fde044cf6eb9ec6d4e5cdc0bfe225729`.

**Workaround users can apply today**

```tmux
set -ga terminal-overrides ',*:Hls@'     # also ',*:Ms@' and ',*:Cs@' for images / sixel
```
