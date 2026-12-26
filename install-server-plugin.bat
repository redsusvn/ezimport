@echo off
setlocal enabledelayedexpansion

echo ==================================================
echo  ezimport — SillyTavern Server Plugin Installer
echo ==================================================

set "SCRIPT_DIR=%~dp0"
set "ST_ROOT="

REM Auto-detect SillyTavern root across third-party (5 levels), extensions (4 levels), or repo root (1 level)
if exist "%SCRIPT_DIR%..\..\..\..\..\config.yaml" (
    for %%I in ("%SCRIPT_DIR%..\..\..\..\..") do set "ST_ROOT=%%~fI"
) else if exist "%SCRIPT_DIR%..\..\..\..\config.yaml" (
    for %%I in ("%SCRIPT_DIR%..\..\..\..") do set "ST_ROOT=%%~fI"
) else if exist "%SCRIPT_DIR%..\..\..\config.yaml" (
    for %%I in ("%SCRIPT_DIR%..\..\..") do set "ST_ROOT=%%~fI"
) else if exist "%SCRIPT_DIR%..\config.yaml" (
    for %%I in ("%SCRIPT_DIR%..") do set "ST_ROOT=%%~fI"
)

if "%ST_ROOT%"=="" (
    set /p "ST_ROOT=Enter your SillyTavern root folder path (e.g. D:\SillyTavern): "
)

if not exist "%ST_ROOT%\config.yaml" (
    echo [ERROR] Could not find config.yaml in "%ST_ROOT%".
    pause
    exit /b 1
)

set "PLUGIN_DEST=%ST_ROOT%\plugins\ezimport"
echo.
echo [1/3] Copying server plugin to "%PLUGIN_DEST%"...
if not exist "%PLUGIN_DEST%" mkdir "%PLUGIN_DEST%"
xcopy /E /Y /I "%SCRIPT_DIR%server-plugin\*" "%PLUGIN_DEST%\" >nul

echo [2/3] Installing Node dependencies (@heretic-tech/apostate, patchright)...
pushd "%PLUGIN_DEST%"
call npm install --no-audit --no-fund --loglevel=error
if errorlevel 1 (
    echo [ERROR] npm install failed. Make sure Node.js 22+ is installed.
    popd
    pause
    exit /b 1
)
popd

echo [3/3] Enabling server plugins in config.yaml...
powershell -NoProfile -Command ^
  "$p = '%ST_ROOT%\config.yaml'; $c = Get-Content -Raw $p; if ($c -match '(?m)^#?\s*enableServerPlugins:\s*false') { $c = $c -replace '(?m)^#?\s*enableServerPlugins:\s*false', 'enableServerPlugins: true'; Set-Content -NoNewline $p $c; Write-Output 'Enabled enableServerPlugins: true in config.yaml' } elseif ($c -notmatch '(?m)^enableServerPlugins:\s*true') { Add-Content $p \"`nenableServerPlugins: true\"; Write-Output 'Added enableServerPlugins: true to config.yaml' } else { Write-Output 'enableServerPlugins already enabled.' }"

echo.
echo ==================================================
echo  Done! Restart SillyTavern to activate ezimport.
echo  Then open ezimport in the Character panel and
echo  click "Setup Browser" / "1-Click Install" if needed.
echo ==================================================
pause
