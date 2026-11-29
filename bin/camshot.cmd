@echo off
rem camshot - launcher shim for cmd.exe (PowerShell runs .cmd too; PATHEXT never
rem matches a .mjs, so this is what makes `camshot` a command).
node "%~dp0camshot.mjs" %*
exit /b %ERRORLEVEL%
