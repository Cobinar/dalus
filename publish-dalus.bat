@echo off
echo 🚀 Preparing to publish new @cobinar/dalus version...

:: Navigate to your exact project directory
cd /d "D:\Downloads\daluss"

echo.
echo 🔐 Checking npm authentication...
call npm whoami >nul 2>&1
if %ERRORLEVEL% neq 0 (
    echo ⚠️ Your npm session expired. 
    echo Please log in to your npm account - press ENTER to open browser.
    call npm login
) else (
    echo ✅ Authenticated successfully.
)

echo.
echo 📦 Bumping version...
call npm version patch

echo.
echo ☁️ Publishing to npm - waiting for auth token if 2FA is required...
call npm publish --access public

echo.
echo 🔄 Downloading and forcing install of the latest version...
call npm install -g @cobinar/dalus@latest --force

echo.
echo ✅ Deployment complete!
pause