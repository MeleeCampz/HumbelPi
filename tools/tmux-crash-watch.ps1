<#
.SYNOPSIS
  Capture the evidence of a tmux.exe server crash: capped verbose server log, its last
  lines, the Windows minidump and the WER report - frozen into one evidence folder.
.DESCRIPTION
  Two jobs:

  1. Ring-buffer the verbose log. -v makes the tmux server log every byte it parses;
     measured 7.7 MB/s with a busy TUI (158 MB in 20 s), so a 3-minute repro run writes
     >1 GB. Above -CapMB the live log is truncated to empty, and the last -TailLines lines
     are mirrored to last-ops.log every cycle - the operations right before an access
     violation stay on disk without the disk filling up. Note what that cap buys in time:
     400 MB is only ~50 s of busy-TUI parsing. -Archive additionally keeps a
     rolling -KeepMB copy in log-tail.log (that copy cost more I/O than the server writes,
     which is why it is off by default).

  2. Freeze the evidence the moment the server process disappears (that is what a crash
     looks like from outside): the log tail, the newest tmux.exe.*.dmp in
     %LOCALAPPDATA%\CrashDumps, the matching WER report archive, plus SUMMARY.txt with the
     faulting module/offset/bucket from WER and the crash-time snapshot of the run.

  Watch mode spawns NO tmux clients while it runs - extra client connect/disconnect churn
  is one of the suspected triggers, so it must not be manufactured by the observer. The
  session/window snapshot is taken once, at start.

  Export mode does step 2 only, for a server you did not run with -v (your normal `main`
  / `pi` server), i.e. run it after a crash you already had.
.PARAMETER Action
  Watch (default) | Export
.PARAMETER Socket
  Socket of the server being watched (default: crash, the tools/tmux-verbose.ps1 server).
  For your normal server use e.g. -Socket default (whatever -S name its cmdline shows).
.PARAMETER LogDir
  Where tmux-server-<pid>.log lives (the verbose server's working directory).
  Default: %LOCALAPPDATA%\pi-crash-capture
.PARAMETER EvidenceDir
  Default: %LOCALAPPDATA%\pi-crash-capture\evidence
.PARAMETER CapMB / KeepMB / TailLines
  Log cap (40 MB), how much to archive before truncating (8 MB), mirrored line count (4000).
.PARAMETER NoCap
  Never truncate the live log (you have the disk space and want everything).
.PARAMETER MaxMinutes
  Stop watching after this many minutes (0 = until the server dies).
.EXAMPLE
  & tools\tmux-verbose.ps1 Start -Task
  & tools\tmux-crash-watch.ps1                 # keep this running in another window
  # ... reproduce ...
  # => %LOCALAPPDATA%\pi-crash-capture\evidence\<stamp>\ with SUMMARY.txt
  & tools\tmux-crash-watch.ps1 -Action Export -Socket default   # an older, non-verbose crash
#>
[CmdletBinding()]
param(
    [ValidateSet('Watch','Export')] [string] $Action = 'Watch',
    [string] $Socket      = 'crash',
    [string] $LogDir      = (Join-Path $env:LOCALAPPDATA 'pi-crash-capture'),
    [string] $EvidenceDir = (Join-Path $env:LOCALAPPDATA 'pi-crash-capture\evidence'),
    [int]    $CapMB       = 400,
    [int]    $KeepMB      = 8,
    [int]    $MirrorMB    = 1,
    [int]    $TailLines   = 4000,
    [switch] $Archive,
    [switch] $NoCap,
    [int]    $MaxMinutes  = 0
)

$ErrorActionPreference = 'Continue'
$DumpDir   = Join-Path $env:LOCALAPPDATA 'CrashDumps'
$WerDirs   = @("$env:ProgramData\Microsoft\Windows\WER\ReportArchive",
               "$env:ProgramData\Microsoft\Windows\WER\ReportQueue")
$Utf8      = New-Object System.Text.UTF8Encoding $false

function Get-TmuxServer([string]$socket) {
    $all = Get-CimInstance Win32_Process -Filter "Name='tmux.exe'" -ErrorAction SilentlyContinue
    if ($socket -eq 'default') {
        $all | Where-Object { $_.CommandLine -match '-D' }
    } else {
        $all | Where-Object { $_.CommandLine -match '-D' -and $_.CommandLine -match "-S\s*$socket\b" }
    }
}

# Newest tmux.exe minidump written at/after $since (WER writes it when the AV happens).
function Get-NewDumps([Nullable[datetime]]$since) {
    if (-not (Test-Path $DumpDir)) { return @() }
    Get-ChildItem -Path $DumpDir -Filter 'tmux.exe*.dmp' -ErrorAction SilentlyContinue |
        Where-Object { -not $since -or $_.LastWriteTime -ge $since } |
        Sort-Object LastWriteTime
}

# Newest WER report for tmux.exe: the .wer report plus its .bin dump, if still archived.
function Get-WerReports([Nullable[datetime]]$since) {
    $out = @()
    foreach ($d in $WerDirs) {
        if (-not (Test-Path $d)) { continue }
        Get-ChildItem -Path $d -Directory -Filter 'AppCrash_tmux.exe*' -ErrorAction SilentlyContinue |
            Where-Object { -not $since -or $_.LastWriteTime -ge $since } |
            ForEach-Object { $out += $_ }
    }
    $out | Sort-Object LastWriteTime
}

function Get-WerFacts([string]$reportPath) {
    # Report.wer is UTF-16LE and stores the signature as Sig[n].Name / Sig[n].Value pairs -
    # not the friendly "Faulting module name" wording the Problem Reports UI shows.
    if (-not (Test-Path $reportPath)) { return $null }
    try { $txt = [System.IO.File]::ReadAllText($reportPath) -split "`n" } catch { return $null }
    # Sig[n].Value - parsed with a regex, because -like would read "Sig[3].Value" as a character class
    $sig = @{}
    foreach ($l in $txt) { if ($l -match '^Sig\[(\d+)\]\.Value=(.*)$') { $sig[[int]$Matches[1]] = $Matches[2].Trim() } }
    [pscustomobject]@{
        Bucket   = (($txt | Where-Object { $_ -like 'Response.BucketId=*' } |
                   ForEach-Object { $_.Split('=')[1].Trim() }) -join ',')
        Module   = if ($sig.ContainsKey(3)) { $sig[3] } else { '' }
        Code     = if ($sig.ContainsKey(6)) { $sig[6] } else { '' }
        Offset   = if ($sig.ContainsKey(7)) { $sig[7] } else { '' }
        Stamp    = if ($sig.ContainsKey(5)) { $sig[5] } else { '' }
    }
}

# Read the last $bytes of a file another process is appending to (tmux has it open).
function Read-FileTail([string]$path, [int64]$bytes) {
    if (-not (Test-Path $path)) { return '' }
    try {
        $fs = [System.IO.File]::Open($path, 'Open', 'Read', 'ReadWrite')
        try {
            $take = [Math]::Min($bytes, $fs.Length)
            if ($take -le 0) { return '' }
            [void]$fs.Seek(-$take, 'End')
            $buf = New-Object byte[] $take
            [void]$fs.Read($buf, 0, $take)
            $s = $Utf8.GetString($buf)
            $nl = $s.IndexOf("`n")                      # start on a line boundary
            if ($nl -ge 0 -and $nl -lt 200) { $s = $s.Substring($nl + 1) }
            return $s
        } finally { $fs.Dispose() }
    } catch { return "<tail read failed: $($_.Exception.Message)>" }
}

# Last -TailLines non-empty lines of a tail string.
function Trim-Tail([string]$text) {
    $lines = New-Object System.Collections.Generic.List[string]
    foreach ($l in ($text -split "`n")) { $lines.Add($l.TrimEnd("`r")) }
    while ($lines.Count -gt 0 -and $lines[$lines.Count - 1] -eq '') { $lines.RemoveAt($lines.Count - 1) }
    if ($lines.Count -gt $TailLines) { $lines.RemoveRange(0, $lines.Count - $TailLines) }
    $lines
}

# Keep the live log bounded. Cheap by design: truncate, no copying. Reading an 8 MB tail and
# writing an 8 MB archive every cycle cost more I/O than the 7.7 MB/s the server writes, so
# the live log crept far past the cap. -Archive opts into that bounded copy if you want a
# longer window than the live log itself.
function Cut-LiveLog([string]$path) {
    $len = (Get-Item $path).Length
    if ($NoCap -or $len -lt ([int64]$CapMB * 1MB)) { return }
    if ($Archive) {
        $combined = (Read-FileTail $path ([int64]$KeepMB * 1MB)) + (Read-FileTail (Join-Path $LogDir 'log-tail.log') ([int64]$KeepMB * 1MB))
        $max = [int64]$KeepMB * 1MB
        if ($combined.Length -gt $max) { $combined = $combined.Substring($combined.Length - $max) }
        [System.IO.File]::WriteAllText((Join-Path $LogDir 'log-tail.log'), $combined, $Utf8)
    }
    try {
        $fs = [System.IO.File]::Open($path, 'Open', 'Write', 'ReadWrite')
        try { $fs.SetLength(0) } finally { $fs.Dispose() }
        Write-Host "$([DateTime]::Now.ToString('HH:mm:ss')) capped $([math]::Round($len/1MB,1)) MB (live log reset$(if ($Archive) { ', archived last ' + $KeepMB + ' MB' }))"
    } catch {
        Write-Host "$([DateTime]::Now.ToString('HH:mm:ss')) could not truncate $path (sharing violation) - log keeps growing: $($_.Exception.Message)"
    }
}

function Save-Evidence([string]$logFile, [Nullable[datetime]]$since, [string]$snapshot, [string]$note) {
    $stamp = Get-Date -Format 'yyyy-MM-dd_HHmmss'
    $dir   = Join-Path $EvidenceDir "$stamp"
    New-Item -ItemType Directory -Force -Path $dir | Out-Null

    $dumps = @(Get-NewDumps $since)
    $wers  = @(Get-WerReports $since)

    if ($logFile -and (Test-Path $logFile)) {
        $lines = Trim-Tail (Read-FileTail $logFile ([int64]$KeepMB * 1MB))
        if ($lines) { [System.IO.File]::WriteAllLines((Join-Path $dir 'last-ops.log'), $lines, $Utf8) }
        "last-ops.log                : $(if ($lines) { $lines.Count } else { 0 }) verbose lines (last $TailLines of the live log)"
    }
    # the rolling mirror in the log dir may hold lines the live log no longer has (it is
    # written before each truncation), so collect it too
    foreach ($pair in @(@('log-tail.log','log-tail.log'), @('last-ops.log','last-ops-mirror.log'))) {
        $src = Join-Path $LogDir $pair[0]
        if (Test-Path $src) { Copy-Item $src (Join-Path $dir $pair[1]) -Force }
    }
    foreach ($d in $dumps) { Copy-Item $d.FullName $dir -Force; "minidump                    : $($d.Name)" }
    foreach ($w in $wers) {
        Copy-Item $w.FullName $dir -Recurse -Force
        "WER report                  : $($w.Name)"
    }

    $facts = if ($wers) { Get-WerFacts (Join-Path $wers[-1].FullName 'Report.wer') } else { $null }
    $lines = New-Object System.Collections.Generic.List[string]
    $lines.Add("tmux crash evidence - $stamp")
    foreach ($l in @(
        "note                        : $note",
        "socket                      : $Socket",
        "watch started               : $(if ($since) { $since } else { 'n/a (export only)' })",
        "dumps in window             : $(if ($dumps) { ($dumps | ForEach-Object { "$($_.Name) ($([math]::Round($_.Length/1KB)) KB)" }) -join '; ' } else { 'none - WER may not have flushed yet, or the crash predates the watch' })",
        "WER reports                 : $($wers.Count)",
        "WER bucket id               : $(if ($facts) { $facts.Bucket } else { 'n/a' })",
        "WER faulting module         : $(if ($facts) { $facts.Module } else { 'n/a' })",
        "WER exception code          : $(if ($facts) { $facts.Code } else { 'n/a' })",
        "WER exception offset        : $(if ($facts) { $facts.Offset } else { 'n/a' })",
        "WER module timestamp        : $(if ($facts) { $facts.Stamp } else { 'n/a' })",
        "",
        "snapshot at watch start:",
        $snapshot
    )) { $lines.Add($l) }
    [System.IO.File]::WriteAllLines((Join-Path $dir 'SUMMARY.txt'), $lines, $Utf8)

    "evidence folder               : $dir"
    Get-ChildItem $dir | ForEach-Object { "  - $($_.Name)" }
    $dir
}

$srv = Get-TmuxServer $Socket
if (-not $srv -and $Action -eq 'Watch') {
    throw "no tmux server on socket '$Socket' - start it first: tools\tmux-verbose.ps1 Start"
}

# One snapshot only: querying tmux in a loop would add client connect/disconnect churn,
# which is itself a suspected crash trigger.
# Query the socket the server itself reported (-S "tmux-<user>-default" for a normal server),
# not the label the caller typed.
$sockQuery = if ($srv) {
    $m = [regex]::Match("$($srv.CommandLine)", '-S\s+"?([^"\s]+)"?')
    if ($m.Success) { $m.Groups[1].Value } else { $Socket }
} else { $Socket }
$snapshot = if ($srv) {
    $s  = & tmux.exe -S $sockQuery list-sessions 2>&1
    $w  = & tmux.exe -S $sockQuery list-windows -a 2>&1
    $pg = & tmux.exe -S $sockQuery list-panes -a -F '#{session_name}:#{window_index}.#{pane_index} pid=#{pane_pid} size=#{pane_width}x#{pane_height} cmd=#{pane_current_command}' 2>&1
    @(
        "server PID                  : $($srv.ProcessId)",
        "server cmdline              : $($srv.CommandLine)",
        "server started              : $($srv.CreationDate)",
        "sessions                    : $($s -join ' | ')",
        "windows                     : $($w -join ' | ')",
        "panes                       : $($pg -join ' | ')"
    ) -join "`n"
} else { "(server already gone)" }

if ($Action -eq 'Export') {
    $log = Get-ChildItem -Path $LogDir -Filter 'tmux-server-*.log' -ErrorAction SilentlyContinue |
           Sort-Object LastWriteTime -Descending | Select-Object -First 1
    Save-Evidence $(if ($log) { $log.FullName } else { '' }) $null $snapshot `
        'export of an already-finished crash; dump window = newest available'
    return
}

"watching socket '$Socket' (server PID $($srv.ProcessId)), log dir $LogDir"
"cap: $(if ($NoCap) { 'off' } else { "$CapMB MB live$(if ($Archive) { ", $KeepMB MB archived" })" }) | mirror: $MirrorMB MB -> $TailLines lines"
# What the cap actually buys in time: a busy TUI writes ~7.7 MB/s at -v, so 400 MB is about
# a minute of parsing. Widen it if you need to see what set the crash up, not only what tripped it.
"live log holds ~ $([math]::Round($CapMB / 7.7)) s of busy-TUI parsing (measured 7.7 MB/s at -v)"
"evidence -> $EvidenceDir   (Ctrl+C to stop watching without freezing)"

$started  = Get-Date
$serverPid = $srv.ProcessId
while ($true) {
    Start-Sleep -Seconds 2

    $srvNow = Get-TmuxServer $Socket
    $log = Get-ChildItem -Path $LogDir -Filter "tmux-server-$serverPid.log" -ErrorAction SilentlyContinue
    $logFile = if ($log) { $log.FullName } else { '' }

    if ($logFile) {
        # mirror first, then cut: the mirror must contain what the truncation is about to erase
        $lines = Trim-Tail (Read-FileTail $logFile ([int64]$MirrorMB * 1MB))
        if ($lines) { [System.IO.File]::WriteAllLines((Join-Path $LogDir 'last-ops.log'), $lines, $Utf8) }
        Cut-LiveLog $logFile
    }

    if (-not $srvNow) {
        "server PID $serverPid is gone at $((Get-Date).ToString('HH:mm:ss')) - freezing evidence"
        Save-Evidence $logFile $started $snapshot 'server process disappeared while watched'
        return
    }
    if ($MaxMinutes -gt 0 -and ((Get-Date) - $started).TotalMinutes -ge $MaxMinutes) {
        "watch window ($MaxMinutes min) finished, server still alive - nothing crashed"
        return
    }
}
