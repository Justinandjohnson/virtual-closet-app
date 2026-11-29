@echo off
REM Virtual Closet - run locally (Windows)
REM Binds to 127.0.0.1 only. Set VC_ACCESS_CODE in .env.local before exposing it.
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js 22+ is required. Install from https://nodejs.org then retry.
  pause
  exit /b 1
)

set "NODE_MAJOR=0"
for /f "delims=." %%v in ('node -p "process.versions.node" 2^>nul') do set "NODE_MAJOR=%%v"
if "%NODE_MAJOR%"=="0" (
  echo Could not read the Node.js version. Reinstall Node.js 22+ from https://nodejs.org
  pause
  exit /b 1
)
if %NODE_MAJOR% LSS 22 (
  echo Node.js 22+ is required; found %NODE_MAJOR%. Install from https://nodejs.org then retry.
  pause
  exit /b 1
)

if not exist node_modules (
  echo Installing dependencies...
  call npm install --no-audit --no-fund
  if errorlevel 1 ( echo npm install failed. & pause & exit /b 1 )
)

call node scripts\setup.mjs

set "HAVE_KEY="
if exist .env.local (
  for /f "usebackq tokens=1,* delims==" %%A in (".env.local") do (
    if /i "%%A"=="OPENROUTER_API_KEY" if not "%%B"=="" set "HAVE_KEY=1"
  )
)
if not defined HAVE_KEY (
  echo.
  echo ---------------------------------------------------------------
  echo  OPENROUTER_API_KEY is not set in .env.local.
  echo  The app will start, but every AI action will fail.
  echo  Add your key from https://openrouter.ai/keys to .env.local,
  echo  then restart this script.
  echo ---------------------------------------------------------------
  echo.
)

if not exist .next\BUILD_ID (
  echo Building production bundle...
  call npm run build
  if errorlevel 1 ( echo Build failed. & pause & exit /b 1 )
)

echo.
echo Starting Virtual Closet at http://127.0.0.1:3000
echo Bound to localhost only. For another device, set VC_ACCESS_CODE and see README.
call npm start -- -H 127.0.0.1 -p 3000
