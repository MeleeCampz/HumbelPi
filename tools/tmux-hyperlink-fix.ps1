<#
.SYNOPSIS
  Apply or remove the verified workaround for the tmux 3.6a-win32.7 hyperlink crash.
  See docs/tmux-crash.md.  Nothing is applied unless you run this.

.USAGE
  & C:\Repos\GitHub_Me\HumbelPi\tools\tmux-hyperlink-fix.ps1            # apply
  & C:\Repos\GitHub_Me\HumbelPi\tools\tmux-hyperlink-fix.ps1 -Revert    # undo (from the backup)
  & C:\Repos\GitHub_Me\HumbelPi\tools\tmux-hyperlink-fix.ps1 -Show      # just inspect

.WHAT IT DOES
  Appends to $HOME\.tmux.conf:

      set -ga terminal-overrides ',*:Hls@'
      set -ga terminal-overrides ',*:Ms@'
      set -ga terminal-overrides ',*:Cs@'

  The trailing '@' is tmux's capability-removal syntax (tty_term_apply_override, remove branch).
  It deletes the terminfo capability, so tty_term_string() returns "" and the broken tparm()
  path (tty-term.c narrowing a char* through 32-bit long) is never reached.

  Cost: OSC 8 hyperlinks arrive as plain text inside tmux.  Sixel and image passthrough are
  disabled as well - they use the same broken code path.

  Effects apply per client at attach time: existing clients keep their old capability set, so
  detach and re-attach (or restart the server) after applying.
#>
param(
    [switch]$Revert,
    [switch]$Show
)

$conf  = Join-Path $HOME '.tmux.conf'
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$mark  = '# tmux-hyperlink-fix (crash workaround, tmux 3.6a-win32.7)'

$lines = @(
    $mark,
    "set -ga terminal-overrides ',*:Hls@'",
    "set -ga terminal-overrides ',*:Ms@'",
    "set -ga terminal-overrides ',*:Cs@'"
)

if (-not (Test-Path $conf)) {
    Write-Host "no config at $conf - create it first" ; exit 1
}
$current = Get-Content $conf

if ($Show) {
    Write-Host "--- $conf (hyperlink-related lines) ---"
    $current | Select-String -Pattern 'terminal-overrides|Hls|Ms@|Cs@|hyperlink' | ForEach-Object { $_.Line }
    Write-Host "--- current client capability set ---"
    tmux list-clients -F '#{client_name} term=#{client_termname} features=[#{client_termfeatures}]'
    exit 0
}

if ($Revert) {
    $bak = Get-ChildItem (Join-Path $HOME ".tmux.conf.*hyperlink-fix.bak") -ErrorAction SilentlyContinue |
           Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if (-not $bak) { Write-Host 'no backup found, nothing to revert'; exit 1 }
    Copy-Item $bak.FullName $conf -Force
    Write-Host "restored $conf from $($bak.FullName)"
    Write-Host 'restart the server (tmux kill-server) or re-attach clients for it to take effect'
    exit 0
}

if (($current -join "`n") -match 'Hls@') {
    Write-Host 'workaround already present in $conf - nothing to do'
    exit 0
}

Copy-Item $conf (Join-Path $HOME (".tmux.conf.$stamp-hyperlink-fix.bak")) -Force
$lines | Add-Content $conf
Write-Host "appended to $conf :"
$lines | ForEach-Object { Write-Host "  $_" }
Write-Host 'backup: .tmux.conf.'$stamp'-hyperlink-fix.bak (in $HOME)'
Write-Host 'apply per client: existing clients keep their old capabilities - re-attach or restart the server.'
Write-Host 'verify a NEW client: tmux list-clients -F "#{client_termname} #{client_termfeatures}"  -> the pane programs'
Write-Host 'still see the hyperlinks feature label, but tmux no longer owns the Hls capability (test with -v:'
Write-Host 'the "Hls: (string)" line disappears from the terminfo dump).'
