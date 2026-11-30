# Webcam — `/cam`, the `cam` tool, and the host service

One Logitech C920 on a shelf, one go2rtc service on the Windows host, three ways to look through it:
the `cam` **tool** (the agent decides to look), `camshot` in **bash** (the agent decides to look, from any
folder, no pi), and `/cam` (a slash command **he** types). The service lives on the host and runs outside any
repo; every project shares it.

The long version, with the fault history in full, was `I:\AI\PiChat\.pi\README-cam.md` (now a pointer here).

## Where everything lives

Everything belongs to the machine, in a state home **outside any repository** — that is the whole point of the
move: a project's `git status` must not show camera noise.

| | location |
|---|---|
| state home | `CAM_STATE_DIR` or `~/.pi/agent/cam` |
| binary | `<state home>/go2rtc.exe` |
| service config (YAML) | `<state home>/go2rtc.yaml` |
| service logs | `<state home>/cam-host.log`, `<state home>/cam-host.log.err` |
| snapshots | `<state home>/cam/frames/` (unless a project sets `dir`) |
| machine config | `~/.pi/agent/cam.json` |
| project config | `<project>/.pi/cam.json` |
| machine credentials | `<state home>/cam.env` |

`~` is `$HOME`, else `%USERPROFILE%` (`%HOMEDRIVE%%HOMEPATH%`), else the pi config dir. A machine with more
than one rig (second camera, different device name) points `CAM_STATE_DIR` at a different home.

## Config precedence

Later wins. Three homes plus the environment:

1. **built-in defaults** — hosts `host.docker.internal` → `127.0.0.1` → `192.168.178.96` (loopback second, so
   the first probe from inside a container already works), `stream=cam`,
   `w=0 h=0 rotate=0 cache=""`, `watch=false`, `watch_min=3`, `warm=false`, `warm_idle=120`, `dir=""`.
2. **`~/.pi/agent/cam.json`** — the whole machine's camera: hosts, device/stream name, rotation, `watch_min`,
   `warm`.
3. **`<project>/.pi/cam.json`** — what this project decides: `dir` for its own frames, a different stream.
4. **`CAM_*` env** — every config key, upper-cased: `CAM_STREAM`, `CAM_DIR`, `CAM_W`,
   `CAM_H`, `CAM_ROTATE`, `CAM_CACHE`, `CAM_WATCH_MIN`, `CAM_WATCH=1`, `CAM_WARM=1`, `CAM_WARM_IDLE=60`, plus
   the credentials (`CAM_USER`,
   `CAM_PASS`) and `CAM_STATE_DIR` for the whole state home. `CAM_URL` is special: it replaces the host list
   entirely — a forced route must not silently fall back to a host you did not ask about.

The **credential order is a different order on purpose**: `CAM_USER`/`CAM_PASS` → `<project>/.pi/cam.json` →
`~/.pi/agent/cam.json` → `~/.pi/agent/cam.env` → `<state home>/go2rtc.yaml`. A project that needs its own credentials can put them in
its own gitignored file; a machine that keeps its secret in one place does not have to repeat it in every
project.

**Never copy credentials into a project `cam.json` from a source you derived them from.** `set user=`/`set pass=`
is an explicit instruction and persists; a password discovered in `cam.env` or the service YAML is not, and
persisting it would create a copy that wins the precedence order — after a password rotation the consumer then
fails with a 401 for a reason nobody can see. `set user=` also refuses to write a bare password with no user
(`refused to persist user='' with pass= — that would send 'Basic OnA=' and the service answers 401`), because
that broken config looks valid.

## On demand: three ways to look

| | what it is | cooldown |
|---|---|---|
| `cam` tool | returns the frame **as an image block** — the agent sees it in the same turn | `watch_min`, default 3 s |
| `screen` tool | one screenshot per Windows monitor (auto-detected), all returned as image blocks | same clock as `cam` — one look budget |
| `camshot` (bin) | writes the file, prints the path; you then `read` it (`--src=screen` for the desktop) | `watch_min`, default 3 s |
| `/cam grab [stream]` | **he** asked, so it is never throttled (`/cam grab screen`) | none |
| `/cam watch on` | one frame per exchange **he** started, fired at `agent_settled` | `watch_min` |

`cam` tool parameters — `src` (the stream name), `w`, `h`, `rotate`, `cache` (`10s`, `1m` — how stale a frame
may be), `force` (override the cooldown). `details`: `{ok, skipped, path, bytes, host}`, the same shape whether
or not it grabbed. `details.path` is the on-disk copy; pi writes the base64 to a temp file too and names it in
the message body. `details.dims` (with `bytes`) is what **arrived**, read off the JPEG's own SOF marker; `w=`/`h=`
are what was asked for, which is a different fact (see "Frame size" below).

A skip is not a failure: `SKIPPED: a frame was taken Ns ago (... is still on disk). Not an error.` and the
cooldown is inside `takeFrame`, not left to judgement, in all paths. `/cam help` prints the cooldown. Every
grab writes a `latest.jpg` twin for the **default** stream and `latest-<stream>.jpg` for any other, so a
screenshot cannot overwrite the camera's latest frame (or the other way round).

## Keeping the producer warm (`/cam warm`)

A look costs ~1.3 s and it is not the HTTP that costs it: go2rtc starts the ffmpeg dshow producer when the first
consumer arrives and **exits it again ~20-25 s after the last one leaves** — device open, negotiated mode, first
frame. Measured on this host, 2026-11-30, one service, one stream:

| state | grab time |
|---|---|
| producer just idle-exited | **1.10 / 1.33 / 1.52 s** |
| a consumer already open (a browser tab on `/stream.html`, or this feature's holder) | **0.046 / 0.073 / 0.078 s** |
| producer idle-exited, requested with `cache=10s` | 1.07 s |
| producer idle-exited, a consumer opened 3 s earlier | 0.05 s |
| producer open, `api/config` read instead of a frame | 0.028 s |

Two facts decide the design:

1. **`cache=` does not rescue a dead producer.** The cache lives IN the producer; once it has exited there is
   nothing cached, so a stale-permitting request still pays the cold start.
2. **go2rtc's own idle-restart timer only runs while at least one consumer is open.** That is what separates
   "this keeps the camera warm" from "this is a ping that does nothing": with the holder open, `/api/streams`
   still shows the `#EXTERNAL` producer after 15 s of nothing else asking (`consumers:1`); once the holder
   closes, the producer drops out on its own again.

So `/cam warm on` holds a **throwaway MJPEG consumer** open for the rest of the pi session — one
`GET /api/stream.mjpeg?src=<stream>` whose bytes are counted and discarded. Every look re-arms the window, so a
session that is actually looking keeps the producer up, and `warm_idle` seconds after the **last** look the
holder closes, go2rtc idles the producer out, and the camera is dark. `/cam warm status` prints the window left,
how many bytes were thrown away (proof it is consuming rather than parking a socket) and which host it holds.
`set warm=1` persists it; `set warm=off` closes a holder that is already running — the switch is live, not just
a value in a file.

What warm is **not**:

- **not a permanent camera.** Default OFF, default window 120 s; `warm_idle=0` is refused, because "warm
  forever" is a camera that never turns off.
- **not available to `camshot`/`camprobe`.** Those processes exit the moment they print a path, so a holder
  opened there would die with them and warm nothing — they call `takeFrame` with `noWarm=true`.
- **not a background pi process.** `warmStop()` runs on `session_shutdown`. No watchdog on purpose: the one
  failure this feature is not allowed to have is a holder that leaks and leaves the camera running after he
  said stop, and a detached babysitter would be a second process nobody can see.

The zero-code version of the same effect is the browser: `http://127.0.0.1:1984/stream.html?src=cam` holds a
consumer open while the tab is open, and a live producer answers the metadata endpoint in ~30 ms.

## Frame size: FullHD is a host decision

`w=`/`h=` on a grab ask go2rtc to **scale**, and go2rtc only ever scales **down**. A 1280-wide frame therefore
means one of two things, and the frame alone cannot tell them apart — the source line can:

- source line says `video_size=1280x720` → the host is **capturing** 720p, and asking for 1920 buys nothing;
- source line says `1920x1080` but the frame is 1280 → something scaled it down.

`/cam list` and `bin/camprobe.mjs` read the source line out of `/api/streams` and print the capture size next to
the stream name; camprobe compares it with the snapshot that actually arrived. `cam-host.ps1` now decides the
capture size itself: `-Resolution auto` (the default) runs `<ffmpeg> -f dshow -list_options true -i
"video=<device>"` and picks the **biggest mode the device supports at `-Framerate`**. A compressed (MJPG) mode
wins outright over a raw one at ANY size — go2rtc's `#video=mjpeg` needs MJPEG in the stream, and a raw 1080p is
a stream that starts, runs, and then has nothing to snapshot — and a format name that is not on the compressed
list counts as raw, because the safe guess is the smaller mode that works. Nothing above `-MaxResolution`
(default `1920x1080`) is ever picked, the modes it discarded are printed with the reason, and if nothing fits
the existing YAML is left alone. `-Cmd Capture` answers the same question without changing anything.

A pinned `-Resolution` is honoured in both places: `Install` only calls the chooser for `auto`, and the chooser
refuses to overwrite a size that was pinned — a function named Resolve-Resolution that clobbers an explicit
setting whenever a second caller turns up is a trap with a timer on it.

On this camera (Logitech C920) the trade is bytes, not quality: a 1080p MJPEG frame is roughly 2-3× a 720p one,
and that is what lands in the model's context on every look.

## Screenshots of the desktop (`screen` tool)

The `screen` tool returns ONE IMAGE PER MONITOR, detected at runtime. It uses per-monitor go2rtc
streams (`screen-1` through `screen-4`) that each exec `tools/capture-screen.ps1` — a PowerShell script
which:
  1. Runs ONE gdigrab to get the full virtual desktop bounding box
     (`Capturing whole desktop as WxHx32 at (ox,oy)`)
  2. Derives individual monitor positions from the offset and dimensions:
     * If `ox < 0`: a monitor on the left spanning from `(ox, oy)` with width `-ox`, height `H`
     * Primary monitor at `(0, 0)` sized to a common resolution (`1920×1080`, `2560×1440`, etc.)
     * Remaining space on the right forms additional monitors
  3. Captures the specific monitor with gdigrab using `-offset_x`/`-offset_y`/`-video_size`
  4. Outputs MJPEG to stdout for go2rtc to serve
  The detection result is cached (`<state home>/screen-layout.json`) so only the first stream startup
  probes; subsequent starts read the cache immediately.

- **The `screen` tool** (`rotate`, `cache`, `force`) returns one image block per detected monitor.
  It shares `takeFrame` and the one `.snap.lock` clock with `cam` — a camera grab and a screenshot draw
  on the same look budget.
- **Config-only, by go2rtc's design.** `PUT /api/streams` with an `exec:` source is refused
  (`400 streams: source from insecure producer`) — a remote API must not be able to start processes. The
  streams therefore exist only in the generated yaml, so a host installed **before** this feature needs one
  `camhost -Cmd Install` before the tool can work; its failure message says so.
- **Cost shape:** 1 fps snapshot feed per monitor stream. Each producer exits when nothing consumes it →
  idle is free; the first grab after idle is ~2 s (detection + gdigrab init), then `cache=10s` serves
  instant repeats. Each per-monitor JPEG is roughly 100-500 KB depending on resolution and content.
- **Privacy:** the screen is more sensitive than the camera. It is gated by the same `api.username` Basic
  auth (non-loopback callers only), and the tool's guidelines tell the model to report what the task needs
  without copying secrets or private content into the transcript. `gdigrab` cannot capture the lock screen
  or UAC prompts — those come back black.
- **Detection works for side-by-side and portrait+landscape layouts; stacked or non-rectangular
  arrangements may need manual layout configuration.**

`/cam` subcommands: `probe`, `list`, `grab [stream] [w= h= rotate= cache=]`, `latest [n]`,
`watch on|off|status`, `warm on|off|status`, `set k=v`, `help`. The `set` keys are the config keys, and
`hosts=` splits on commas.

## In a pi sandbox

The repo is mounted read-only into every sandbox (`tools/sbx-pi.sh` -> `sbxpi` -> `sbx create --mount`), and
pi loads this package from that mount — so a fresh pi process inside a container gets `cam.js`, and both the
`cam` tool and `/cam` work there. Containers are not Hyper-V VMs: they reach the host at
`host.docker.internal`, which is the first built-in route already.

The sandbox path is the **tool** and **`/cam`**. The CLI (`camshot`, `camprobe`) is a **host** tool: the
package's `bin/` is not on a container's PATH, and a bare `node bin/camshot.mjs` cannot resolve `typebox` —
that lives in the host clone's `node_modules` as a symlink to pi's own installation, i.e. outside the mount.
pi supplies `typebox` to the extensions it loads, not to a plain node process, and the scripts name that
failure instead of dumping a resolver stack trace.

Credentials: a container's `~/.pi/agent` is its own, so it cannot see the host's `cam.json`, `cam.env` or the
service YAML. `tools/sbx-pi.sh` resolves them on the host exactly the way the consumer would (env → host
`cam.env` → host `cam/go2rtc.yaml`) and writes them into the container's `~/.pi/agent/cam.env` on every
launch (mode 600, key names echoed, never the values). No manual step; verified live 2026-11-29.

## Faults already paid for (one line each — do not re-pay them)

1. `exec: "C:\FFMPEG\bin\ffmpeg.exe"` — YAML double quotes treat `\` as an escape: `yaml: line 13: found
   unknown escape character`, and go2rtc then serves **zero streams** while logging a WRN. Every path in the
   YAML is single-quoted, and `-Cmd Status` reads `/api/config` back to prove the service parsed a `streams:`
   block rather than trusting the write.
2. go2rtc gates its ffmpeg binary: `libavformat >= 59.16` or every producer is refused with
   `ffmpeg: unsupported version` and the consumer answers `unsupported scheme`. Check with `-Cmd Doctor`.
3. `/api/streams` answers `{name: {producers:[{url}], consumers:[{url}]}}`, not a flat codec list — the old
   reader found codecs in neither shape, so a broken stream looked healthy. Both shapes are parsed now, and
   `probe` says `NO producers and NO consumers` out loud.
4. A dshow stream must be `ffmpeg:device?video=<percent-encoded bare name>&video_size=..&framerate=..#video=mjpeg`.
   `-video_size`/`-framerate` are go2rtc's params, turned into `-f dshow -video_size .. -framerate .. -i "video=NAME"`;
   quotes land **inside** the name and ffmpeg answers `Could not find video device with name ["..."]`. There is
   no dshow pixel-format option (ffmpeg: `Error setting option pixel_format to value mjpeg`) — 1280x720@30 exists
   on the C920 **only** as `vcodec=mjpeg`, so a mode list must be read by (format, size, fps), which `-Cmd Install`
   does before it writes.
5. The `watch` loop: grabbing on `message_end` with `role=assistant` re-armed itself, because one agent run emits
   an assistant message per tool round, each grab queued a follow-up that started another run. It filled the
   context with images for hours (2026-11-28, he interrupted it at `msg_count=271`). watch now arms on `input`
   from a real source and fires once at `agent_settled`, with an exchange token; the `input` hook fires **after**
   the extension's own `sendUserMessage` (harness `agent_session.ts:514` — the extension half, `agent_session.ts:653`,
   is the one that skips `source:"extension"`), which is why one reply produced six grabs.
6. Credentials: the API is gated for **non-loopback** callers only (`isLoopback` exempts `127.*`/`[::1]`), so
   loopback works without credentials and every sandbox call needs them — the same code can be 200 here and 401
   there. go2rtc does **not** hot-reload: a restarted service answers with whatever config it read at startup.
7. `exec:` producers cannot be added through the API (`400 streams: source from insecure producer`) — only
   through the config file. That is why the `screen` stream is generated by `cam-host.ps1` and why an old
   install needs one more `-Cmd Install`. gdigrab is separate from the libavformat gate: a build can be new
   enough and still lack it, so `-Cmd Doctor` checks both.
8. The producer is not warm: it exits ~20-25 s after the last consumer and a cold grab costs ~1.3 s. Two things
   looked like fixes and are not — `cache=10s` against a dead producer (the cache is IN the producer; 1.07 s
   measured), and a keep-alive on `/api/streams` (it never restarts a producer, and it 401s when the API is
   gated). `/api/stream.mjpeg` is the endpoint that does hold a producer, and it has to be consumed or closed:
   half-open it 502s the next request. That is what `/cam warm` holds and what `warmStop()` is for.
9. A capture size is a device fact, not a request: `w=`/`h=` scale DOWN only, so asking for 1920x1080 off a
   1280x720 source line returns 1280x720 and looks like it worked. `-Cmd Capture` reads `-list_options true`.
10. `-list_options` prints a size RANGE per line (`min s=320x240 fps=1 max s=1920x1080 fps=30`) and reading only
    the min side pairs the SMALLEST size with the BIGGEST fps — an invented mode, which `-Resolution auto` then
    preferred over the real FullHD one. Both ends of the range are parsed now. And the compressed/raw split was a
    blacklist of ffmpeg *pixel* names (`yuyv422`, `bgr24`, …) while dshow names them `YUY2`/`UYVY`/`MJPG`, so YUY2
    scored as compressed and auto preferred a raw mode `frame.jpeg` cannot serve. It is a compressed whitelist
    now and unknown names count as raw. Both found by `tools/test-cam-host.ps1` with no camera in sight.

## The traps, in the code where they bite

The comments in `extensions/cam.mjs` carry the traps, in the function that would otherwise walk back into them
(read them before editing anything in this feature): `probeHosts` (the 404 that isn't a dead service), `takeFrame`
(the cooldown as an answer rather than a refusal), `loadConfig`/`saveConfig` (why derived credentials are never
persisted), `yamlCreds` (why only the `api:` block counts), `armWarm`/`warmStop` (why the holder is closed on
`session_shutdown` and refused at `warm_idle=0`), and the tool registration (why an image block belongs
to a tool while `appendEntry` belongs to `/cam watch`). The other two things worth knowing before you touch this: `/cam` is a command **he** types, so
every agent-side path is a tool or a script (`bin/camshot.mjs`); and `promptGuidelines` are appended flat to
`<rules>`, so every bullet has to name `cam` or it reads as advice about something else.

`tools/cam-host.ps1` carries its own: the `\\` vs `//` quoting rule in the `netstat` line that `bash -c` inside
`powershell.exe -Command` mangles, the fact that `Get-CimInstance` must be used because `Get-Process` cannot see
a process you are not allowed to query (it looked like "not running" while it was running), and why `Start-Process
-WindowStyle Hidden` is the only variant that survives a detached console session.

## Tests

```bash
node tools/test-cam.mjs                        # 87 assertions, offline, against a stub that gates like go2rtc
npx tsc -p tools/tsconfig.check.json --noEmit  # the package's own typecheck gate (run tools/mklink.bat first on Windows)
node tools/secret-scan.js                      # clean before any push
```

The host half has its own offline gate, because a Linux sandbox has no PowerShell, no dshow and no camera — and
the resolution decision lives only in `cam-host.ps1`:

```powershell
pwsh -NoProfile -File tools/test-cam-host.ps1   # 38 assertions, offline: parse gate + a stub ffmpeg
```
```bash
# the same file from a sandbox with no PowerShell installed
docker run --rm -v <repo>/tools:/t mcr.microsoft.com/powershell:latest pwsh -NoProfile -File /t/test-cam-host.ps1
```

It cuts the command dispatch before dot-sourcing (so no service starts and nothing is written outside a temp
directory), answers `-list_devices`/`-list_options` from mode lists written in BOTH shapes ffmpeg is known to
print, and asserts the decisions: FullHD taken when the camera offers it at the fps, `-MaxResolution` holding the
ceiling (and moving the `-Cmd Capture` hint with it), MJPG beating raw, `-Framerate` coming down out loud when
nothing holds 30, a pinned `-Resolution` surviving the chooser, an impossible size throwing with the fps ceiling
named, and Capture writing no binary, no config and starting no service. It is also the gate that caught the two
resolution bugs in fault 10.

The test never reads or writes the real state home or a real project config: `CAM_STATE_DIR` points the whole
home at a throwaway directory for the run. It used to delete the live config it had been testing against.

Live, on the host, the two new claims have their own evidence: `camprobe` prints the capture size read from the
source line and compares it with the snapshot that actually arrived, and `/cam warm status` prints the bytes the
holder is throwing away. Measured through the extension itself on 2026-11-30: **1414 ms cold, 68 ms and 104 ms
warm** on the same service and stream.

## Host service

```powershell
camhost -Cmd Install -Device "HD Pro Webcam C920"   # idempotent; -Resolution auto picks the biggest mode the device supports
camhost -Cmd Start -Background      # detached: Start-Process, no console to die with. Starts at logon by itself (Autostart)
camhost -Cmd Status                 # both streams + a snapshot test + the LAN 401/200 auth rows
camhost -Cmd Capture                # what this camera CAN capture, and what this install IS capturing
camhost -Cmd Stop                   # go2rtc has no Restart: it is Stop, then Start
camhost -Cmd Devices | Probe | Doctor | Autostart | Autostop
```

`-Resolution auto` (default) | `1280x720` | any `WxH`, with `-Framerate 30` and a `-MaxResolution 1920x1080`
ceiling; an explicit size is still refused when the device cannot do it at that fps (`install REFUSED:` lists
what it can). `-StateDir` moves the state home (default `~/.pi/agent/cam`), `-RepoDir` points at a **legacy** repo's
`.pi\vendor` and moves the binary, config, credentials and frames out of it, preserving what is already there.
`bin/camhost.ps1` / `bin/camhost.cmd` / `bin/camhost` are the launchers; `-Check` is the syntax gate
(`powershell -NoProfile -Command "iex (Get-Content -Raw -LiteralPath <path>)"` — `iex` because a BOM breaks
`-File`) and `tools/test-cam-host.ps1` is the behaviour gate. The generated password is written by the installer into `~/.pi/agent/cam.json`; `bin/sbx-pi.sh` and
`bin/camhost` carry no secret.

Reference YAML: `docs/go2rtc.example.yaml`.
