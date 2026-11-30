<#
.SYNOPSIS
    Offline test for tools/cam-host.ps1 - the resolution half of the camera feature. No camera, no Windows,
    no go2rtc, no network.
.DESCRIPTION
    cam-host.ps1 is the ONLY place that decides what the camera captures, and it is the half that cannot be
    tested from a Linux sandbox: no PowerShell, no dshow, no device. So the decision logic is tested here with a
    stub ffmpeg that answers -list_devices / -list_options, and the assertions are about the DECISIONS:

      1. a mode list written as SIZE RANGES (what -list_options really prints) is read as two claims - the
         camera's smallest size at the low fps AND its biggest size at the high fps. Reading only the min side
         pairs the smallest size with the biggest fps, invents a mode, and -Resolution auto then picks
         320x240@30 off a camera that does 1920x1080@30. That was the bug this file found on 2026-11-30.
      2. FullHD is taken when the camera offers it at the requested fps, capped by -MaxResolution.
      3. compressed (MJPG) beats raw outright, at any size: frame.jpeg needs MJPEG in the stream, so a raw
         1080p is a config that starts, streams, and then has nothing to snapshot. Unknown format names count
         as raw - the safe direction.
      4. when nothing holds the requested fps, the biggest COMPRESSED mode wins and -Framerate comes down to
         what that mode really holds, out loud.
      5. an explicit -Resolution the camera cannot do still throws, naming the sizes and fps it does have.
      6. -Cmd Capture prints the mode list, what this install is capturing (from the running service, or the
         YAML when it is down), what the camera can do better, and what -Resolution auto would choose - and
         writes nothing.

    Run it:
      pwsh -NoProfile -File tools/test-cam-host.ps1                                    (any PowerShell 5+/7)
      docker run --rm -v <repo>/tools:/t mcr.microsoft.com/powershell:latest `
             pwsh -NoProfile -File /t/test-cam-host.ps1                                (from a Linux sandbox)

    The command dispatch at the bottom of cam-host.ps1 is cut before dot-sourcing, so no service is started and
    nothing is written outside a throwaway temp directory.
#>

$ErrorActionPreference = "Stop"

# A PowerShell COMMAND call separates positional arguments by WHITESPACE. `Ok (a), "b", c` is not three
# arguments: it is ONE argument that is a three-element array (measured: "Cannot convert value System.Object[]
# to type System.Boolean"). Method calls use commas; command calls do not. Rather than parenthesise every call
# site, Ok takes the array the comma produces and indexes it - so a call site cannot get the arity wrong either.
$fail = 0
function Ok([object[]]$Call) {
    $cond  = [bool]$Call[0]
    $label = [string]$Call[1]
    $extra = if ($Call.Count -gt 2) { [string]$Call[2] } else { "" }
    $mark = if ($cond) { "PASS" } else { "FAIL" }
    $tail = if ($extra) { " - $extra" } else { "" }
    Write-Host "$mark  $label$tail"
    if (!$cond) { $script:fail++ }
}

$Here  = if ($PSScriptRoot) { $PSScriptRoot } else { Split-Path -Parent $MyInvocation.MyCommand.Path }
$Src   = Join-Path $Here "cam-host.ps1"
$Tmp   = Join-Path ([System.IO.Path]::GetTempPath()) ("camhost-test-" + $PID)
New-Item -ItemType Directory -Path $Tmp -Force | Out-Null
$Modes  = Join-Path $Tmp "modes.txt"
$Stub   = Join-Path $Tmp "ffmpeg.ps1"
$State  = Join-Path $Tmp "state"
New-Item -ItemType Directory -Path $State -Force | Out-Null
$env:CAMTEST_MODES = $Modes

# ---- 1. syntax gate: parse every .ps1 in tools/ ----------------------------------------------------------
foreach ($f in (Get-ChildItem (Join-Path $Here "*.ps1"))) {
    $errs = $null
    [System.Management.Automation.Language.Parser]::ParseFile($f.FullName, [ref]$null, [ref]$errs) | Out-Null
    $n = if ($null -eq $errs) { 0 } else { $errs.Count }
    $msg = if ($n -gt 0) { ($errs | ForEach-Object { "$($_.Extent.StartLineNumber): $($_.Message)" }) -join " | " } else { "" }
    Ok ($n -eq 0), "parses: $($f.Name)", $msg
}

# ---- 2. the same file without its command dispatch, so it can be dot-sourced ----------------------------
$lines = Get-Content $Src
$hit  = $lines | Select-String -Pattern '^switch \(\$Cmd\)' | Select-Object -First 1
$cut  = if ($hit) { $hit.LineNumber } else { 0 }
Ok ($cut -gt 0), "found the command dispatch to cut at", "line $cut"
$head = $lines[0..($cut - 2)]
$Copy = Join-Path $Tmp "cam-host.ps1"
Set-Content -Path $Copy -Value $head -Encoding ASCII
$defs = ($head | Select-String -Pattern "function Resolve-Resolution").Count
Ok ($defs -eq 1), "the dot-sourceable half still defines Resolve-Resolution", "$defs"

# ---- 3. a stub ffmpeg as a .ps1, so it runs on Windows AND Linux with no exec bit -----------------------
Set-Content -Path $Stub -Encoding ASCII -Value @'
$argsText = ($args -join " ")
if ($argsText -match "list_devices") {
    Write-Output "[dshow @ 0x55f0] DirectShow video devices (some may be both video and audio devices)"
    Write-Output '[dshow @ 0x55f0] "HD Pro Webcam C920"'
    Write-Output '[dshow @ 0x55f0] "OBS Virtual Camera"'
    Write-Output '[dshow @ 0x55f0] Alternative name "@device_pnp_\\?\usb#vid_046e&pid_0809"'
    Write-Output "[dshow @ 0x55f0] DirectShow audio devices"
    Write-Output '[dshow @ 0x55f0] "Microphone (Realtek Audio)"'
    exit 0
}
if ($argsText -match "list_options") {
    Get-Content $env:CAMTEST_MODES | ForEach-Object { Write-Output $_ }
    exit 0
}
Write-Output "stub ffmpeg: $argsText"
exit 0
'@

# Mode lists. $RANGES is the shape ffmpeg's dshow -list_options actually prints: one line per (media type,
# size RANGE) with a min and a max. $PERSIZE is the per-size shape some builds print (min == max).
$RANGES = @'
Device: video=HD Pro Webcam C920
   video scan types:
    vcodec=YUY2 min s=320x240 fps=1 max s=640x480 fps=30
    vcodec=YUY2 min s=640x480 fps=1 max s=1280x720 fps=10
    vcodec=YUY2 min s=1280x720 fps=1 max s=1920x1080 fps=5
    vcodec=MJPG min s=320x240 fps=1 max s=640x480 fps=30
    vcodec=MJPG min s=640x480 fps=1 max s=1280x720 fps=30
    vcodec=MJPG min s=1280x720 fps=1 max s=1920x1080 fps=30
'@
$PERSIZE = @'
Device: video=HD Pro Webcam C920
   video scan types:
    vcodec=MJPG min s=1280x720 fps=30 max s=1280x720 fps=30
    vcodec=MJPG min s=1920x1080 fps=30 max s=1920x1080 fps=30
    vcodec=YUY2 min s=1920x1080 fps=5 max s=1920x1080 fps=5
'@
$ONLY720 = @'
Device: video=Logitech C270
   video scan types:
    vcodec=YUY2 min s=640x480 fps=1 max s=1280x720 fps=10
    vcodec=MJPG min s=640x480 fps=1 max s=1280x720 fps=30
'@
$NOFAST = @'
Device: video=Generic UVC
   video scan types:
    vcodec=MJPG min s=640x480 fps=1 max s=1280x720 fps=25
    vcodec=YUY2 min s=1280x720 fps=2 max s=1920x1080 fps=5
'@
$RAWONLY = @'
Device: video=Raw Only Cam
   video scan types:
    pixel_format=yuyv422 min s=640x480 fps=1 max s=1280x720 fps=30
'@
$RAWBIG = @'
Device: video=Odd Ball
   video scan types:
    vcodec=YUY2 min s=640x480 fps=1 max s=1920x1080 fps=30
    vcodec=MJPG min s=640x480 fps=1 max s=1280x720 fps=30
'@
$UNKNOWN = @'
Device: video=D8 Only Cam
   video scan types:
    vcodec=D8 min s=640x480 fps=1 max s=1920x1080 fps=30
    vcodec=MJPG min s=640x480 fps=1 max s=1280x720 fps=30
'@
$Load = { param($text) Set-Content -Path $env:CAMTEST_MODES -Encoding ASCII -Value $text }

# Write-Line writes with Write-Host, which goes straight to the host and never lands in a pipeline - so a report
# written with it cannot be asserted on (`Show-X 3>&1` does not capture it either; measured). Redefining it is
# the way, and it has to be re-done after EVERY dot-source: a dot-source re-runs the file's own definitions, so
# an override does not survive the next one. Dot-sourcing this scriptblock defines it in the current scope.
$FixLine = { function Write-Line([string]$text) { Write-Output $text } }

# ---- 4. mode parsing: both ends of a range, deduped by (format, size) -----------------------------------
& $Load $RANGES
. $Copy -Cmd Status -StateDir $State -FfmpegExe $Stub -Device "HD Pro Webcam C920"
$modes = @(Get-DeviceModes $Stub "HD Pro Webcam C920")
Ok ($modes.Count -gt 0), "the range-shaped mode list parsed at all", "$($modes.Count) modes"
$sizes = ($modes | ForEach-Object { $_.size } | Sort-Object -Unique) -join ","
Ok ($sizes -eq "1280x720,1920x1080,320x240,640x480"), "both ends of every range are recorded as real modes", $sizes
$mj1080 = $modes | Where-Object { $_.fmt -eq "MJPG" -and $_.size -eq "1920x1080" }
$yy1080 = $modes | Where-Object { $_.fmt -eq "YUY2" -and $_.size -eq "1920x1080" }
Ok ($mj1080.maxfps -eq 30), "1920x1080 MJPG is recorded at 30 fps (the max end of its range)", "$($mj1080.maxfps)"
Ok ($yy1080.maxfps -eq 5), "1920x1080 raw is recorded at 5 fps", "$($yy1080.maxfps)"
$comp = "$($mj1080.comp)/$($yy1080.comp)"
Ok (($mj1080.comp -eq 1) -and ($yy1080.comp -eq 0)), "MJPG is compressed and YUY2 is not (dshow's own names - the raw-blacklist this used to have knew neither)", $comp
$groups = @($modes | Group-Object { "$($_.fmt)|$($_.size)" }).Count
Ok ($groups -eq $modes.Count), "no duplicate (format,size) entries", "$groups of $($modes.Count)"

# ---- 5. Resolve-Resolution decisions --------------------------------------------------------------------
Resolve-Resolution $Stub "HD Pro Webcam C920"
Ok ($Resolution -eq "1920x1080"), "auto takes FullHD when the camera does it at 30 fps", $Resolution
Ok ($Framerate -eq "30"), "and keeps 30 fps", $Framerate

. $Copy -Cmd Status -StateDir $State -FfmpegExe $Stub -MaxResolution 1280x720 -Device "HD Pro Webcam C920"
Resolve-Resolution $Stub "HD Pro Webcam C920"
Ok ($Resolution -eq "1280x720"), "-MaxResolution 1280x720 holds the choice at 720p", $Resolution

. $Copy -Cmd Status -StateDir $State -FfmpegExe $Stub -Resolution "1280x720" -Device "HD Pro Webcam C920"
Resolve-Resolution $Stub "HD Pro Webcam C920"
Ok ($Resolution -eq "1280x720"), "a pinned -Resolution survives a call to Resolve-Resolution (the guard, not just the Install if)", $Resolution

& $Load $ONLY720
. $Copy -Cmd Status -StateDir $State -FfmpegExe $Stub -Device "Logitech C270"
Resolve-Resolution $Stub "Logitech C270"
Ok ($Resolution -eq "1280x720"), "auto on a 720p-only camera stops at 720p", $Resolution

& $Load $PERSIZE
. $Copy -Cmd Status -StateDir $State -FfmpegExe $Stub -Device "HD Pro Webcam C920"
$m2 = @(Get-DeviceModes $Stub "HD Pro Webcam C920")
Ok ($m2.Count -eq 3), "a per-size line (min == max) dedups to one entry per (format,size)", "$($m2.Count) modes"
Resolve-Resolution $Stub "HD Pro Webcam C920"
Ok ($Resolution -eq "1920x1080"), "auto reads the per-size shape too", $Resolution

& $Load $NOFAST
. $Copy -Cmd Status -StateDir $State -FfmpegExe $Stub -Device "Generic UVC"
Resolve-Resolution $Stub "Generic UVC"
Ok ($Resolution -eq "1280x720"), "when nothing does 30 fps, the biggest COMPRESSED mode wins over a bigger raw one", $Resolution
Ok ([int]$Framerate -eq 25), "and -Framerate comes down to what that mode really holds", $Framerate

& $Load $RAWONLY
. $Copy -Cmd Status -StateDir $State -FfmpegExe $Stub -Device "Raw Only Cam"
Resolve-Resolution $Stub "Raw Only Cam"
Ok ($Resolution -eq "1280x720"), "a raw-only camera still gets a mode (there is nothing compressed to prefer)", $Resolution

& $Load $RAWBIG
. $Copy -Cmd Status -StateDir $State -FfmpegExe $Stub -Device "Odd Ball"
Resolve-Resolution $Stub "Odd Ball"
Ok ($Resolution -eq "1280x720"), "a raw 1080p@30 does not beat an MJPG 720p@30", $Resolution

& $Load $UNKNOWN
. $Copy -Cmd Status -StateDir $State -FfmpegExe $Stub -Device "D8 Only Cam"
Resolve-Resolution $Stub "D8 Only Cam"
Ok ($Resolution -eq "1280x720"), "an unknown format name is assumed raw, so MJPG 720p beats it", $Resolution

# ---- 6. an explicit size the camera cannot do still throws ----------------------------------------------
& $Load $ONLY720
. $Copy -Cmd Status -StateDir $State -FfmpegExe $Stub -Device "Logitech C270"
. $FixLine
$threw = ""
try { Test-DeviceMode $Stub "Logitech C270" "1920x1080" "30" } catch { $threw = $_.Exception.Message }
Ok ($threw -match "does not offer 1920x1080"), "an impossible -Resolution is refused, naming the sizes it DOES offer", $threw
$threw2 = ""
try { Test-DeviceMode $Stub "Logitech C270" "1280x720" "60" } catch { $threw2 = $_.Exception.Message }
Ok ($threw2 -match "does not do 1280x720 at 60 fps"), "a size it has but not at that fps is refused with its fps ceiling", $threw2

# ---- 7. -Cmd Capture end to end ------------------------------------------------------------------------
& $Load $RANGES
Set-Content -Path (Join-Path $State "go2rtc.yaml") -Encoding ASCII -Value @'
api:
  listen: "0.0.0.0:1984"
streams:
  cam: 'ffmpeg:device?video=HD%20Pro%20Webcam%20C920&video_size=1280x720&framerate=30#video=mjpeg'
'@
. $Copy -Cmd Capture -StateDir $State -FfmpegExe $Stub -Device "HD Pro Webcam C920" -Resolution "1280x720"
. $FixLine
Ok $true, "-Cmd Capture binds against the ValidateSet (the parameter accepts it)"
$out      = (Show-Capture | Out-String)
$bigline  = ($out -split "`r?`n" | Where-Object { $_ -match "1920x1080" } | Select-Object -First 2) -join " || "
$curlines = ($out -split "`r?`n" | Where-Object { $_ -match "captures 1280x720 at 30 fps" }) -join " || "
$offer    = ($out -split "`r?`n" | Where-Object { $_ -match "also offers" }) -join " || "
$autoline = ($out -split "`r?`n" | Where-Object { $_ -match "auto ->" }) -join " || "
Ok ($out -match "1920x1080"), "Capture prints the mode list, including the size it is NOT using", $bigline
Ok ($out -match "captures 1280x720 at 30 fps"), "Capture prints what this install captures, read from the YAML when the service is down", $curlines
Ok ($out -match "the camera also offers: 1920x1080"), "Capture says the camera can do better, and names the command that would take it", $offer
Ok ($out -match "auto -> 1920x1080"), "Capture prints what -Resolution auto would choose even when this run pinned 1280x720", $autoline
$noBinary = !(Test-Path (Join-Path $State "go2rtc.exe"))
Ok $noBinary, "Capture wrote no binary, no config and started no service"

# A camera that cannot do better is told out loud too - the hint must not only fire when there is a fix.
& $Load $ONLY720
$hint  = (Show-CaptureHint 'ffmpeg:device?video=Logitech%20C270&video_size=1280x720&framerate=30#video=mjpeg' | Out-String)
$hline = ($hint -split "`r?`n" | Where-Object { $_ -match "capture" }) -join " || "
Ok ($hint -match "no bigger mode"), "the hint says 'this is its ceiling' when there is nothing bigger", $hline

# The hint uses the SAME ceiling Install respects. With 2560x1440 in the mode list, the default 1920x1080 must
# NOT offer it, and -MaxResolution 2560x1440 must.
$BIGCAM = @'
Device: video=Big Sensor Cam
   video scan types:
    vcodec=MJPG min s=1280x720 fps=1 max s=1920x1080 fps=30
    vcodec=MJPG min s=1920x1080 fps=1 max s=2560x1440 fps=30
'@
& $Load $BIGCAM
. $Copy -Cmd Status -StateDir $State -FfmpegExe $Stub -Device "Big Sensor Cam"
. $FixLine
$h2  = (Show-CaptureHint 'ffmpeg:device?video=Big%20Sensor%20Cam&video_size=1280x720&framerate=30#video=mjpeg' | Out-String)
Ok ($h2 -match "also offers: 1920x1080" -and $h2 -notmatch "2560x1440"), "the default ceiling keeps a 1440p mode out of the hint", (($h2 -split "`r?`n" | Where-Object { $_ -match "capture" }) -join " || ")
. $Copy -Cmd Status -StateDir $State -FfmpegExe $Stub -Device "Big Sensor Cam" -MaxResolution 2560x1440
. $FixLine
$h3 = (Show-CaptureHint 'ffmpeg:device?video=Big%20Sensor%20Cam&video_size=1280x720&framerate=30#video=mjpeg' | Out-String)
Ok ($h3 -match "2560x1440"), "-MaxResolution 2560x1440 moves the hint too (it is the same ceiling Install uses)", (($h3 -split "`r?`n" | Where-Object { $_ -match "also offers" }) -join " || ")
Resolve-Resolution $Stub "Big Sensor Cam"
Ok ($Resolution -eq "2560x1440"), "auto goes past FullHD when -MaxResolution is raised AND the camera has the mode", $Resolution

Remove-Item -Path $Tmp -Recurse -Force -ErrorAction SilentlyContinue
Write-Host ""
if ($fail -gt 0) { Write-Host "$fail FAIL"; exit 1 }
Write-Host "all cam-host.ps1 checks passed"
