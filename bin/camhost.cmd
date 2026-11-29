@echo off
rem camhost - launcher shim for cmd.exe (PowerShell runs .cmd too).
rem Self-locating: no paths to maintain, the package can live anywhere.
rem See README -> "Webcam (/cam)".
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0..\tools\cam-host.ps1" %*
exit /b %ERRORLEVEL%
