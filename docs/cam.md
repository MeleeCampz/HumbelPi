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
   `w=0 h=0 rotate=0 cache=""`, `watch=false`, `watch_min=20`, `dir=""`.
2. **`~/.pi/agent/cam.json`** — the whole machine's camera: hosts, device/stream name, rotation, `watch_min`.
3. **`<project>/.pi/cam.json`** — what this project decides: `dir` for its own frames, a different stream.
4. **`CAM_*` env** — every config key, upper-cased: `CAM_STREAM`, `CAM_DIR`, `CAM_W`,
   `CAM_H`, `CAM_ROTATE`, `CAM_CACHE`, `CAM_WATCH_MIN`, `CAM_WATCH=1`, plus the credentials (`CAM_USER`,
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
| `cam` tool | returns the frame **as an image block** — the agent sees it in the same turn | `watch_min`, default 20 s |
| `screen` tool | one screenshot per Windows monitor (auto-detected), all returned as image blocks | same clock as `cam` — one look budget |
| `camshot` (bin) | writes the file, prints the path; you then `read` it (`--src=screen` for the desktop) | `watch_min`, default 20 s |
| `/cam grab [stream]` | **he** asked, so it is never throttled (`/cam grab screen`) | none |
| `/cam watch on` | one frame per exchange **he** started, fired at `agent_settled` | `watch_min` |

`cam` tool parameters — `src` (the stream name), `w`, `h`, `rotate`, `cache` (`10s`, `1m` — how stale a frame
may be), `force` (override the cooldown). `details`: `{ok, skipped, path, bytes, host}`, the same shape whether
or not it grabbed. `details.path` is the on-disk copy; pi writes the base64 to a temp file too and names it in
the message body.

A skip is not a failure: `SKIPPED: a frame was taken Ns ago (... is still on disk). Not an error.` and the
cooldown is inside `takeFrame`, not left to judgement, in all paths. `/cam help` prints the cooldown. Every
grab writes a `latest.jpg` twin for the **default** stream and `latest-<stream>.jpg` for any other, so a
screenshot cannot overwrite the camera's latest frame (or the other way round).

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
`watch on|off|status`, `set k=v`, `help`. The `set` keys are the config keys, and `hosts=` splits on commas.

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

## The traps, in the code where they bite

The comments in `extensions/cam.mjs` carry the traps, in the function that would otherwise walk back into them
(read them before editing anything in this feature): `probeHosts` (the 404 that isn't a dead service), `takeFrame`
(the cooldown as an answer rather than a refusal), `loadConfig`/`saveConfig` (why derived credentials are never
persisted), `yamlCreds` (why only the `api:` block counts), and the tool registration (why an image block belongs
to a tool while `appendEntry` belongs to `/cam watch`). The other two things worth knowing before you touch this: `/cam` is a command **he** types, so
every agent-side path is a tool or a script (`bin/camshot.mjs`); and `promptGuidelines` are appended flat to
`<rules>`, so every bullet has to name `cam` or it reads as advice about something else.

`tools/cam-host.ps1` carries its own: the `\\` vs `//` quoting rule in the `netstat` line that `bash -c` inside
`powershell.exe -Command` mangles, the fact that `Get-CimInstance` must be used because `Get-Process` cannot see
a process you are not allowed to query (it looked like "not running" while it was running), and why `Start-Process
-WindowStyle Hidden` is the only variant that survives a detached console session.

## Tests

```bash
node tools/test-cam.mjs                        # 58 assertions, offline, against a stub that gates like go2rtc
npx tsc -p tools/tsconfig.check.json --noEmit  # the package's own typecheck gate (run tools/mklink.bat first on Windows)
node tools/secret-scan.js                      # clean before any push
```

The test never reads or writes the real state home or a real project config: `CAM_STATE_DIR` points the whole
home at a throwaway directory for the run. It used to delete the live config it had been testing against.

## Host service

```powershell
camhost -Cmd Install -Device "HD Pro Webcam C920" -Resolution 1280x720 -Framerate 30   # idempotent; carries the password forward
camhost -Cmd Start -Background      # detached: Start-Process, no console to die with. Starts at logon by itself (Autostart)
camhost -Cmd Status                 # both streams + a snapshot test + the LAN 401/200 auth rows
camhost -Cmd Stop                   # go2rtc has no Restart: it is Stop, then Start
camhost -Cmd Devices | Probe | Doctor | Autostart | Autostop
```

`-StateDir` moves the state home (default `~/.pi/agent/cam`), `-RepoDir` points at a **legacy** repo's
`.pi\vendor` and moves the binary, config, credentials and frames out of it, preserving what is already there.
`bin/camhost.ps1` / `bin/camhost.cmd` / `bin/camhost` are the launchers; `-Check` is the offline gate
(`powershell -NoProfile -Command "iex (Get-Content -Raw -LiteralPath <path>)"` — `iex` because a BOM breaks
`-File`). The generated password is written by the installer into `~/.pi/agent/cam.json`; `bin/sbx-pi.sh` and
`bin/camhost` carry no secret.

Reference YAML: `docs/go2rtc.example.yaml`.
