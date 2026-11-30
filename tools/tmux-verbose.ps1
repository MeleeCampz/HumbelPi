<#
.SYNOPSIS
  Start/stop a SEPARATE, verbose-logged tmux server for reproducing the tmux.exe
  access-violation crashes (see docs/ssh-remote.md, "Reproducing the crash").
.DESCRIPTION
  Why this exists: this tmux build (arndawg tmux-windows 3.6a-win32.7) starts its
  server by re-execing itself as `tmux.exe -D` (proc.c proc_fork_and_daemon), and that
  command line carries no -v. So `tmux -v <command>` only logs the CLIENT; the server -
  the process that actually crashes - stays silent. To get a server log you must launch
  the daemon yourself with -v.

  The server runs on its own socket (default name: crash), so your normal `main` / `pi`
  sessions and their server are untouched.

  -v makes the server log every byte it parses: measured 7.7 MB/s while a busy TUI
  repaints (158 MB in 20 s). That is why tools/tmux-crash-watch.ps1 caps the log, and
  why you should not leave this server running when you are not reproducing.

  Lifetime caveat: a plain -Start makes the server a child of the shell that ran it.
  Under SSH that means a dropped connection can take the server with it (the very thing
  3.6a-win32.7's job-object breakaway avoids for normally-started servers). Use -Task to
  start it through Task Scheduler instead, which spawns it outside the sshd job.
.PARAMETER Action
  Start (default) | Stop | Status - positional, so `tmux-verbose.ps1 Stop` works too
.PARAMETER Socket
  tmux socket name (default: crash). Clients reach it with: tmux -S crash ...
.PARAMETER WorkDir
  Where the server runs, i.e. where tmux-server-<pid>.log is written.
  Default: %LOCALAPPDATA%\pi-crash-capture
.PARAMETER Task
  Start via a scheduled task (Task Scheduler host = outside the SSH job = survives a
  dropped connection). Needs no admin rights for your own interactive task.
.EXAMPLE
  & tools\tmux-verbose.ps1 Start -Task
  & tools\tmux-crash-watch.ps1              # another window: caps + captures the log
  tmux -S crash new-session -A -s pi pi     # run the agent in it, or use pi-repro
  & tools\tmux-crash-watch.ps1 -Action Export   # after a crash: dumps + log tail
  & tools\tmux-verbose.ps1 Stop
#>
[CmdletBinding()]
param(
    [Parameter(Position=0)][ValidateSet('Start','Stop','Status')] [string] $Action = 'Start',
    [string] $Socket   = 'crash',
    [string] $WorkDir  = (Join-Path $env:LOCALAPPDATA 'pi-crash-capture'),
    [switch] $Task
)

$ErrorActionPreference = 'Stop'
$TaskName = "pi-verbose-tmux-$Socket"
$TmuxExe  = (Get-Command tmux.exe -ErrorAction SilentlyContinue).Source
if (-not $TmuxExe) { $TmuxExe = Join-Path $env:USERPROFILE '.local\bin\tmux.exe' }

function Get-VerboseServer {
    # The daemon is the only tmux.exe that was started with -D (self-spawned servers get
    # -D too, but only this socket name, and only ours carries -v).
    Get-CimInstance Win32_Process -Filter "Name='tmux.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -match '-D' -and $_.CommandLine -match "-S\s*$Socket\b" }
}

New-Item -ItemType Directory -Force -Path $WorkDir | Out-Null

switch ($Action) {
    'Status' {
        $srv = Get-VerboseServer
        if ($srv) {
            $log = Get-ChildItem -Path $WorkDir -Filter "tmux-server-$($srv.ProcessId).log" -ErrorAction SilentlyContinue
            "verbose server   : PID $($srv.ProcessId)  ($($srv.CommandLine))"
            "started          : $($srv.CreationDate)"
            "server log       : $(if ($log) { "$($log.FullName)  ($([math]::Round($log.Length/1MB,1)) MB)" } else { 'none found in ' + $WorkDir })"
        } else {
            "no verbose tmux server on socket '$Socket'"
        }
        break
    }

    'Stop' {
        # Kill through tmux so the socket is released cleanly. Through cmd so tmux's "no server
        # running" note does not surface as a PowerShell NativeCommandError, and then make sure
        # no daemon is left.
        cmd.exe /c "tmux.exe -S $Socket kill-server 2>nul" | Out-Null
        Start-Sleep -Seconds 1
        foreach ($p in (Get-VerboseServer)) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
        if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
            schtasks.exe /end /tn $TaskName 2>$null | Out-Null
            schtasks.exe /delete /tn $TaskName /f 2>$null | Out-Null
            "removed scheduled task $TaskName"
        }
        "verbose server on socket '$Socket' stopped"
        break
    }

    'Start' {
        if (Get-VerboseServer) {
            "already running (PID $((Get-VerboseServer).ProcessId)) - server log stays in $WorkDir"
            break
        }
        if ($Task) {
            # Task Scheduler launches it outside the sshd job object, so an SSH disconnect
            # does not take the server down. cmd /c cd first: the log lands in $WorkDir,
            # not in the task host's default directory.
            $tr = "cmd.exe /c cd /d `"$WorkDir`" && `"$TmuxExe`" -v -D -S $Socket"
            $st = (Get-Date).AddSeconds(15).ToString('HH:mm')
            schtasks.exe /create /tn $TaskName /tr $tr /sc once /st $st /f | Out-Null
            schtasks.exe /run  /tn $TaskName | Out-Null
            for ($i = 0; $i -lt 20 -and -not (Get-VerboseServer); $i++) { Start-Sleep -Seconds 1 }
        } else {
            Start-Process -FilePath $TmuxExe -ArgumentList @('-v','-D','-S',$Socket) `
                -WorkingDirectory $WorkDir -WindowStyle Hidden | Out-Null
            Start-Sleep -Seconds 2
        }
        $srv = Get-VerboseServer
        if (-not $srv) { throw "verbose server did not start (task/shell launched, check $WorkDir)" }
        # This build hands new windows an EMPTY PATH (same reason login-shell.ps1 seeds it for
        # the normal server), so seed it before the first window of the repro server exists.
        & tmux.exe -S $Socket set-environment -g PATH "$env:PATH" 2>&1 | Out-Null
        "verbose tmux server started: PID $($srv.ProcessId), socket '$Socket'"
        "server log                 : $WorkDir\tmux-server-$($srv.ProcessId).log"
        "attach with                : tmux -S $Socket new-session -A -s pi pi   (or: pi-repro)"
        "capture running?           : tools\tmux-crash-watch.ps1 (caps the log, freezes evidence)"
        "lifetime                   : $(if ($Task) { 'started by Task Scheduler - survives an SSH disconnect' } else { 'child of this shell - a dropped SSH connection may take it down; use the -Task variant' })"
        break
    }
}
