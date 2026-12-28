@echo off
setlocal
pushd "%~dp0" || exit /b 1

if not exist "node_modules\electron\dist\electron.exe" (
    echo Electron is missing. Run npm install in the project folder first.
    popd
    pause
    exit /b 1
)

set "ELECTRON_RUN_AS_NODE="
start "" "node_modules\electron\dist\electron.exe" . %*
set "launch_status=%errorlevel%"
popd
exit /b %launch_status%
