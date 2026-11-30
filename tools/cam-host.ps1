# cam-host.ps1 - the HOST-side webcam service (run this on Windows, never inside the sandbox).
#
# Shape (decided 2026-11-28): go2rtc.exe runs NATIVE on Windows as the capture + HTTP service.
#   - A Docker container cannot capture a Windows webcam: Docker Desktop's WSL2 backend does not expose
#     dshow or /dev/video* to a container, and a container started from a sandbox has no camera on that
#     side of the boundary either. Capture must be native. Serving is what everything else talks to, so a
#     native Go binary on a fixed LAN port is the reusable shape.
#   - The sandbox's own docker.sock reports Name = pi-PiChat, Ubuntu (containerized), 0 containers,
#     bridge 172.18.0.0/16. That daemon is INSIDE the microVM. Do not plan camera work around it.
#
# What it serves (default port 1984, bound 0.0.0.0 so the WSL/Hyper-V adapters reach it):
#   GET  /api                                   app info
#   GET  /api/streams                           stream list
#   GET  /api/streams?src=<name>                one stream, with codecs
#   GET  /api/frame.jpeg?src=<name>&w=1280      single JPEG snapshot (needs MJPEG codec in the stream)
#   GET  /api/stream.mjpeg?src=<name>           live MJPEG stream
#   GET  /api/stream.mp4?src=<name>             live H264 (what ComfyUI / a browser viewer wants)
#   GET  /stream.html?src=<name>                built-in viewer
#   GET  /api/config                            the live YAML - proof the config actually parsed
#
# Commands:
#   -Install              download go2rtc_win64.zip into the state home, write go2rtc.yaml there
#   -Start [-Background]  start the service, wait for /api, print listening state
#   -Stop                 stop it
#   -Status               version + streams + whether snapshots answer
#   -Capture              what the camera CAN capture and what this install IS asking it for (reads only)
#   -Devices              list dshow video (and audio) devices, then the modes each one offers
#   -Doctor               reimplement go2rtc's ffmpeg version gate, print the verdict and the fix
#   -Probe                grab one snapshot through the service and save it: proof the whole chain works
#   -Autostart / -Autostop  start at logon: a scheduled task if the shell is elevated, otherwise a launcher
#                           written into this user's Startup folder (no elevation needed, and it works here)
#
# Where everything lives (moved 2026-11-29, when the camera stopped being one project's feature):
#   state home   %USERPROFILE%\.pi\agent\cam\   go2rtc.exe, go2rtc.yaml (holds the API password), cam-host.log,
#                frames\ (where -Probe and the /cam consumer write snapshots)
#   config file  %USERPROFILE%\.pi\agent\cam.json   machine-level consumer settings (see docs/cam.md)
#   -StateDir <path>          move that home anywhere. Same value the consumer's CAM_STATE_DIR takes.
#   -LegacyRepo <repo root>   one-time migration: empty <repo>\.pi\vendor\ and <repo>\.pi\tools\ into the state
#                             home. It is a PARAMETER on purpose - this package is installed on other machines
#                             and published in public, so it must not name one machine's folder.
#   Why the home is outside every repo: frames are bulk and some of them are of him, the YAML is a secret, and
#   none of the three belong in a `git status` - least of all in a public repo.
#
# Locking it to the LAN (Install flags):
#   -ApiUser <name> [-ApiPass <pass>]   writes api.username / api.password. Without -ApiPass a password is
#   generated and printed ONCE, then it lives only in <state home>\go2rtc.yaml (which is not in any repo).
#   Re-running Install without the flags carries the existing credentials forward instead of silently
#   removing the gate.
#   -Status proves the gate from OUTSIDE loopback: the LAN address without creds must answer 401, and with the
#   Basic header (the one /cam sends) must answer 200.
#
# Traps this file has already paid for:
#   - ASCII only. PowerShell 5.1 reads a BOM-less .ps1 as CP1252; a smart dash decodes as a curly quote
#     and the parser dies with "the string is missing the terminator".
#   - PowerShell 5.1 turns a native command's stderr into an ErrorRecord. With ErrorActionPreference =
#     Stop that is a TERMINATING error, and ffmpeg writes its device list to stderr. Hence Invoke-Native.
#   - ffmpeg's dshow device names are printed between U+201C/U+201D quotes, not ASCII quotes. Match on
#     the structure, never on a straight quote.
#   - In YAML, a DOUBLE-quoted scalar treats a backslash as an escape. exec: "C:\ffmpeg\bin\ffmpeg.exe"
#     fails with "found unknown escape character", go2rtc drops the whole streams block, and every
#     snapshot answers 404. All backslash-bearing values here are written in YAML single quotes.
#   - go2rtc does NOT bundle ffmpeg. The dshow source needs ffmpeg.exe with dshow support.
#   - JPEG snapshots need the MJPEG codec in the stream, so the config declares the dshow source AND an
#     <name>#video=mjpeg consumer route.
#   - Windows Firewall: the sandbox VM reaches the host through the WSL/Hyper-V adapter, so inbound TCP
#     1984 is mandatory. -Install adds the rule (needs an elevated PowerShell).
#   - 0.0.0.0 means the webcam UI is open on the LAN. Add api.username / api.password in go2rtc.yaml if
#     that bothers you; every client then needs credentials.
#   - go2rtc GATES ITS FFMPEG. internal/ffmpeg/version.go runs `<bin> -version`, reads the libavformat
#     line, and refuses anything below 59.16 - then EVERY ffmpeg: producer dies with "ffmpeg: unsupported
#     version" and the mjpeg consumer reports "unsupported scheme: cam#video=mjpeg" as a knock-on. This
#     host's C:\FFMPEG was N-93139 (2019, libavformat 58.26) and was replaced in place on 2026-11-28 with
#     BtbN n8.1.3 (libavformat 62.12); the 2019 build is parked in C:\FFMPEG\bin-2019-N-93139. -Doctor is
#     that gate reimplemented, so a service that cannot stream is never started again.
#   - THE DEVICE NAME GETS NO QUOTES OF ITS OWN. go2rtc builds the ffmpeg command for you:
#     internal/ffmpeg/device/device_windows.go turns ffmpeg:device?video=X&video_size=Y&framerate=Z into
#     -f dshow -video_size Y -framerate Z -i "video=X". The & params become CLI FLAGS, and go2rtc adds the
#     -i quotes itself. Writing video="HD Pro Webcam C920" in the YAML therefore hands ffmpeg a name with
#     literal quote characters in it: Could not find video device with name ["HD Pro Webcam C920"]. Write
#     the bare name percent-encoded (HD%20Pro%20Webcam%20C920) - it travels through url.ParseQuery.
#   - pixel_format IS NOT A dshow OPTION. Measured on this camera with this ffmpeg: "Error setting option
#     pixel_format to value mjpeg" then "Invalid argument". ffmpeg picks the media type from the size+fps
#     you ask for; 1280x720@30 on the C920 resolves to vcodec=mjpeg by itself. -PixelFormat now refuses.
#   - MODE LIMITS ARE REAL AND FORMAT-SPECIFIC. The C920 lists 1280x720 twice: as vcodec=mjpeg up to 30
#     fps, as pixel_format=yuyv422 up to 10 fps. 1920x1080 is 5 fps raw / 30 fps mjpeg. Ask for a size the
#     camera does not list and the source never starts, which looks exactly like a wrong device name from
#     the outside. -Install checks the requested size and fps against -list_options before it writes.
#   - A PowerShell function only exists once execution REACHES its definition. Calling Write-Line above the
#     line that defines it dies with "The term 'Write-Line' is not recognized" - that was the fault hiding
#     behind the repo-root throw, and it made every command of this script fail.
#   - A DETACHED CHILD INHERITS THE CALLER'S PIPE. Start-Process redirected stdout and stderr but not stdin;
#     a caller that waits on the pipe (a shell pipeline, or an agent running this through a pipe) then waits
#     for the child instead of for the command, and a service that started in one second looks like a
#     four-minute hang. All three handles are redirected now, from files - "NUL" is not accepted: Start-Process
#     resolves it against the working directory and throws FileNotFoundException.
#   - A FAILED Invoke-WebRequest costs about 2 seconds in PowerShell 5.1 (12 ms when it succeeds). The start
#     wait loop called it 21 times, so a half-dead listener turned into minutes of waiting. "Is the port up"
#     is now a TCP handshake; HTTP is only used where a real answer is needed.
#   - /api/config answers YAML, not JSON. Feeding it to a JSON parser means the catch returns nothing and
#     Status screams "the YAML did not PARSE" at a service that is streaming correctly.
#   - Inside @(), the COMMA binds tighter than +. @( "a", 'x"' + $v + '"y' ) is ("a",'x"') + $v + '"y' - an
#     array append - three elements instead of one string, so the joined text has line breaks in the middle of
#     the one line that matters. Concatenate into a variable first, then put the variable in the array.
#   - PowerShell strings escape with a BACKTICK, not a backslash. "\"" is not an escaped quote: the string
#     terminates early and every quote after it pairs up wrong, so the parser reports nonsense errors ten
#     lines away (here: "Unexpected token 's'" inside a #-comment three functions further down). Regexes that
#     need a literal double quote go in single-quoted strings.
#   - go2rtc's Basic auth is LOOPBACK-EXEMPT. internal/api/api.go builds middlewareAuth only when
#     api.username is set, and that middleware skips the check when the remote address starts with 127. or
#     [::1] (or is a unix socket) unless local_auth: true. Two consequences: a password does not gate this
#     machine's own 127.0.0.1 - it gates the docker/Hyper-V bridge and the LAN, which is what a camera aimed
#     at a bed needs gated; and a Status run that only ever talks to 127.0.0.1 cannot tell you whether the
#     gate works. Show-Auth asks from the resolved LAN address, both without and with the credentials.
#   - A logon scheduled task is a system object: schtasks /create /sc onlogon answers "Access is denied" from
#     an un-elevated shell (measured here). The Startup-folder launcher is the path that needs no elevation.
#   - netsh advfirewall prints "The requested operation requires elevation" on stdout with exit code 0, so a
#     try/catch around it reports success for a rule that was never created. And this host does not need one:
#     Windows made four In/Allow rules for go2rtc.exe (TCP+UDP, Private+Public) by itself. Install reads the
#     rules back instead of believing the add.

param(
    [ValidateSet("Install","Start","Stop","Status","Capture","Devices","Probe","Doctor","Autostart","Autostop")]
    [string]$Cmd = "Start",

    [string]$Stream   = "cam",
    [string]$Device   = "",                       # dshow video device name; empty = auto-detect first
    [string]$Resolution = "auto",                   # auto = the biggest mode this camera really offers, up to -MaxResolution. A size pins it.
    [string]$MaxResolution = "1920x1080",           # the ceiling -Resolution auto may pick. FullHD by default: these frames land in a vision model's context, not in a photo album.
    [string]$Framerate  = "30",
    [string]$PixelFormat = "",                    # dshow has no pixel_format option; passing it now throws
    [string]$AudioDevice = "",                    # set to include the mic in the source
    [string]$Listen = "0.0.0.0:1984",
    [int]$Port = 1984,
    [string]$FfmpegExe = "",
    [string]$Version = "v1.9.15",
    [string]$TaskName = "pi-cam-host",
    [string]$ApiUser  = "",                      # api.username in the YAML: non-loopback callers (every sandbox, every LAN device) then need Basic auth
    [string]$ApiPass  = "",                      # empty with -ApiUser = generate one and print it once
    [string]$StateDir  = "",                     # empty = %USERPROFILE%\.pi\agent\cam (see the header)
    [string]$LegacyRepo = "",                    # one-time: <repo>\.pi\vendor and <repo>\.pi\tools -> state home
    [string]$FramesDir = "",                     # empty = <state home>\frames. Never a repo path.
    [switch]$Background
)

$ErrorActionPreference = "Stop"

# This script lives in the PACKAGE (tools\cam-host.ps1) and its state lives OUTSIDE every repo. Until
# 2026-11-29 it was at <repo>\.pi\scripts\cam\ and derived a repo root from its own location - and the old
# root-derivation guard is deliberately gone, because it was a guard against one historical bug that would now
# throw at the correct location. Keeping the history instead of the code:
#
#   $PSScriptRoot is ALWAYS absolute; $MyInvocation.MyCommand.Path is NOT - it comes back RELATIVE when the
#   script is invoked with a relative -File path, and Split-Path on a relative path walks off the bottom and
#   produces a garbage root.
#
#   The depth there was THREE levels up, not two: the file was at <repo>\.pi\scripts\cam\, so cam -> scripts ->
#   .pi -> repo. "..\.." from .pi\scripts\cam is <repo>\.pi, which is exactly how go2rtc.exe and go2rtc.yaml
#   ended up in <repo>\.pi\.pi\vendor\ and ran from there for four runs. The run-3 guard caught the symptom and
#   still computed the wrong root, so every command threw. Count the segments out loud: .pi, scripts, cam.
#   A derived depth is what broke; a machine-level home has no depth to get wrong.
$ScriptDir = $PSScriptRoot
if ([string]::IsNullOrWhiteSpace($ScriptDir)) { $ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path }
$ScriptDir = [System.IO.Path]::GetFullPath($ScriptDir)
# The script's own path, absolute, for the Startup launcher to point back at.
$ScriptFile = if ($PSCommandPath) { [System.IO.Path]::GetFullPath($PSCommandPath) } else { Join-Path $ScriptDir "cam-host.ps1" }

# The state home. Not derived from the script's location: a repo-relative state home is how a public package
# ends up with a 21 MB binary, an API password and frames of a person in its working tree.
$StateDir = if ($StateDir) { [System.IO.Path]::GetFullPath($StateDir) } else { Join-Path $env:USERPROFILE ".pi\agent\cam" }
$Bin      = Join-Path $StateDir "go2rtc.exe"
$Config   = Join-Path $StateDir "go2rtc.yaml"
$Log      = Join-Path $StateDir "cam-host.log"
$Frames   = if ($FramesDir) { [System.IO.Path]::GetFullPath($FramesDir) } else { Join-Path $StateDir "frames" }
$Legacy   = if ($LegacyRepo) { [System.IO.Path]::GetFullPath($LegacyRepo) } else { "" }
$Url      = "http://127.0.0.1:$Port"

# Defined BEFORE it is used. A PowerShell function definition only takes effect when execution reaches that
# line, so calling Write-Line above it dies with "The term 'Write-Line' is not recognized". That was the
# second fault in this script, hiding behind the repo-root throw: every command aborted at the first
# Write-Line the moment the root guard stopped throwing.
function Write-Line([string]$text) { Write-Host $text }

Write-Line "script:  $ScriptDir"
Write-Line "state:   $StateDir"
Write-Line "config:  $Config"

if (!(Test-Path $StateDir)) { New-Item -ItemType Directory -Path $StateDir -Force | Out-Null }
if (!(Test-Path $Frames)) { New-Item -ItemType Directory -Path $Frames -Force | Out-Null }

function Find-Ffmpeg {
    if ($FfmpegExe -and (Test-Path $FfmpegExe)) { return $FfmpegExe }
    $cmd = Get-Command ffmpeg -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    throw "ffmpeg.exe not found on PATH. Pass -FfmpegExe C:\path\to\ffmpeg.exe (go2rtc does not bundle ffmpeg)."
}

# Every ffmpeg call goes through here: stderr is where ffmpeg talks, and it must not be allowed to
# become a terminating error.
function Invoke-Native([string]$ff, [string[]]$ffArgs) {
    $prev = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try { (& $ff @ffArgs 2>&1 | Out-String) } finally { $ErrorActionPreference = $prev }
}

function Test-Dshow([string]$ff) {
    $out = Invoke-Native $ff @("-hide_banner","-devices")
    if ($out -notmatch "dshow") { throw "this ffmpeg build has no dshow input: $ff" }
    return $out
}

function Get-DshowDevices([string]$ff) {
    # -list_devices true is the real dshow enumeration. "-f dshow -i dummy" is not a dshow input string
    # and only ever produced "Malformed dshow input string".
    $raw = Invoke-Native $ff @("-hide_banner","-f","dshow","-list_devices","true","-i","dummy")

    $videos = @(); $audios = @(); $section = "v"
    # ffmpeg prints device names between double quotes - which ones depends on the build and the console
    # codepage (ASCII 0x22, or U+201C/U+201D). Built from codepoints so this file stays ASCII-only and
    # no quote character ever has to be typed into a quoting context that would mangle it.
    $q1 = [string][char]0x22 + [string][char]0x201C + [string][char]0x201D
    $q2 = [string][char]0x22 + [string][char]0x201C + [string][char]0x201D
    $pair   = "[$q1](.+?)[$q2]"
    $paired = "[$q1](.+?)[$q2]\s*\((video|audio)\)"
    foreach ($line in ($raw -split "`r?`n")) {
        if ($line -match "DirectShow audio devices") { $section = "a"; continue }
        if ($line -match "DirectShow video devices") { $section = "v"; continue }
        if ($line -match "Alternative name|alternative") { continue }
        # ffmpeg also lists the long @device_pnp_\... and @device_sw_\... identifiers exactly like devices,
        # so they were being collected as cameras. They are identifiers, not names you can pass to go2rtc.
        if ($line -match '@device_') { continue }
        if ($line -match $paired) {
            if ($Matches[2] -eq "video") { $videos += $Matches[1] } else { $audios += $Matches[1] }
            continue
        }
        if ($line -match $pair) {
            if ($section -eq "v") { $videos += $Matches[1] } else { $audios += $Matches[1] }
        }
    }
    # Keep the real names in the first column, park the identifiers in raw for debugging.
    $videos = @($videos | Where-Object { $_ -notmatch '@device_' })
    return @{ videos = $videos; audios = $audios; raw = $raw }
}

function Test-Virtual([string]$name) {
    # A virtual camera is not a camera. VCam, OBS Virtual Camera, and the Meta Quest headsets all show up
    # as dshow video sources and all of them will happily start a stream that never produces a frame.
    return $name -match "Virtual|VCam|Quest|Emulator|VirtualInput"
}

function Get-DeviceModes([string]$ff, [string]$Device) {
    # -list_options prints one line per (media type, size): pixel_format=... for a raw format, vcodec=...
    # for a compressed one, each with its own min and max fps. The SAME size can appear twice with
    # different fps ceilings, so any judgement about a mode has to include the fps, not just the resolution.
    # -list_options prints one line per (media type, size RANGE): pixel_format= for a raw format, vcodec= for a
    # compressed one, and each line carries a min AND a max (size, fps). A range is two claims, not one: the
    # camera does its SMALLEST size at the LOW fps and its BIGGEST size at the HIGH fps. Reading only the min
    # side - which is what this function did until 2026-11-30 - paired the smallest size with the biggest fps and
    # so invented a mode that does not exist, and -Resolution auto then picked 320x240@30 off a camera that does
    # 1920x1080@30. Both endpoints are added; a build that lists one line per size (min == max) dedups to one
    # entry and is unaffected.
    $raw = Invoke-Native $ff @("-hide_banner","-f","dshow","-list_options","true","-i","video=$Device")
    $modes = [System.Collections.Generic.List[object]]::new()
    $rx = "(pixel_format|vcodec)=([A-Za-z0-9_]+)\s+min s=(\d+x\d+) fps=(\d+) max s=(\d+x\d+) fps=(\d+)"
    foreach ($m in [regex]::Matches($raw, $rx)) {
        $fmt = $m.Groups[2].Value
        # Two sortable facts precomputed, so every choice below is a plain Sort-Object on property names: the
        # pixel count, and compressed(1)/raw(0) - see $COMPRESSED_MODES. Sorting on inline script blocks is the
        # form PowerShell is easiest to mis-parse, and a mode list is not where to find that out.
        $comp = [int]($COMPRESSED_MODES -contains $fmt)
        for ($e = 3; $e -le 5; $e += 2) {
            $size = $m.Groups[$e].Value
            $wh   = $size -split "x"
            $px   = [int]$wh[0]
            $py   = [int]$wh[1]
            $modes.Add([pscustomobject]@{ fmt = $fmt; size = $size; maxfps = [int]$m.Groups[$e + 1].Value; px = ($px * $py); comp = $comp })
        }
    }
    # One entry per (format, size), carrying the best fps that size was ever claimed at.
    return @($modes | Group-Object { "$($_.fmt)|$($_.size)" } | ForEach-Object { ($_.Group | Sort-Object maxfps -Descending)[0] })
}

function Get-SizeArea([string]$size) {
    $p = $size -split "x"
    return ([int]$p[0] * [int]$p[1])
}

# The compressed half of a mode list. A compressed mode is what frame.jpeg can serve without transcoding, so
# when a size appears twice (a C920 lists 1920x1080 as raw at 5 fps AND as MJPG at 30 fps) the compressed one is
# the one to take.
#
# Whitelist, not blacklist, and the default is RAW. A blacklist of raw names is what this used to be, and it was
# wrong on the first real camera: dshow names its raw formats YUY2/UYVY/D8 and its compressed one MJPG, and none
# of those names were on the list - so YUY2 counted as "compressed" and -Resolution auto preferred a raw mode it
# could not snapshot. An unknown format is assumed raw, because the cost of that guess is picking a smaller mode
# that WORKS, and the cost of the other guess is a stream that starts and then has no frame to give.
$COMPRESSED_MODES = @("mjpeg","mjpg","motion jpeg","jpeg","jpg","h264","avc1","x264","hevc","h265","x265","mpeg4","mp42","xvid","mpeg2video","wmv1","wmv2","wmv3","vc1","vp8","vp9","av1")

function Resolve-Resolution([string]$ff, [string]$Device) {
    # -Resolution auto (the default) picks the biggest mode this camera ACTUALLY offers, up to -MaxResolution.
    # FullHD is the ceiling rather than "the largest number on the list" on purpose: the consumer of these
    # frames is a vision model's context, and 4032x3024 of ceiling is more pixels of desk than anyone asked
    # for. -MaxResolution moves the ceiling; -Resolution 1280x720 pins the choice to exactly that.
    #
    # A pinned size is honoured here too, even though Install only calls this for "auto": a function named
    # Resolve-Resolution that overwrites an explicit -Resolution when something else calls it is a trap waiting
    # for the next caller (and -Cmd Capture calls it).
    if ($Resolution -and $Resolution.ToLower() -ne "auto") {
        Write-Line "resolution pinned to $Resolution - this function only decides for -Resolution auto"
        return
    }
    $modes = Get-DeviceModes $ff $Device
    if ($modes.Count -eq 0) {
        Write-Line "resolution auto: this ffmpeg listed no modes for '$Device' - falling back to 1280x720, unverifiable"
        $script:Resolution = "1280x720"
        return
    }
    $cap = 0
    if ($MaxResolution -match "^\d+x\d+$") { $cap = Get-SizeArea $MaxResolution }
    $under = @($modes | Where-Object { $cap -eq 0 -or $_.px -le $cap })
    if ($under.Count -eq 0) {
        # A camera offering nothing at or under the ceiling: take the SMALLEST thing it has rather than the
        # biggest, and say which one it was.
        $under = @($modes | Sort-Object px | Select-Object -First 1)
        Write-Line "resolution auto: nothing at or under $MaxResolution - using the smallest mode it offers instead"
    }
    $fits = @($under | Where-Object { $_.maxfps -ge [int]$Framerate })
    if ($fits.Count -eq 0) {
        # Nothing under the ceiling can hold the requested fps. Prefer a COMPRESSED mode even if it is the
        # smaller one: frame.jpeg needs MJPEG in the stream (docs/cam.md fault 4), so a raw 1920x1080 at 5 fps
        # is a config that starts, streams, and then has nothing to snapshot. A raw-only camera is not left
        # with nothing - if there is no compressed mode anywhere, the biggest mode of any kind is used.
        $comps = @($under | Where-Object { $_.comp -eq 1 })
        $pool  = if ($comps.Count -gt 0) { $comps } else { $under }
        $best = $pool | Sort-Object px, maxfps -Descending | Select-Object -First 1
        Write-Line "resolution auto: no mode at or under $MaxResolution does $Framerate fps - taking $($best.size) ($($best.fmt), up to $($best.maxfps) fps) and lowering -Framerate to $($best.maxfps)"
        $script:Resolution = $best.size
        $script:Framerate = [string]$best.maxfps
        return
    }
    # Compressed first, then pixel count, then fps. A 1080p RAW mode is not a better snapshot than a 720p MJPEG
    # one: it costs several times the bandwidth, needs transcoding before frame.jpeg can serve it, and on a
    # C920 it only exists at 5 fps to begin with. `comp` is what makes that order a sort instead of a debate.
    $pick = $fits | Sort-Object comp, px, maxfps -Descending | Select-Object -First 1
    $script:Resolution = $pick.size
    $script:Framerate = [string]$Framerate
    $bigger = @($modes | Where-Object { $_.px -gt $pick.px } | ForEach-Object { "$($_.size) ($($_.fmt), up to $($_.maxfps) fps)" } | Sort-Object -Unique)
    Write-Line "resolution auto -> $($pick.size) at $Framerate fps ($($pick.fmt))"
    Write-Line "  ceiling $MaxResolution - raise -MaxResolution to go past it, or pin it with -Resolution <size>"
    if ($bigger.Count -gt 0) { Write-Line "  bigger modes this camera offers, not used: $($bigger -join ', ')" }
}

function Test-DeviceMode([string]$ff, [string]$Device, [string]$Resolution, [string]$Framerate) {
    $uniq = Get-DeviceModes $ff $Device
    if ($uniq.Count -eq 0) {
        Write-Line "mode check: this ffmpeg listed no modes for '$Device' - the requested -Resolution is unverifiable"
        return
    }
    $atSize = @($uniq | Where-Object { $_.size -eq $Resolution })
    if ($atSize.Count -eq 0) {
        $have = ($uniq | ForEach-Object { $_.size } | Sort-Object -Unique) -join ", "
        throw "the camera does not offer $Resolution. It offers: $have. Pick a -Resolution from that list (-Cmd Devices prints them with their fps ceilings)."
    }
    $fits = @($atSize | Where-Object { $_.maxfps -ge [int]$Framerate })
    if ($fits.Count -eq 0) {
        $best = ($atSize | Measure-Object -Property maxfps -Maximum).Maximum
        $what = ($atSize | ForEach-Object { "$($_.fmt) up to $($_.maxfps)fps" } | Sort-Object -Unique) -join ", "
        throw "the camera does not do $Resolution at $Framerate fps - at that size it offers $what. Drop -Framerate to $best or less, or pick another -Resolution."
    }
    Write-Line ("mode OK for $Device : " + (($fits | ForEach-Object { "$($_.fmt) at $Resolution, up to $($_.maxfps)fps" } | Sort-Object -Unique) -join " | "))
}

function Write-Config() {
    $ff = Find-Ffmpeg
    Test-Dshow $ff | Out-Null

    # A placeholder from a README is not a camera name. Refuse instead of writing a stream that can
    # never start (that is exactly what the first run wrote).
    if ($Device -and ($Device -match "[<>]")) {
        throw "-Device is a placeholder, not a camera name. Run -Cmd Devices and pass the name it prints, verbatim and in quotes."
    }

    if ([string]::IsNullOrWhiteSpace($Device)) {
        $devs = Get-DshowDevices $ff
        if ($devs.videos.Count -eq 0) { throw "no dshow video devices found. Run: -Cmd Devices" }
        # Auto-pick must not grab a virtual camera: the first entry on this host is "VCam Camera".
        $real = @($devs.videos | Where-Object { !(Test-Virtual $_) })
        if ($real.Count -eq 0) {
            throw "every dshow video device found is virtual (VCam / OBS Virtual Camera / Meta Quest). Pass -Device explicitly with the real webcam name."
        }
        $script:Device = $real[0]
        Write-Line "auto-detected device: $script:Device"
        if ($real.Count -gt 1) {
            Write-Line "other real cameras found (pass -Device to pick one):"
            foreach ($v in $real) { Write-Line "  - $v" }
        }
        $virtual = @($devs.videos | Where-Object { Test-Virtual $_ })
        if ($virtual.Count -gt 0) { Write-Line "ignored as not a physical camera: $($virtual -join ', ')" }
    }

    # pixel_format is not a dshow option - measured on this host: "Error setting option pixel_format to
    # value mjpeg" then "Error opening input: Invalid argument". ffmpeg chooses the media type itself from
    # the size and fps that were asked for.
    if ($PixelFormat) {
        throw "-PixelFormat is not a dshow option; ffmpeg rejects it with 'Error setting option pixel_format'. The media type is picked by size+fps - 1280x720@30 on the C920 resolves to vcodec=mjpeg on its own - and '#video=mjpeg' on the source line is what puts MJPEG in the stream for frame.jpeg."
    }

    # "auto" is resolved against the device's real mode list FIRST, and the resolved value then goes through
    # the same verification an explicit one gets. Two rules for one choice is how a config gets written for a
    # mode the camera cannot do.
    if ($Resolution.ToLower() -eq "auto") { Resolve-Resolution $ff $Device }

    # Verify the mode BEFORE writing a config for it. A producer that can never start is indistinguishable
    # from a wrong device name from the outside, and that is how the 1280x720@30 entry sat there for four
    # runs being blamed on the camera.
    Test-DeviceMode $ff $Device $Resolution $Framerate

    # Bare, percent-encoded device name: go2rtc url.ParseQuery's this string and then builds -i "video=NAME"
    # itself. Quotes here land INSIDE the name; raw spaces are not safe in a URL query value.
    $qu = { param($v) [System.Uri]::EscapeDataString($v) }
    $src = "ffmpeg:device?video=" + (& $qu $Device) + "&video_size=$Resolution&framerate=$Framerate"
    if ($AudioDevice) { $src += "&audio=" + (& $qu $AudioDevice) }
    # Canonical go2rtc form (its own device README): the consumer spec hangs off the SAME source line.
    $src += "#video=mjpeg"

    # API credentials. Order: explicit -ApiUser/-ApiPass > whatever the config already had > none. The middle
    # step matters: re-running Install regenerates the whole YAML, and a version that forgot to carry the
    # credentials would quietly turn a locked camera into an open one.
    $old = Read-YamlCreds
    $au = $ApiUser; $ap = $ApiPass; $gen = $false; $carry = $false
    if ([string]::IsNullOrWhiteSpace($au) -and $old) { $au = $old.user; $ap = $old.pass; $carry = $true }
    if ([string]::IsNullOrWhiteSpace($au)) { $au = ""; $ap = "" }
    elseif ([string]::IsNullOrWhiteSpace($ap)) { $ap = New-ApiPassword; $gen = $true }

    # YAML single quotes for anything that can hold a backslash or a quote - see the trap list above.
    $qy = { param($v) "'" + ($v -replace "'", "''") + "'" }

    $yaml  = "# go2rtc webcam service - generated by tools\cam-host.ps1 (HumbelPi) on $(Get-Date -Format 'yyyy-MM-dd HH:mm')`r`n"
    $yaml += "# Edit with the WebUI or re-run the script; PATCH /api/config rewrites this file live.`r`n"
    $yaml += "# This file holds api.password. It lives in the state home, outside every repo, and it is never`r`n"
    $yaml += "# committed, never pasted into a doc, and never printed by anything but -Cmd Status on this machine.`r`n"
    $yaml += "api:`r`n"
    $yaml += "  listen: `"$Listen`"   # 0.0.0.0 so the WSL/Hyper-V adapter and every sandbox can reach it`r`n"
    if ($au) {
        $yaml += "  username: " + (& $qy $au) + "`r`n"
        $yaml += "  password: " + (& $qy $ap) + "`r`n"
        $yaml += "  # go2rtc applies this only to NON-loopback callers (internal/api/api.go: isLoopback exempts 127.* and [::1],`r`n"
        $yaml += "  # and the unix socket). That is the half that matters here: the docker/Hyper-V bridge and the LAN. Add`r`n"
        $yaml += "  # 'local_auth: true' if you ever want your own 127.0.0.1 requests gated too.`r`n"
    } else {
        $yaml += "  # no username/password -> any sandbox and any device on the LAN can pull frames from this camera`r`n"
    }
    $yaml += "ffmpeg:`r`n"
    $yaml += "  exec: " + (& $qy $ff) + "`r`n"
    $yaml += "streams:`r`n"
    $yaml += "  # video_size and framerate must be modes your camera actually offers - check -Cmd Devices`r`n"
    $yaml += "  ${Stream}:`r`n"
    $yaml += "    - " + (& $qy $src) + "   # bare percent-encoded name, no quotes: go2rtc adds the -i quotes and turns video_size/framerate into CLI flags`r`n"
    $yaml += "    # the #video=mjpeg on that line is the consumer that puts MJPEG in the stream - frame.jpeg needs it`r`n"
    $yaml += "`r`n"
    # Per-monitor screen streams (screen-1 through screen-4). Each exec's a PowerShell script that
    # auto-detects the monitor layout (from the gdigrab full-desktop bounding box) and captures the
    # specific monitor via gdigrab with the correct offset and video_size. The --cache param shares
    # the detection result across streams so only the first startup probes the desktop.
    $captureCmd = Join-Path $ScriptDir "capture-screen.ps1"
    for ($i = 1; $i -le 4; $i++) {
        $yaml += "  # screen-" + $i + ": monitor " + $i + " (detected at runtime: gdigrab offset_x/offset_y/video_size)`r`n"
        $yaml += "  screen-" + $i + ":`r`n"
        $psLine = "exec:`"powershell`" -NoProfile -File `"$captureCmd`" -Monitor " + $i + " -Cache `"$StateDir\screen-layout.json`" #video=mjpeg"
        $yaml += "    - " + (& $qy $psLine) + "`r`n"
    }
    $yaml += "`r`n"
    $yaml += "# rtsp stays on loopback: media is served over HTTP on the api port.`r`n"
    $yaml += "rtsp:`r`n"
    $yaml += "  listen: `"127.0.0.1:8554`"`r`n"

    Set-Content -Path $Config -Value $yaml -Encoding ASCII
    Write-Line "wrote $Config"
    if ($au) {
        if ($carry) { Write-Line "  api auth ON: username '$au' carried over from the config that was already there (Install regenerates the YAML; it must not quietly drop the gate)" }
        elseif ($gen) { Write-Line "  api auth ON: username '$au', generated password '$ap' - it is in $Config, and this is the only time it is printed. Use it in a browser at $Url" }
        else { Write-Line "  api auth ON: username '$au' (password as given; it is stored in $Config)" }
    } else {
        Write-Line "  api auth OFF: any sandbox or LAN device can watch this camera. Re-run with -ApiUser <name> [-ApiPass <pass>]"
    }
}

# Credentials, read back out of the YAML this script wrote. go2rtc's auth is narrower than it looks
# (internal/api/api.go, v1.9.15): middlewareAuth only runs when the remote address is NOT loopback -
# 127.*, [::1] and the unix socket are exempt unless local_auth: true. So an api.password does not lock the
# machine's own loopback; it locks the docker/Hyper-V bridge and the LAN, which is exactly the half a webcam
# aimed at a bed needs locked. Requests from here are loopback, so they work with or without the header -
# send it anyway, because "works from my shell" is not proof that the sandbox can still reach it.
function Read-YamlCreds() {
    if (!(Test-Path $Config)) { return $null }
    $txt = Get-Content $Config -Raw
    # The api block only: a username: living under some other module must not be mistaken for the API gate.
    $block = $null
    if ($txt -match "(?ms)^api:\r?\n(.*?)(?=^\S)") { $block = $Matches[1] } else { return $null }
    $u = if ($block -match "(?m)^\s+username:\s*'([^']*)'") { $Matches[1] } elseif ($block -match '(?m)^\s+username:\s*"([^"]*)"') { $Matches[1] } else { "" }
    $p = if ($block -match "(?m)^\s+password:\s*'([^']*)'") { $Matches[1] } elseif ($block -match '(?m)^\s+password:\s*"([^"]*)"') { $Matches[1] } else { "" }
    if ([string]::IsNullOrWhiteSpace($u)) { return $null }
    return @{ user = $u; pass = $p }
}

function New-ApiPassword() {
    # Not GUID-derived: a password someone will type into a browser should have no ambiguous characters in it.
    $alpha = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789"
    $bytes = New-Object byte[] 24
    [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    -join ($bytes | ForEach-Object { $alpha[[int]($_ % $alpha.Length)] })
}

function Get-AuthHeader() {
    if ($script:AuthHeader -ne $null) { return $script:AuthHeader }
    $c = Read-YamlCreds
    if (!$c) { $script:AuthHeader = @{}; return $script:AuthHeader }
    $pair = "$($c.user):$($c.pass)"
    $script:AuthHeader = @{ Authorization = "Basic " + [Convert]::ToBase64String([Text.Encoding]::ASCII.GetBytes($pair)) }
    return $script:AuthHeader
}

# One place that knows about auth. A splat, because "-Headers $null" is its own class of fun.
function Invoke-Api([string]$path, [int]$TimeoutSec = 6, [string]$Method = "GET", [string]$OutFile = "") {
    $p = @{ Uri = "$Url$path"; UseBasicParsing = $true; TimeoutSec = $TimeoutSec; Method = $Method }
    if ($OutFile) { $p["OutFile"] = $OutFile }
    $h = Get-AuthHeader
    if ($h.Count -gt 0) { $p["Headers"] = $h }
    return Invoke-WebRequest @p
}

function Get-Json([string]$path, [int]$TimeoutSec = 4) {
    try {
        $r = Invoke-Api -Path $path -TimeoutSec $TimeoutSec
        $text = if ($r.Content -is [byte[]]) { [System.Text.Encoding]::UTF8.GetString($r.Content) } else { $r.Content }
        return ($text | ConvertFrom-Json)
    } catch { return $null }
}

# /api/config answers YAML, not JSON. Running it through Get-Json means ConvertFrom-Json throws, the catch
# returns $null, and Status used to shout "the YAML did not PARSE" at a service that was streaming fine.
# Text in, text out.
function Get-Text([string]$path, [int]$TimeoutSec = 6) {
    try {
        $r = Invoke-Api -Path $path -TimeoutSec $TimeoutSec
        if ($r.Content -is [byte[]]) { return [System.Text.Encoding]::UTF8.GetString($r.Content) }
        return $r.Content
    } catch { return "" }
}

# The cheap question "is anything listening" is a TCP handshake, not an HTTP request. Measured on this host:
# a FAILED Invoke-WebRequest costs about 2 seconds in PowerShell 5.1 (12 ms when it succeeds), and the start
# wait loop used to call it 21 times - which is where the "Install takes four minutes" impression came from.
function Test-Port([int]$BudgetMs = 500) {
    $c = New-Object System.Net.Sockets.TcpClient
    try {
        $ar = $c.BeginConnect("127.0.0.1", $Port, $null, $null)
        if ($ar.AsyncWaitHandle.WaitOne($BudgetMs)) { $c.EndConnect($ar); return $true }
        return $false
    } catch { return $false } finally { $c.Close() }
}

function Test-Up() { return $null -ne (Get-Json "/api") }

# Two one-time migrations, both run by Start (and Install, before it reads anything).
#
# (1) .pi\tools\ -> the state home. The binaries/config/logs moved out of <repo>\.pi\tools\ on 2026-11-29
# because pi warns on startup about a project .pi/tools/ directory ("custom tools have been merged into
# extensions"): it warns for any tools/ holding anything except fd/rg, and it blocks startup on a keypress.
# The old directory only goes away while nothing holds its files - Windows keeps an open handle on
# cam-host.log for the life of the go2rtc process, and an open file blocks the move. So this runs after a
# Stop (and opportunistically on Start), and it names the fix instead of failing silently.
#
# (2) <LegacyRepo>\.pi\vendor\ -> the state home: the 2026-11-29 move of the whole feature out of the project
# that invented it. Pass -LegacyRepo <that repo> once on a machine that still has it. It is a parameter and
# not a constant for two reasons: this package gets installed on machines that are not this one, and this file
# is published in public where a personal absolute path is a leak (see tools/secret-scan.js).
function Clear-LegacyToolsDir() {
    if (!$Legacy) { return }
    $legacy = Join-Path $Legacy ".pi\tools"
    if (!(Test-Path $legacy)) { return }
    try {
        Get-ChildItem -Path $legacy -Force | ForEach-Object { Move-Item -Path $_.FullName -Destination $StateDir -Force }
        Remove-Item -Path $legacy -Force
        Write-Line "migrated $legacy -> $StateDir (pi's startup warning is gone)"
    } catch {
        Write-Line "LEGACY $legacy still present: $($_.Exception.Message)"
        Write-Line "go2rtc is holding its log handles: run -Cmd Stop, then -Cmd Start."
    }
}

function Clear-LegacyVendor() {
    if (!$Legacy) { return }
    $legacy = Join-Path $Legacy ".pi\vendor"
    if (!(Test-Path $legacy)) { Write-Line "no legacy vendor dir at $legacy - nothing to migrate"; return }
    # Named, not globbed: "move the webcam service's files" must not sweep whatever else that folder grew.
    $names = @("go2rtc.exe","go2rtc.yaml","go2rtc_win64.zip","cam-host.log","cam-host.log.err","cam-empty.in")
    $moved = @()
    try {
        foreach ($n in $names) {
            $src = Join-Path $legacy $n
            if (!(Test-Path $src)) { continue }
            Move-Item -Path $src -Destination $StateDir -Force
            $moved += "$n ($((Get-Item (Join-Path $StateDir $n)).Length) bytes)"
        }
        if ($moved.Count -eq 0) { Write-Line "legacy $legacy holds none of: $($names -join ', ')"; return }
        Write-Line "LEGACY migrated $legacy -> $StateDir`:"
        foreach ($m in $moved) { Write-Line "  $m" }
        $left = @(Get-ChildItem -Path $legacy -Force -ErrorAction SilentlyContinue | ForEach-Object { $_.Name })
        if ($left.Count -gt 0) { Write-Line "  left behind in $legacy (not this feature's): $($left -join ', ')" }
    } catch {
        Write-Line "LEGACY $legacy still present: $($_.Exception.Message)"
        Write-Line "same rule as the log handles: run -Cmd Stop first, then -Cmd Install -LegacyRepo $Legacy"
    }
}

# $Forced exists because Install has to ALWAYS come back. Start-Host had no parameter block, so the
# "Start-Host -Background" that Install called was taken as unknown extra args and the decision fell to the
# script-level -Background switch, which Install never passes: the first real Install run started go2rtc IN
# THE WINDOW and hung the caller until the process was killed.
function Start-Host([switch]$Forced) {
    Clear-LegacyVendor
    Clear-LegacyToolsDir
    if (Test-Up) { Write-Line "cam host already up on $Url"; return }
    if (!(Test-Path $Bin)) { throw "go2rtc.exe missing. Run: -Cmd Install" }
    # go2rtc takes -c/--config <path>. -daemon is refused on Windows, so background means a hidden
    # Start-Process with the log redirected (Start-Process will not overwrite: clear the old log first).
    foreach ($f in @($Log, "$Log.err")) { if (Test-Path $f) { Remove-Item $f -Force } }
    if ($Forced -or $Background) {
        # Splatted, not backtick-continued: a backtick at end of line survives copy-paste badly (a
        # trailing space after it turns the continuation into a syntax error).
        # ALL THREE handles are redirected. A detached child that inherits the caller's stdout/stderr keeps
        # the caller's pipe open: from a shell (or from an agent running this over a pipe) the command then
        # looks like it hung for its entire timeout, when in fact the service started fine in a second and
        # the parent was just waiting for a handle the child refused to close. NUL for stdin, files for the
        # rest, and nothing is inherited.
        # NUL does not work here: Start-Process resolves it against the working directory ("I:\AI\PiChat\NUL")
        # and fails with a FileNotFoundException. An empty file in the vendor dir is boring and works.
        $null = New-Item -ItemType File -Path (Join-Path $StateDir "cam-empty.in") -Force
        $sp = @{ FilePath = $Bin; ArgumentList = "-c `"$Config`""; WorkingDirectory = $StateDir; WindowStyle = "Hidden"; RedirectStandardInput = (Join-Path $StateDir "cam-empty.in"); RedirectStandardOutput = $Log; RedirectStandardError = "$Log.err" }
        Start-Process @sp
    } else {
        Write-Line "starting in this window (Ctrl+C stops it):"
        & $Bin -c $Config
        return
    }
    for ($i = 0; $i -lt 30; $i++) { Start-Sleep -Milliseconds 300; if (Test-Port 300) { break } }
    if (Test-Up) { Write-Line "cam host up on $Url (log: $Log)"; return }
    # A service that died on its way up is not a mystery - the reason is in the log it just wrote. Print it
    # instead of "not answering yet - check the log", which just moves the work to the reader.
    Write-Line "cam host did NOT answer on $Url (port listening: $(Test-Port)) - last lines of the log:"
    foreach ($f in @($Log, "$Log.err")) {
        if (Test-Path $f) { Get-Content $f -Tail 12 | ForEach-Object { Write-Line "  $_" } }
    }
    $p = @(Get-Process | Where-Object { $_.ProcessName -match "go2rtc" } -ErrorAction SilentlyContinue)
    if ($p.Count -gt 0) { Write-Line "  go2rtc process(es) running: $(($p | ForEach-Object { $_.Id }) -join ', ') - if two are listed, one is holding $Port and the new one could not bind it" }
}

function Stop-Host() {
    # /api/exit is POST-only and needs a code (a GET answers 400 "Code must be in the range [0, 125]").
    # Measured 2026-11-28: go2rtc does not ANSWER that POST - it closes the connection mid-request and
    # Invoke-WebRequest reports "The underlying connection was closed". So the POST is a request to shut
    # down, and the proof of shutdown is the port going quiet, not the verb returning 200.
    if (Test-Port 800) {
        try { Invoke-Api -Path "/api/exit?code=0" -Method Post -TimeoutSec 5 | Out-Null } catch {}
        for ($i = 0; $i -lt 20; $i++) { if (!(Test-Port 300)) { break }; Start-Sleep -Milliseconds 300 }
        if (!(Test-Port)) { Write-Line "cam host stopped ($Url is quiet)"; return }
        Write-Line "POST /api/exit left $Url listening - killing the process instead"
    }
    $procs = @(Get-Process | Where-Object { $_.ProcessName -match "go2rtc" } -ErrorAction SilentlyContinue)
    if ($procs.Count -gt 0) {
        $procs | Stop-Process -Force
        for ($i = 0; $i -lt 20; $i++) { if (!(Test-Port 300)) { break }; Start-Sleep -Milliseconds 300 }
        $quiet = if (Test-Port) { "NO - still listening" } else { "yes" }
        Write-Line "killed go2rtc process(es): $(($procs | ForEach-Object { $_.Id }) -join ', ')  (port quiet: $quiet)"
    } else { Write-Line "nothing to stop ($Url is quiet and no go2rtc process)" }
    # Handles are closed now - this is the moment a legacy directory can actually be removed.
    Clear-LegacyVendor
    Clear-LegacyToolsDir
}

function Get-SourceLine() {
    # Where the capture size is actually written: the running service's producer URL if it is up, otherwise the
    # YAML on disk (which is what the NEXT start reads). Reading the running one matters - a service started
    # from an old config is serving sizes the file no longer says.
    if (Test-Up) {
        $s = Get-Json "/api/streams?src=$Stream"
        if ($s) {
            foreach ($p in $s.PSObject.Properties) {
                foreach ($pr in @($p.Value.producers)) {
                    if ($pr -and $pr.url) { return [string]$pr.url }
                }
            }
        }
    }
    if (Test-Path $Config) {
        $m = [regex]::Match((Get-Content $Config -Raw), "ffmpeg:device\?[^\r\n]*")
        if ($m.Success) { return $m.Value }
    }
    return ""
}

function Show-CaptureHint([string]$ProdUrl) {
    # Is this camera capturing everything it can? The source line carries video_size, ffmpeg's mode list
    # carries what the device offers, and comparing the two turns "the picture looks soft" into a command to
    # run. A hint only: it never edits a config by itself, and a camera that cannot do better is told out
    # loud too - "nothing bigger in its mode list" is the answer a guess would have got wrong.
    $m = [regex]::Match($ProdUrl, "video_size=(\d+x\d+)")
    $dm = [regex]::Match($ProdUrl, "video=([^&]+)")
    if (!$m.Success -or !$dm.Success) { return }
    $cur = $m.Groups[1].Value
    $dev = [Uri]::UnescapeDataString($dm.Groups[1].Value)
    $ff = $null
    try { $ff = Find-Ffmpeg } catch { return }
    # The SAME ceiling Install respects. Hardcoding 1920x1080 here meant a machine that raised -MaxResolution
    # was still told "no bigger mode at or under 1920x1080, this is its FullHD end" about a camera that had a
    # bigger mode - a hint that argues with the setting the user just changed.
    $capTxt = if ($MaxResolution -match "^\d+x\d+$") { $MaxResolution } else { "1920x1080" }
    $cap = Get-SizeArea $capTxt
    $better = @((Get-DeviceModes $ff $dev) | Where-Object { $_.px -gt (Get-SizeArea $cur) -and $_.px -le $cap } | ForEach-Object { "$($_.size) ($($_.fmt), up to $($_.maxfps) fps)" } | Sort-Object -Unique)
    if ($better.Count -eq 0) {
        Write-Line "  capture $cur - no bigger mode at or under $capTxt in this camera's list, so this is its ceiling"
        return
    }
    Write-Line "  capture $cur, but the camera also offers: $($better -join ', ')"
    Write-Line "                    -Cmd Install (default -Resolution auto, ceiling -MaxResolution $capTxt) takes the biggest mode it has; -Resolution 1280x720 pins it back"
}

function Show-Capture() {
    # -Cmd Capture: the two questions a snapshot cannot answer - what this camera CAN do, and what this install
    # IS asking of it. Reads everything, writes nothing, does not touch a running service. Resolve-Resolution is
    # called here only to print the choice Install would make; it sets script variables and stops there.
    $ff = Find-Ffmpeg
    $dev = $Device
    if ([string]::IsNullOrWhiteSpace($dev)) {
        $d = Get-DshowDevices $ff
        $dev = @($d.videos | Where-Object { !(Test-Virtual $_) }) | Select-Object -First 1
        if (!$dev) { Write-Line "no physical dshow video device to ask - run -Cmd Devices"; return }
        Write-Line "device auto-detected: `"$dev`"  (-Device `"name`" pins it)"
    }
    $modes = @(Get-DeviceModes $ff $dev)
    if ($modes.Count -eq 0) { Write-Line "this ffmpeg listed no modes for `"$dev`" - it cannot answer the question"; return }
    Write-Line "modes `"$dev`" offers (size -> format, fps ceiling):"
    foreach ($g in ($modes | Group-Object size | Sort-Object { Get-SizeArea $_.Name } -Descending)) {
        $what = (($g.Group | ForEach-Object { "$($_.fmt) up to $($_.maxfps) fps" } | Sort-Object -Unique) -join "; ")
        Write-Line ("  {0,-11} {1}" -f $g.Name, $what)
    }
    $line = Get-SourceLine
    $m = [regex]::Match($line, "video_size=(\d+x\d+)")
    if (!$m.Success) {
        Write-Line "no video_size in the running source line or in $Config - this stream is not an ffmpeg:device source (a screen stream, or no install yet)"
    } else {
        $fm = [regex]::Match($line, "framerate=(\d+)")
        $at = if ($fm.Success) { " at $($fm.Groups[1].Value) fps" } else { "" }
        $from = if (Test-Up) { "the running service" } else { "the YAML on disk" }
        Write-Line "this install captures $($m.Groups[1].Value)$at  (read from $from)"
        Show-CaptureHint $line
    }
    Write-Line ""
    Write-Line "what -Resolution auto (the Install default) would choose for this camera:"
    # Capture always answers the auto question, whatever this run pinned - that is the whole point of asking it.
    $script:Resolution = "auto"
    Resolve-Resolution $ff $dev
    Write-Line "  nothing was written here - Resolve-Resolution decides, -Cmd Install is what writes"
}

function Show-Status() {
    $j = Get-Json "/api"
    if (!$j) { Write-Line "cam host DOWN on $Url"; return }
    Write-Line "cam host UP  version=$($j.version)  listen=$Listen  config=$Config"
    $cfg = Get-Text "/api/config"
    if ($cfg -notmatch "streams:") {
        Write-Line "  /api/config does not echo a streams: block - the YAML did not parse, or this instance read another file."
        Write-Line "  compare the config path above with $Config; if they differ: -Cmd Stop, then -Cmd Install, then -Cmd Start -Background"
    } else {
        Write-Line "  config parsed and served (streams: block present in what /api/config echoes back)"
    }
    $s = Get-Json "/api/streams"
    if ($s) {
        # go2rtc answers an ARRAY of stream names, or a map when asked about one stream. Handle both, and
        # never print an empty "stream " line - that is how a broken run looks normal.
        $shown = 0
        $prodUrl = ""
        if ($s -is [System.Array]) {
            foreach ($n in $s) { if (![string]::IsNullOrWhiteSpace([string]$n)) { Write-Line "  stream $n"; $shown++ } }
        } else {
            foreach ($p in $s.PSObject.Properties) {
                if ([string]::IsNullOrWhiteSpace($p.Name)) { continue }
                # Print the producer URLs - "@{producers=System.Object[]}" is PowerShell shrugging, and it
                # hides the one thing worth reading: which source string the stream actually started from.
                $prod = ""
                if ($p.Value.producers) { $prod = ($p.Value.producers | ForEach-Object { $_.url }) -join ", " }
                Write-Line "  stream $($p.Name)  <- $prod"
                if ($p.Name -eq $Stream) { $prodUrl = $prod }
                $shown++
            }
        }
        if ($shown -eq 0) { Write-Line "  NO streams defined - the config did not load. Check the device name and re-run -Cmd Install" }
    }
    try {
        $r = Invoke-Api -Path "/api/frame.jpeg?src=$Stream" -TimeoutSec 25
        Write-Line "  snapshot OK: $($r.RawContentLength) bytes, content-type $($r.Headers['Content-Type'])"
    } catch {
        Write-Line "  snapshot FAILED: $($_.Exception.Message)"
        # Ask go2rtc about the stream by name. If it knows the stream, the camera opened and the problem is
        # the codec or a held device. If it does not, the source never started - wrong name, wrong mode.
        $one = Get-Json "/api/streams?src=$Stream"
        if ($one) { Write-Line "  the stream EXISTS with codecs: $($one.PSObject.Properties.Value -join ' | ') - so the device opened; the fault is codec or device contention" }
        else { Write-Line "  go2rtc does not know a stream named '$Stream' - the source never started: wrong device name, or a video_size/framerate the camera does not offer" }
        Write-Line "  causes, in order of likelihood: (1) the config never parsed so the stream does not exist,"
        Write-Line "  (2) the device name is wrong (run -Cmd Devices), (3) the camera is held by another app,"
        Write-Line "  (4) no MJPEG codec in the stream (try -Install -PixelFormat mjpeg)."
    }
    Show-CaptureHint $prodUrl
    Show-Auth
}

# "Is the camera locked to the LAN?" is only answered by asking from the LAN. Requests from this script are
# loopback, and go2rtc exempts loopback from its Basic-auth middleware (internal/api/api.go: isLoopback matches
# 127.* and [::1]), so a purely local Status would report auth ON while every sandbox on the box was silently
# getting 401 - or, worse, while nothing was gated at all.
function Show-Auth() {
    $c = Read-YamlCreds
    if (!$c) {
        Write-Line "  api auth OFF: no api.username in the YAML - any sandbox and any device on the LAN can pull frames from this camera"
        return
    }
    Write-Line "  api auth ON: username '$($c.user)' (password read back out of $Config)"
    $ips = @()
    try {
        $ips = @([System.Net.Dns]::GetHostAddresses($env:COMPUTERNAME) | Where-Object { $_.AddressFamily -eq "InterNetwork" -and !($_.IsLoopback) } | ForEach-Object { $_.IPAddressToString })
    } catch { }
    if ($ips.Count -eq 0) {
        Write-Line "  could not resolve a non-loopback address for this machine - verify by hand: curl -i http://<host ip>:$Port/api  (expect 401)"
        return
    }
    $ip = $ips[0]
    $code = ""
    try { $r = Invoke-WebRequest -Uri "http://$ip`:$Port/api" -UseBasicParsing -TimeoutSec 4; $code = [string]$r.StatusCode }
    catch { if ($_.Exception.Response) { $code = [string]$_.Exception.Response.StatusCode.value__ } else { $code = "no connection: $($_.Exception.Message)" } }
    if ($code -eq "401") { Write-Line "  $ip without credentials -> 401 Unauthorized  (gate live: a LAN viewer is locked out)" }
    else { Write-Line "  $ip without credentials -> $code  - expected 401. The gate is NOT working; check api.username and that this instance read $Config" }
    $with = ""
    try { $r2 = Invoke-WebRequest -Uri "http://$ip`:$Port/api" -Headers (Get-AuthHeader) -UseBasicParsing -TimeoutSec 4; $with = [string]$r2.StatusCode }
    catch { $with = $_.Exception.Message }
    if ($with -eq "200") { Write-Line "  $ip WITH credentials -> 200  (the same Basic header /cam sends, so the sandbox path still works)" }
    else { Write-Line "  $ip WITH credentials -> $with  - this is the half that breaks /cam" }
}

function Show-Devices() {
    $ff = Find-Ffmpeg
    $devs = Get-DshowDevices $ff
    if ($devs.videos.Count -eq 0) {
        Write-Line "no dshow VIDEO devices found. Raw ffmpeg output:"
        ($devs.raw -split "`r?`n") | Select-Object -First 30 | ForEach-Object { Write-Line "  $_" }
        return
    }
    Write-Line "dshow video devices (pass the name verbatim, quoted):"
    foreach ($v in $devs.videos) {
        if (Test-Virtual $v) { Write-Line "  - `"$v`"   [virtual - not a physical camera]" }
        else { Write-Line "  - `"$v`"" }
    }
    Write-Line "dshow audio devices:"
    foreach ($a in $devs.audios) { Write-Line "  - `"$a`"" }
    foreach ($v in $devs.videos) {
        Write-Line ""
        Write-Line "modes offered by: $v"
        # Option name depends on the ffmpeg build: -list_video_options is newer, -list_options is the one
        # older builds know. Try both before giving up.
        $modes = Invoke-Native $ff @("-hide_banner","-f","dshow","-list_video_options","true","-i","video=$v")
        if ($modes -match "Unrecognized option|not recognized|Unknown option|Error splitting") {
            $modes = Invoke-Native $ff @("-hide_banner","-f","dshow","-list_options","true","-i","video=$v")
        }
        if ($modes -match "Unrecognized option|not recognized|Unknown option|Error splitting") {
            Write-Line "  (this ffmpeg build can list neither mode list; the go2rtc WebUI Add page lists the same modes)"
        } else {
            ($modes -split "`r?`n") | Where-Object { $_ -notmatch "CategoryInfo|FullyQualifiedErrorId|At I:|char:|\+|~~~~" } | Select-Object -First 40 | ForEach-Object { Write-Line "  $_" }
        }
    }
    Write-Line ""
    Write-Line "reading that mode list: pixel_format= is a raw format, vcodec= is a compressed one, and the fps"
    Write-Line "ceiling differs between them FOR THE SAME SIZE. On the C920 1280x720 is 10 fps raw but 30 fps as"
    Write-Line "vcodec=mjpeg; 1920x1080 is 5 fps raw / 30 fps mjpeg. -Install refuses a size or fps it cannot find."
    Write-Line ""
    Write-Line "next: -Cmd Install -Device `"<one of the names above>`"   (default -Resolution auto takes the biggest mode this camera has, up to 1920x1080; -Resolution 1280x720 pins it)"
}

function Probe-Frame() {
    if (!(Test-Up)) { Write-Line "cam host DOWN - start it first"; return }
    # -FramesDir, default <state home>\frames - the same directory the /cam consumer writes to. Never a repo
    # path: a probe frame is a photograph of a person, and this package is published.
    $out = Join-Path $Frames ("probe_" + (Get-Date -Format "yyyyMMdd_HHmmss") + ".jpg")
    try {
        Invoke-Api -Path "/api/frame.jpeg?src=$Stream" -TimeoutSec 30 -OutFile $out
        $size = (Get-Item $out).Length
        # A real C920 frame at 1280x720 is tens to hundreds of KB. A snapshot of 17-200 bytes is go2rtc
        # answering with an error page, and the read tool would then be fed text and the vision model would
        # happily invent a picture. Refuse to call that a frame.
        if ($size -lt 5000) {
            Write-Line "NOT A FRAME: $out is only $size bytes - that is an error page, not camera data. Content was:"
            Get-Content $out -TotalCount 3 | ForEach-Object { Write-Line "  $_" }
            Write-Line "  (a real frame is tens to hundreds of KB. Run -Cmd Status and read the stream line.)"
            return
        }
        Write-Line "snapshot saved: $out ($size bytes)  <- real frame, big enough to be camera data"
        Write-Line "the consumer reads it with the read tool (/cam latest lists this directory)."
    } catch { Write-Line "probe FAILED: $($_.Exception.Message)" }
}

function Test-FfmpegVersion([string]$ff) {
    # go2rtc gates its ffmpeg at internal/ffmpeg/version.go: it runs `<bin> -version`, parses
    # libavformat with pkg/ffmpeg ParseVersion (b[i+15..i+25] after "libavformat"), and errors
    #   ffmpeg: unsupported version: <ver>
    # when libavformat sorts below Version50 = "59. 16". That gate kills every ffmpeg: producer source, so
    # the whole stream fails and the mjpeg consumer then reports "unsupported scheme: cam#video=mjpeg" as a
    # knock-on. Same gate, reimplemented here, so we know BEFORE starting a service that cannot stream.
    $out = Invoke-Native $ff @("-hide_banner","-version")
    $ver = ""; $av = ""; $why = ""
    $mver = [regex]::Match($out, "(?m)^ffmpeg version (\S+)")
    if ($mver.Success) { $ver = $mver.Groups[1].Value }
    $mav = [regex]::Match($out, "(?m)^libavformat\s+(\d+)\.\s*(\d+)")
    if ($mav.Success) { $av = "{0}. {1}" -f [int]$mav.Groups[1].Value, [int]$mav.Groups[2].Value }
    else { $why = "could not read a libavformat version line out of this build" }
    $ok = ($av -ne "") -and ($av.CompareTo("59. 16") -ge 0)
    return @{ ok = $ok; ffmpeg = $ver; libavformat = $av; why = $why; bin = $ff }
}

function Show-Doctor() {
    $ff = Find-Ffmpeg
    Write-Line "ffmpeg bin: $ff"
    $v = Test-FfmpegVersion $ff
    Write-Line "ffmpeg version    : $($v.ffmpeg)"
    Write-Line "libavformat       : $($v.libavformat)   (go2rtc requires >= 59.16, its own gate)"
    if ($v.why) { Write-Line "note            : $($v.why)" }
    # Desktop capture is a separate capability from "ffmpeg exists": gdigrab is what the screen stream uses,
    # and a build can pass the version gate and still lack it. Checked the same way - out loud, with the fix.
    $devs = Invoke-Native $ff @("-hide_banner","-devices")
    if ($devs -match "gdigrab") {
        Write-Line "desktop capture   : gdigrab present (the screen stream's source)"
    } else {
        Write-Line "desktop capture   : NO gdigrab in this build - the screen stream cannot produce frames."
        Write-Line "                    Use a Windows build of ffmpeg (Gyan/BtbN); this is separate from the version gate."
    }
    if ($v.ok) {
        Write-Line "VERDICT: go2rtc will accept this ffmpeg."
        return $v
    }
    Write-Line "VERDICT: go2rtc will REFUSE this ffmpeg - every ffmpeg: source dies with"
    Write-Line "         'ffmpeg: unsupported version: <ver>', and the mjpeg consumer then reports"
    Write-Line "         'unsupported scheme: cam#video=mjpeg'. This is the current blocker."
    Write-Line ""
    Write-Line "Fix, in order of preference:"
    Write-Line "  1. install a current ffmpeg RELEASE build (libavformat >= 59.16). Done on this host"
    Write-Line "     2026-11-28: C:\FFMPEG\bin now holds BtbN ffmpeg-n8.1.3 (libavformat 62.12), static,"
    Write-Line "     drop-in for the old static bin; the 2019 build is parked in C:\FFMPEG\bin-2019-N-93139."
    Write-Line "     (winget install Gyan.FFmpeg, or a BtbN win64-gpl ZIP - verify its sha256 against the"
    Write-Line "     release's checksums.sha256 before you overwrite anything)"
    Write-Line "  2. -Cmd Install -Device `"HD Pro Webcam C920`" -FfmpegExe <path to the new ffmpeg.exe>"
    Write-Line "     (the yaml key is ffmpeg.exec; the WebUI or PATCH /api/config can edit it live)"
    Write-Line "  3. prove it after: -Cmd Doctor, then -Cmd Status"
    Write-Line ""
    Write-Line "Also check WHICH binary go2rtc actually runs: its default bin is bare 'ffmpeg' from PATH,"
    Write-Line "and ffmpeg.exec in the YAML overrides it. If PATH resolves a different, older build than the"
    Write-Line "one you think you have, the version gate fires against that one. Compare 'where.exe ffmpeg'"
    Write-Line "with the ffmpeg.exec line in the config."
    return $v
}

function Install-Host() {
    # Machine state moves IN before anything reads it. Write-Config carries the API credentials forward out of
    # whatever go2rtc.yaml is already there: if that file is still sitting in a project's .pi\vendor\, the read
    # finds nothing and Install rewrites a gated camera as an open one. A running service holds its log handles
    # and Windows blocks a move of an open file, so: stop first, then migrate, then install.
    if ($Legacy -and (Test-Up)) { Stop-Host; Start-Sleep -Milliseconds 800 }
    Clear-LegacyVendor
    Clear-LegacyToolsDir

    if (!(Test-Path $Bin)) {
        $zip = Join-Path $StateDir "go2rtc_win64.zip"
        $url = "https://github.com/AlexxIT/go2rtc/releases/download/$Version/go2rtc_win64.zip"
        Write-Line "downloading $url"
        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
        Invoke-WebRequest -Uri $url -OutFile $zip -UseBasicParsing
        Expand-Archive -Path $zip -DestinationPath $StateDir -Force
        Remove-Item $zip -Force
        Write-Line "installed $Bin"
    } else { Write-Line "go2rtc.exe already present: $Bin" }

    # Version gate FIRST: starting a service whose ffmpeg cannot run a producer is how a broken install
    # gets written to disk and then blamed on the camera.
    $v = Show-Doctor
    if (!$v.ok) {
        throw "ffmpeg is too old for go2rtc (libavformat $($v.libavformat), need >= 59.16). Nothing will stream until that is replaced. Follow the -Cmd Doctor output, then re-run Install with -FfmpegExe <new path>."
    }

    Write-Config

    # netsh answers "The requested operation requires elevation" on STDOUT with exit code 0, so a try/catch
    # around it prints a success line for a rule that was never created. And on this host it is not needed
    # at all: Windows auto-created four In/Allow rules for go2rtc.exe (TCP+UDP, Private+Public) the first
    # time it listened. Read the rule back instead of believing the add.
    $fw = ""
    try { $fw = (netsh advfirewall firewall add rule name="pi-cam" dir=in action=allow protocol=TCP localport=$Port 2>&1 | Out-String) } catch { $fw = $_.Exception.Message }
    if ($fw -match "elevation|administrator|Access is denied") {
        Write-Line "  firewall rule 'pi-cam' NOT added - this PowerShell is not elevated. Only if the sandbox cannot reach $Url, run once as admin:"
        Write-Line "    netsh advfirewall firewall add rule name=pi-cam dir=in action=allow protocol=TCP localport=$Port"
    }
    $rules = ""
    try { $rules = (netsh advfirewall firewall show rule name=all 2>&1 | Out-String) } catch { $rules = $_.Exception.Message }
    $named = @()
    foreach ($m in [regex]::Matches($rules, "(?m)^Rule Name:\s+(\S*(?:go2rtc|pi-cam)\S*)\s*$")) { $named += $m.Groups[1].Value }
    if ($named.Count -gt 0) {
        Write-Line "  inbound firewall: allowed by $(($named | Sort-Object -Unique) -join ', ') ($($named.Count) rule(s) - Windows created the go2rtc ones itself when it first listened)"
    } else {
        Write-Line "  inbound firewall: NO rule found for go2rtc or pi-cam - a non-loopback client (the sandbox VM) will be blocked. Test from the sandbox before blaming go2rtc."
    }

    # A running service does not reload the file. Stop anything up, then start on the config just written,
    # so Install is one instruction and an old instance cannot survive on its own old config.
    if (Test-Up) { Stop-Host; Start-Sleep -Milliseconds 800 }
    Start-Host -Forced

    Write-Line ""
    Write-Line "next: -Cmd Status   (must show a stream AND 'snapshot OK: N bytes'), then -Cmd Probe"
}

function Set-Autostart() {
    if (!(Test-Path $Bin)) { throw "install first (-Cmd Install)" }
    # Points at THIS script, wherever the package happens to live. The old line named <repo>\.pi\scripts\cam\
    # because that is where the script used to be. $ScriptFile is derived the same proven way as $ScriptDir:
    # $PSCommandPath / $PSScriptRoot are absolute, $MyInvocation.MyCommand.Path is not.
    $ps   = $ScriptFile
    $task = ""
    try {
        $tr = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$ps`" -Cmd Start -Background"
        $task = (schtasks /create /tn "$TaskName" /tr $tr /sc onlogon /f 2>&1 | Out-String)
    } catch { $task = $_.Exception.Message }
    if ($task -match "Success|success") {
        Write-Line "logon task '$TaskName' created. Run now: schtasks /run /tn $TaskName"
        return
    }
    # Measured on this host from a normal shell: schtasks /create /sc onlogon answers "ERROR: Access is denied."
    # A logon task is a system-level object, so it needs elevation. Report that instead of reporting a task
    # that was never created - the netsh firewall lie, same shape.
    Write-Line "  scheduled task refused (a logon task needs an elevated shell): $((($task -split "`r?`n") | Where-Object { $_ } | Select-Object -First 1))"
    # The no-elevation path, and the one that works here: a launcher in this user's Startup folder. Runs at
    # logon as this user, no admin needed, and it is a plain file he can open or delete in Explorer.
    $dir  = [Environment]::GetFolderPath("Startup")
    $file = Join-Path $dir "pi-cam-start.cmd"
    # Build the command line in its own variable first. Inside @(), the COMMA binds tighter than +, so
    # @( "a", 'x -File "' + $ps + '" -Cmd' ) is parsed as ("a", 'x -File "') + $ps + '" -Cmd' - and "array +
    # string" in PowerShell is an APPEND. Measured: that produced a 4-element array and wrote the launcher as
    # three lines with the path on its own line, which cmd.exe obediently ran as three broken commands.
    $line = 'start "" /min powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $ps + '" -Cmd Start -Background'
    $body = @(
        "@echo off",
        "rem starts the pi webcam service (go2rtc) hidden at logon - written by tools\cam-host.ps1 of the HumbelPi package",
        "rem delete this file to stop autostart, or run: cam-host.ps1 -Cmd Autostop",
        $line
    ) -join "`r`n"
    Set-Content -Path $file -Value $body -Encoding ASCII
    Write-Line "  startup launcher written: $file"
    Write-Line "  start it now without waiting for a logon: cmd /c `"$file`""
}

function Remove-Autostart() {
    $gone = @()
    $t = ""
    try { $t = (schtasks /delete /tn "$TaskName" /f 2>&1 | Out-String) } catch { $t = $_.Exception.Message }
    if ($t -match "Success|success") { $gone += "scheduled task '$TaskName'" }
    $file = Join-Path ([Environment]::GetFolderPath("Startup")) "pi-cam-start.cmd"
    if (Test-Path $file) { Remove-Item $file -Force; $gone += "startup launcher $file" }
    if ($gone.Count -gt 0) { Write-Line "removed: $($gone -join ', ')" }
    else { Write-Line "nothing to remove (no scheduled task '$TaskName', no startup launcher)" }
    Write-Line "note: a logon task can only be deleted by an elevated shell if it was created by one - schtasks /delete /tn $TaskName /f"
}

switch ($Cmd) {
    "Install"   { Install-Host }
    "Start"     { Start-Host }
    "Stop"      { Stop-Host }
    "Status"    { Show-Status }
    "Capture"   { Show-Capture }
    "Devices"   { Show-Devices }
    "Probe"     { Probe-Frame }
    "Doctor"    { Show-Doctor | Out-Null }
    "Autostart" { Set-Autostart }
    "Autostop"  { Remove-Autostart }
}
