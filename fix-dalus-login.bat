@echo off
setlocal

echo Applying dalus login callback fixes...
echo  - fixing the token exchange endpoint path
echo  - fixing the ssoCode property extraction
echo.

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0fix-dalus-login.ps1"

echo.
echo Done. Redeploy dalus-main whenever you're ready.
pause
