# tmux.exe crashes when a session is started with `pi-remote`

**Status:** root cause identified, minimal repro built, mitigation verified.
**Binary:** `tmux.exe` v3.6a-win32.7 (`arndawg.tmux-windows`, build stamp `0x69a39f70` = 2026-03-01 02:07 UTC, winget package, unmodified). Latest release of the fork — the bug is **not fixed upstream**.

---

## 1. Symptom

The **tmux server** dies (not pi). Every pane in every session on that server is killed
instantly, which is why the pi sessions abort "cleanly" and SSH connections drop.

`~/.pi/agent/crashes.json` was empty for these incidents — pi never crashed on its own.

Six server deaths captured on 2026-11-30 (12:01, 12:05, 12:07, 12:10, 14:44 in real use,
plus 15:05 in the isolated repro), all with the same signature:

| field | value |
|---|---|
| exception | `c0000005` ACCESS_VIOLATION, read of a byte |
| module | `tmux.exe` (statically linked libevent) |
| offset | **`0x9a068`** in every single crash |
| WER bucket | `e0e9646d37655da58ba806256eb6890e` |
| registers | `rcx` = wild pointer, `rdi=4 rsi=0 rdx=1 r8=1 r9=0xe0/0x100`, `r10` = image base |

### The decisive fingerprint

In all five real dumps, `rcx` (the pointer being dereferenced) is a **64-bit heap address
truncated to 32 bits**, and the *full* pointer is still sitting in the captured heap/stack:

```
pid 14496: rcx = 0x000000009eb18e30    heap contains 0x2549eb18e30   (rbx = 0x2549eb3d018)
pid 39512: rcx = 0x00000000e0610290    heap contains 0x1ace0610290   (rbx = 0x1acdff1c278)
pid 46640: rcx = 0x00000000d4a84da0    heap contains 0x29bd4a84da0   (rbx = 0x29bd4ae34c8)
pid 34116: rcx = 0x00000000529df320    heap contains 0x2b7529df320   (rbx = 0x2b7529db678)
pid 28856: rcx = 0x0000000093699f10    heap contains 0x1e293699f10   (rbx = 0x1e2936b8cc8)
```

So this is not a use-after-free — it is a **pointer narrowed through a 32-bit type** and then
dereferenced.

---

## 2. Root cause

`tty-term.c` (fork) passes terminfo *string* parameters to `tparm()` through a **`long` cast** —
and on Windows x64 `long` is **32 bits** (LLP64), so both `char *` arguments lose their high half:

```c
/* tty-term.c:896  tty_term_string_s (one string parameter) */
    s = tparm((char *)x, (long)a, 0, 0, 0, 0, 0, 0, 0, 0);

/* tty-term.c:928  tty_term_string_ss (two string parameters) */
    s = tparm((char *)x, (long)a, (long)b, 0, 0, 0, 0, 0, 0, 0, 0);
```

`win32/win32-compat.c` contains the fork's own `tparm()` (there is no ncurses on Windows). It
collects the varargs as `intptr_t` and the `%s` operator turns the stored value back into a
pointer and walks it:

```c
case 's':
        const char *sv = (const char *)(uintptr_t)stack[--sp];   /* truncated pointer  */
        if (sv != NULL) {
                while (*sv != '\0' && pos < sizeof buf - 1)
                        buf[pos++] = *sv++;                      /* <-- the faulting loop */
        }
```

Disassembly at the fault site matches that loop exactly (`module+0x99ecf..0x9a31b`):

```
9a058:  4a 8b 4c c4 68    mov  rcx, [rsp+rax*8+0x68]   ; stack[] slot (a saved parameter)
9a05d:  ff ce             dec  rsi
9a05f:  48 85 c9          test rcx, rcx
9a062:  0f 84 7e 02 00 00 je   ...
9a068:  0f b6 01          movzx eax, byte ptr [rcx]    <-- c0000005 here, in all 6 crashes
9a06b:  84 c0             test al, al
9a090:  42 88 04 37       mov  byte ptr [r14+rdi], al  ; copy into buf (4096 = sizeof buf check)
```

### Which capability is involved

Only three tmux calls ever hand a *string* to terminfo (`tty.c`):

| call site | capability | meaning |
|---|---|---|
| `tty.c:2566` `tty_putcode_ss(tty, TTYC_HLS, id, uri)` | `Hls` | **OSC 8 hyperlinks** |
| `tty.c:2136` `tty_putcode_ss(tty, TTYC_MS, flags, encoded)` | `Ms` | images |
| `tty.c:813`  `tty_putcode_s(tty, TTYC_CS, s)`            | `Cs`  | sixel colour |

The captured verbose log of the crashing server shows the client's terminfo set really does
carry the hyperlink entry:

```
adding term xterm-256color
xterm-256color  47: Hls: (string) \\033]8;%p1%s;%p2%s\\033\\\\
```

`%p1%s` / `%p2%s` = the two truncated pointers ⇒ hyperlinks are the trigger.

Two facts that narrow it to a single possibility:

- On Windows this build **ignores the terminal name**: `tty_term_read_list()` (`tty-term.c:710`)
  always loads the hardcoded table from `win32/win32-terminfo.c`. Measured: clients attaching with
  `TERM=dumb`, `TERM=xterm` and `TERM=xterm-256color` all got the same capability set and all crashed.
- In that hardcoded table, **`Hls` is the only capability that contains `%s`** (`win32/win32-terminfo.c:169`):
  `{ "Hls", "\033]8;%p1%s;%p2%s\033\\", 0, 0, 1 }`. `Ms`/`Cs` are not in it. So on this build the fault
  at `+0x9a068` can only be reached by drawing a hyperlink — there is no other string-parameter
  expansion to blame.

---

## 2b. End-to-end proof with the real `pi`

Verbose-logged server (`tools/tmux-verbose.ps1`), client attached from a pane, `pi` run exactly like
`pi-remote`, prompt *"read docs/ssh-remote.md and list its section headings, mention the file path"*:

```
hyperlink (id=31060-1) file:///C:/Repos/GitHub_Me/HumbelPi/docs      <- pi's OSC 8 link stored
...
tty_draw_line: cell 10 empty 1, bg 36976698; state: current SAME, next EMPTY
CON: \033[38;2;167;152;215m                                          <- link colour written to client
<process dies here - no \033]8; byte ever reaches the client>
```

Dump of that server (`tmux.exe.46380.dmp`): `c0000005 READ=0 at module+0x9a068`,
`rcx=0x3c33f590` (low half of a live heap pointer; `rbx=0x1da3c3635a8`) — same offset, same WER
bucket as the real crashes. Control run with `PI_HYPERLINKS=0`: **0** hyperlinks stored, server
alive. So one pi-rendered file link is enough; the delay before a crash is just how long pi takes
to print its first one.

---

## 3. Why only `pi-remote` crashes

`pi-remote` = a **nested tmux client** (`tmux new-session -A -s pi …` typed inside a pane).
That second client reaches tmux through a ConPTY pane and gets the *full* feature set; a client
reached over an SSH socket does not (measured, not inferred — the difference survives any `TERM`
setting, because capabilities are hardcoded on Windows):

```
nested client (pi-remote):  term=xterm-256color features=[256,bpaste,ccolour,clipboard,hyperlinks,cstyle,focus,margins,mouse,overline,rectfill,RGB,strikethrough,title,usstyle]
SSH client (plain main):    term=xterm-256color features=[256,bpaste,focus,margins,rectfill,RGB,title]
```

The SSH client has **no `hyperlinks` feature**, so tmux never emits `Hls` for it and the broken
`tparm()` path is never reached. The nested client has it, pi's TUI emits OSC 8 hyperlinks,
and every hyperlink redraw calls the truncated path. Attach/detach and window resizes force
full redraws of cells that already hold hyperlinks — which is why the crash came 1.5–3.5 min
into a session rather than immediately.

---

## 4. Minimal repro (verified, no pi involved)

```
socket repro2, session repro          # parent session, client attached from a real terminal
tmux -S repro2 new-session -A -s pi   # nested client  == what pi-remote does
node link2.mjs                        # 5000 OSC-8 hyperlinks with BEL termination
detach + resize                       # force redraws
```

Result: server dies at `tmux.exe+0x9a068`, WER bucket `e0e9646d37655da58ba806256eb6890e` —
identical to the five real crashes. `tools/repro/link2.mjs` is the payload.

### A/B control (same machine, minutes apart)

| run | client features | `terminal-overrides ',*:Hls@'` set before attach | outcome |
|---|---|---|---|
| A (control) | includes `hyperlinks` | no | **crashed in round 1** |
| B (mitigated) | includes `hyperlinks` | yes | survived round 1 + 2 (output and detach) |

---

## 5. Mitigation for this machine (pick one)

Full tested matrix — including what does **not** work — is in `docs/tmux-crash-fix-options.md`.

> **Nothing has been applied to `~/.tmux.conf` or to `pi-remote`.** The fix is prepared as
> `tools/tmux-hyperlink-fix.ps1` (backs up the config, refuses to double-apply, `-Revert` restores).
> Reason: it changes terminal behaviour (links become plain text), which is the user's call.

1. **Remove the capability** — one line in `~/.tmux.conf`, verified above:
   ```tmux
   set -ga terminal-overrides ',*:Hls@'      # the trailing @ removes the capability
   # optionally also:  ',*:Ms@' and ',*:Cs@'  (images / sixel, same broken path)
   ```
   Cost: OSC 8 links arrive as plain text (no clickable file links inside tmux).
2. **Don't nest clients** — replace `pi-remote`'s `new-session -A -s pi` with a window in the
   current session (`new-window` + `select-window`, or `new-session -d` + `switch-client`).
   The outer SSH client has no `hyperlinks` feature, so the buggy path is never taken.
3. Both at once, if you want belt and braces.

## 6. Fix for upstream (`arndawg/tmux-windows`)

`tty-term.c` must not narrow pointers through `long` on LLP64:

```diff
 tty_term_string_s(...)
-	s = tparm((char *)x, (long)a, 0, 0, 0, 0, 0, 0, 0, 0);
+	s = tparm((char *)x, (intptr_t)a, 0, 0, 0, 0, 0, 0, 0, 0);

 tty_term_string_ss(...)
-	s = tparm((char *)x, (long)a, (long)b, 0, 0, 0, 0, 0, 0, 0, 0);
+	s = tparm((char *)x, (intptr_t)a, (intptr_t)b, 0, 0, 0, 0, 0, 0, 0, 0);
```

Secondary problems in the same function worth reporting:

- `tparm()` reads **nine** varargs unconditionally (`for (i = 0; i < 9; i++) params[i] = va_arg(ap, intptr_t);`)
  even when the capability takes one or two — reading past the supplied arguments is undefined
  and leaves garbage parameters that `%s` will happily dereference.
- `static char buf[TPARM_BUF_SIZE]` is a shared static buffer (not reentrant; also truncates
  long capability output at 4096).
- `%s` performs no validation of the stored value.

## 7. Separate bugs found on the way

`pipe-pane` **kills the server immediately** on this build, even with no client attached
(`tmux -S x pipe-pane -t x:0 'cat >> file'` → `server exited unexpectedly`, no minidump written).
That is why byte-level pane capture is not usable here and the verbose server log is the only way to
see what tmux parsed.

Running the server with `-v` produced a **different** crash: `c0000409`
(STATUS_STACK_BUFFER_OVERRUN) at `module+0xb00a5`, inside the log-formatting path
(`log.c`, format `"%lld.%06d %s%s"`) while logging `screen_write_mode_clear: CURSOR_BLINKING`.
That one is a verbose-only fault, unrelated to the hyperlinks bug — but it means `-v` runs on
this build are unreliable.

## 8. Evidence kept

- Minidumps: `%LOCALAPPDATA%\CrashDumps\tmux.exe.{28856,34116,39512,46640,14496,31728,44628,10156,12896,47816,40000,31960,34640,46380}.dmp`
  (`34640` = synthetic payload under `-v`, `46380` = **real pi** under `-v`, both `+0x9a068`)
- Verbose server logs of those runs: `%LOCALAPPDATA%\pi-crash-capture\vlog-synthetic\`,
  `vlog-pi-default\` (the hyperlink trace), `vlog-pi-hyperlinks-off\` (the surviving control run)
- WER reports: `C:\ProgramData\Microsoft\Windows\WER\ReportArchive\AppCrash_tmux.exe_*`
  (bucket `e0e9646d…` for the hyperlinks crash, `fde044cf…` for the `-v` crash)
- Frozen evidence folders: `%LOCALAPPDATA%\pi-crash-capture\evidence\2026-11-30_{134442,144640,145105}`
- Verbose server log (10.5 MB, contains the terminfo capability dumps):
  `%LOCALAPPDATA%\pi-crash-capture\repro-crash-full.log`
- Analysis scripts: `%LOCALAPPDATA%\Temp\pidiag\{md2,trunc,deep,ptr}.py`
- Repro kit: `tools/repro/` in this repo
