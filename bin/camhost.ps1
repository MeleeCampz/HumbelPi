# camhost - launcher shim for PowerShell (any version, any host).
# Self-locating: no paths to maintain, the package can live anywhere.
# Put this directory (...HumbelPi\bin) on your PATH and run `camhost -Cmd Status`
# from any folder. See README -> "Webcam (/cam)".
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot '..\tools\cam-host.ps1') @args
exit $LASTEXITCODE
