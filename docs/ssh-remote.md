# Remote access: SSH into the desk machine + a persistent shell (#19)

This documents the personal setup on the desk machine (backlog #19): SSH-ing in lands in the
**user console**, and the shell — and any agent running in it — **survives the laptop/phone going to
sleep or losing the network**, because persistence is server-side (native Windows tmux).

## TL;DR

1. `ssh box` (or the phone) → the PowerShell profile sees `SSH_CONNECTION`, sets `TERM`, and
   **auto-attaches to the tmux session `main`**.
2. Inside it, `pi-remote` starts or **re-attaches** the agent in its own tmux session `pi`.
3. The client drops → the tmux server and `pi` keep running. Reconnect → same session, same process.

## The elevated session (important)

Windows OpenSSH runs `sshd` as `LocalSystem`, and **the login user is a local admin**, so *every* SSH login
gets an **elevated token** (`Mandatory Label\High Mandatory Level`, `IsAdminRole=True`). This is by
design and has **no supported de-elevation** — see
[PowerShell/Win32-OpenSSH #1652](https://github.com/PowerShell/Win32-OpenSSH/issues/1652).

We kept that as-is (a non-admin user would mean a separate `C:\Users` profile and a duplicated pi
setup). The rule that follows:

> **Never run `pi update`, `npm update -g`, or other installers over SSH.** Files created by the
> elevated token cause permission problems for later non-elevated updates. Run updates from a local,
> non-elevated console.

If the elevated session becomes a problem later, the two known alternatives are a **dedicated
non-admin user** (shares nothing by default — needs ACLs/junctions and its own pi config) or
**BusyBox `pdrop.exe`** in the profile to drop to medium integrity per session.

## Files

| File | Role |
|---|---|
| `~/.ssh/login-shell.ps1` | The SSH-only login logic: set `TERM`, set the tmux server `PATH`, attach to `main`. |
| `H:\Documents\WindowsPowerShell\Microsoft.PowerShell_profile.ps1` | Dot-sources the login script (last line) and defines `pi-remote`. |
| `~/.tmux.conf` | `default-shell` = PowerShell, `default-terminal` = `xterm-256color`, `exit-empty off`, history/mouse/status. |
| `~/.local/bin/tmux.exe` | A real-path copy of tmux (the WinGet `Links` symlink cannot execute over SSH — see below). |
| `~/.ssh/config` | Client alias `box` (LAN IP, key, `RequestTTY`, keepalives). |
| `C:\ProgramData\ssh\sshd_config` | Added `ClientAliveInterval 30`, `ClientAliveCountMax 3`, `TCPKeepAlive yes`. |

## Why each piece exists (measured, not assumed)

- **`TERM` is empty in SSH sessions.** Windows OpenSSH leaves it unset, which breaks tmux and TUI
  apps. The login script sets `xterm-256color` when `SSH_CONNECTION` is present.
- **The WinGet `Links\tmux.exe` symlink cannot execute over SSH** (`ApplicationFailedException`),
  though it works locally. A copy at `~/.local/bin/tmux.exe` (which is earlier on the user PATH)
  fixes it. After `winget upgrade tmux-windows`, re-copy:
  `copy "$env:LOCALAPPDATA\Microsoft\WinGet\Packages\arndawg.tmux-windows_*\tmux.exe" "$env:USERPROFILE\.local\bin\tmux.exe"`.
- **This tmux build hands new windows an EMPTY `PATH`**, so `pi` and `tmux` are "not recognized"
  inside a session. The login script puts the user `PATH` into the server's global environment
  (`tmux set-environment -g PATH "$env:PATH"`) before the first window, with `exit-empty off` so the
  server can exist for that moment.
- **A detached (`-d`) server started over SSH dies** (it does not detach properly), while a server
  started with an **attached** client persists and survives the client disconnect. The auto-attach
  uses the attached form, which is why it works.
- **`new-window -c <dir>` is broken** on this build ("spawn failed"). `pi-remote` therefore uses its
  own tmux **session** (`pi`) rather than a window.
- **The interactive-vs-exec discriminator** (so `scp`, `ssh host <cmd>` and git-over-ssh never attach
  a terminal): interactive shell → `[Environment]::GetCommandLineArgs()` is `[powershell.exe]` and
  `$env:SSH_TTY` is `windows-pty`; exec request → the command is a third argument and `SSH_TTY` is empty.

## The login script (`~/.ssh/login-shell.ps1`)

```powershell
if ($env:SSH_CONNECTION) {
    if (-not $env:TERM) { $env:TERM = 'xterm-256color' }
    if (-not $env:TMUX -and $env:SSH_TTY -and [Environment]::GetCommandLineArgs().Length -le 2) {
        tmux start-server 2>$null
        tmux set-environment -g PATH "$env:PATH"
        tmux new-session -A -s main "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
        [Environment]::Exit(0)
    }
}
```

Nothing here runs for a local shell, and the attach block only fires for an interactive SSH login.

## `pi-remote`

```powershell
function pi-remote {
    tmux new-session -A -s pi ("pi " + ($args -join ' '))
}
```

Run it inside the `main` session to start the agent; run it again (from the laptop or the phone) to
re-attach to the same running agent. Extra arguments are passed to `pi`.

## Terminus (phone)

Persistence is server-side, so any SSH client works. In Terminus:

- Host: `<your-LAN-IP>` — or a VPN address if you add one. Port `22`.
- User: your Windows account; **public-key auth** (import the key, or add the phone's public key to
  `~/.ssh/authorized_keys`). Password auth is off.
- Terminal type `xterm-256color`.
- Reconnecting lands in `main`; run `pi-remote` to get back to the agent.

## Verifying it

```powershell
# on the machine
ssh box 'Write-Output $env:TERM'          # xterm-256color, and does NOT create a tmux session
ssh box                                    # interactive → attaches to `main`
tmux ls                                    # main, and pi after `pi-remote`
```

To prove persistence: start `pi-remote`, kill the client (or let the laptop sleep), reconnect, and
`tmux list-panes -t pi -F '#{pane_pid}'` — the PID is unchanged; the agent never stopped.

## When `tmux.exe` itself crashes: verbose repro + evidence capture

`tmux.exe` 3.6a-win32.7 died four times in one afternoon (2026-11-30), always the same signature:
`c0000005` access violation at `tmux.exe+0x9a068` (`movzx eax, byte [rcx]` — a stale pointer), 1.5–3.5 min
into a live agent session. The **server** is what dies, so the pane, the agent and the SSH link all drop at
the same instant. Evidence Windows already keeps: `%LOCALAPPDATA%\CrashDumps\tmux.exe.*.dmp` and
`%ProgramData%\Microsoft\Windows\WER\ReportArchive\AppCrash_tmux.exe_*` (bucket `e0e9646d37655da58ba806256eb6890e`).

**`tmux -v` alone does not log the server in this build.** `proc.c:proc_fork_and_daemon` starts the server by
re-execing `"tmux.exe" -D` — no `-v` in that command line — and `log_toggle()` has no caller, so `-v` only ever
logs the client. The server needs to be launched by hand, with `-v`, on its own socket:

```powershell
& tools\tmux-verbose.ps1 Start            # verbose server on socket "crash", log in %LOCALAPPDATA%\pi-crash-capture
& tools\tmux-verbose.ps1 Start -Task      # same, but started by Task Scheduler: survives a dropped SSH link
& tools\tmux-crash-watch.ps1              # keep this running: caps the log, freezes evidence on death
tmux -S crash new-session -A -s pi pi     # the agent inside it — or just: pi-repro
& tools\tmux-verbose.ps1 Stop             # afterwards
```

`pi-repro` (in the profile) is the `pi-remote` equivalent on that server, so the phone can drive the repro too.

Two things this costs, both measured:

- **Log volume.** `-v` logs every byte the server parses: 7.7 MB/s while a TUI repaints — 158 MB in 20 s,
  >1 GB in three minutes. `tmux-crash-watch.ps1` truncates the live log at 400 MB and mirrors its last 4000
  lines to `last-ops.log`, so the operations right before an access violation are always on disk — but 400 MB
  is only ~50 s of that rate, so the cap preserves the trip, not the setup. Raise `-CapMB` if you need more.
  That I/O also slows the server, which can shift *when* it crashes — a verbose run is not identical to a normal one.
- **Server lifetime.** `Start` without `-Task` makes the server a child of the shell that ran it, so an SSH
  disconnect may take it down (the job-object breakaway in 3.6a-win32.7 only applies to normally started
  servers). Use `-Task` when the repro needs to include a dropped connection.

When the watched server disappears, the watcher writes
`%LOCALAPPDATA%\pi-crash-capture\evidence\<stamp>\`: `last-ops.log` (its `last-ops-mirror.log` twin holds lines
the truncation already erased), the newest minidump, the WER report folder, and `SUMMARY.txt` with bucket id,
app version and faulting module pulled from `Report.wer`. `-Action Export -Socket default` does the same for a
crash of the *normal* server, which has no verbose log.

## A note on `sshd_config`

`ClientAliveInterval 30` / `ClientAliveCountMax 3` / `TCPKeepAlive yes` reap dead sessions after a
dropped link. A backup is kept next to the file as `sshd_config.bak-<timestamp>`. Editing it and
restarting `sshd` require elevation (UAC).
