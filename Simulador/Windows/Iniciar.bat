@echo off
setlocal
cd /d "%~dp0"
set "LOMA_NODE=node.exe"
where node.exe >nul 2>&1
if errorlevel 1 (
    if exist "C:\Node\node.exe" (
        set "LOMA_NODE=C:\Node\node.exe"
    ) else (
        echo Instale o Node.js ou adicione node.exe ao PATH.
        pause
        exit /b 1
    )
)
"%LOMA_NODE%" "%~dp0servidor.mjs"
if errorlevel 1 pause
