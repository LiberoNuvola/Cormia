@echo off
setlocal
set "PROBE=%~dp0Test-PA04ProcessImageMappingHost.ps1"
if not exist "%PROBE%" (
    echo Probe script not found:
    echo "%PROBE%"
    exit /b 2
)
start "" powershell.exe -NoLogo -NoProfile -STA -WindowStyle Hidden -ExecutionPolicy Bypass -File "%PROBE%"
endlocal
