@echo off
rem camprobe - launcher shim for cmd.exe (PowerShell runs .cmd too).
node "%~dp0camprobe.mjs" %*
exit /b %ERRORLEVEL%
