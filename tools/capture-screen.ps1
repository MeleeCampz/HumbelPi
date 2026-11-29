# capture-screen.ps1 — detect monitors and capture one via gdigrab
# Usage:
#   --detect                     -> JSON layout to stdout
#   --monitor N [--ffmpeg X]     -> MJPEG of monitor N to stdout (caches detection)
#   --cache <path>               -> where to store/read cached monitor layout

param([string]$Detect="", [string]$Monitor="", [string]$Ffmpeg="", [string]$Cache="")
$ErrorActionPreference="Continue"

function FF {
    param([string[]]$a)
    $ff = if ($Ffmpeg -and (Test-Path $Ffmpeg)) { $Ffmpeg } else { $cmd=Get-Command ffmpeg -EA SilentlyContinue; if($cmd){$cmd.Source}else{$c="C:\FFMPEG\bin\ffmpeg.exe";if(Test-Path $c){$c}else{throw "no ffmpeg"}} }
    $prev=$ErrorActionPreference; $ErrorActionPreference="Continue"
    try { (& $ff @a 2>&1 | Out-String) } finally { $ErrorActionPreference=$prev }
}

function BBox {
    $o = FF(@("-hide_banner","-f","gdigrab","-framerate","1","-i","desktop","-frames","1","-f","null","-"))
    $m = [regex]::Match($o, "Capturing whole desktop as (\d+)x(\d+)x\d+ at \((-?\d+),(-?\d+)\)")
    if (!$m.Success) { throw "parse fail: $o" }
    return @{ w=[int]$m.Groups[1].Value; h=[int]$m.Groups[2].Value; ox=[int]$m.Groups[3].Value; oy=[int]$m.Groups[4].Value }
}

function Detect {
    $b = BBox; $ox=$b.ox; $oy=$b.oy; $tw=$b.w; $th=$b.h; $re=$ox+$tw
    $mons = @(); $cx = $ox
    if ($ox -lt 0) { $mons += @{ left=$ox; top=$oy; width=-$ox; height=$th }; $cx=0 }
    $common = @( @{w=1920;h=1080}, @{w=2560;h=1440}, @{w=3440;h=1440}, @{w=1920;h=1200}, @{w=3840;h=2160} )
    $pw=0; $ph=0
    foreach ($sz in $common) { if ($sz.w -le ($re-$cx)) { $pw=$sz.w; $ph=$sz.h; break } }
    if ($pw -eq 0) { $pw=$re-$cx; $ph=$th }
    $mons += @{ left=0; top=0; width=$pw; height=$ph }; $cx=$pw
    $rem = $re - $cx
    if ($rem -gt 100) {
        $rw=0; $rh=$ph
        foreach ($sz in $common) { if ($sz.w -le $rem -and $sz.w -gt $rw) { $rw=$sz.w; $rh=$sz.h } }
        if ($rw -eq 0) { $rw=$rem; $rh=$th }
        if ($rw -ne $rem -and $rem -gt 100) { $rw=$rem; $rh=[int]($th*0.75); if($rh -gt 1440){$rh=1440}; if($rh -lt 1080){$rh=1080} }
        $mons += @{ left=$cx; top=0; width=$rw; height=$rh }
    }
    if ($mons.Count -eq 1 -and ($ox -ne 0 -or $oy -ne 0)) { $mons[0] = @{ left=0; top=0; width=$tw; height=$th } }
    $r=@()
    foreach ($m in $mons) {
        $l=[int][Math]::Max($m.left,$ox); $t=[int][Math]::Max($m.top,$oy)
        $w=[int][Math]::Min($m.width,$re-$l); $h=[int][Math]::Min($m.height,($oy+$th)-$t)
        if ($w -gt 0 -and $h -gt 0) { $r += @{ left=$l; top=$t; width=$w; height=$h } }
    }
    if ($r.Count -eq 0) { $r += @{ left=$ox; top=$oy; width=$tw; height=$th } }
    return $r
}

function LoadOrDetect {
    if ($Cache -and (Test-Path $Cache)) {
        try {
            $txt = Get-Content $Cache -Raw | Out-String
            $json = $txt | ConvertFrom-Json -ErrorAction SilentlyContinue
            if ($json -and $json.Count -gt 0) { return $json }
        } catch { }
    }
    $mons = Detect
    if ($Cache) {
        try {
            $parts = @()
            foreach ($m in $mons) { $parts += "{`"left`":$($m.left),`"top`":$($m.top),`"width`":$($m.width),`"height`":$($m.height)}" }
            Set-Content -Path $Cache -Value "[$($parts -join ',')]" -Encoding ASCII
        } catch { }
    }
    return $mons
}

function Cap($index) {
    $mons = LoadOrDetect
    if ($index -lt 1 -or $index -gt $mons.Count) { throw "index $index out of 1..$($mons.Count)" }
    $m = $mons[$index - 1]
    $prev=$ErrorActionPreference; $ErrorActionPreference="Continue"
    try {
        $ff = if ($Ffmpeg -and (Test-Path $Ffmpeg)) { $Ffmpeg } else { $cmd=Get-Command ffmpeg -EA SilentlyContinue; if($cmd){$cmd.Source}else{$c="C:\FFMPEG\bin\ffmpeg.exe";$c} }
        & $ff -hide_banner -loglevel error -f gdigrab -framerate 1 `
            -offset_x $($m.left) -offset_y $($m.top) `
            -video_size "$($m.width)x$($m.height)" `
            -i desktop -f mjpeg -q:v 5 -
    } finally { $ErrorActionPreference=$prev }
}

try {
    if ($Detect -eq "1") {
        $mons = Detect
        $parts = @()
        foreach ($m in $mons) { $parts += "{`"left`":$($m.left),`"top`":$($m.top),`"width`":$($m.width),`"height`":$($m.height)}" }
        Write-Output "[$($parts -join ',')]"
        exit 0
    }
    if ($Monitor -ne "") { Cap ([int]$Monitor); exit 0 }
    throw "usage: --detect or --monitor N [--cache X]"
} catch { [System.Console]::Error.WriteLine($_); exit 1 }