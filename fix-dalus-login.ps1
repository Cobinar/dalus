# fix-dalus-login.ps1
#
# Applies the two OAuth callback fixes to a local dalus-main checkout:
#   1. Endpoint: https://8bnk.dalus.cobinar.com/api/auth/callback
#              -> https://8bnk.dalus.cobinar.com/api/login/callback
#      (the worker's router only defines POST /api/login/callback)
#   2. Property: data.ssoCode || data.code || data.sso_code
#              -> data.ssoCode
#      (the worker's handler returns { ok, user, ssoCode } - never code/sso_code)
#
# Place this file (and fix-dalus-login.bat) inside, or one level above,
# your dalus-main folder, then run the .bat. This script searches
# recursively from its own location for login\callback.html and
# auth\callback\index.html and patches whichever it finds.

$root = $PSScriptRoot

$oldEndpoint = "https://8bnk.dalus.cobinar.com/api/auth/callback"
$newEndpoint = "https://8bnk.dalus.cobinar.com/api/login/callback"
$oldProperty = "code: data.ssoCode || data.code || data.sso_code, user: data.user"
$newProperty = "code: data.ssoCode, user: data.user"

$targets = @(
    @{ Relative = "login\callback.html";     FixProperty = $true },
    @{ Relative = "auth\callback\index.html"; FixProperty = $false }
)

$totalFound = 0

foreach ($target in $targets) {
    $leaf = Split-Path $target.Relative -Leaf

    $candidates = Get-ChildItem -Path $root -Recurse -File -Filter $leaf -ErrorAction SilentlyContinue |
        Where-Object {
            $_.FullName -notmatch '\\node_modules\\' -and
            $_.FullName -notmatch '\\\.git\\' -and
            $_.FullName -notmatch '\\\.wrangler\\' -and
            $_.FullName.EndsWith($target.Relative)
        }

    foreach ($file in $candidates) {
        $totalFound++
        $text = [System.IO.File]::ReadAllText($file.FullName)
        $changed = $false

        if ($text.Contains($oldEndpoint)) {
            $text = $text.Replace($oldEndpoint, $newEndpoint)
            $changed = $true
            Write-Host "  [fixed] endpoint path      $($file.FullName)"
        } elseif ($text.Contains($newEndpoint)) {
            Write-Host "  [ok]    endpoint already correct  $($file.FullName)"
        } else {
            Write-Host "  [skip]  endpoint line not found (file differs from expected)  $($file.FullName)"
        }

        if ($target.FixProperty) {
            if ($text.Contains($oldProperty)) {
                $text = $text.Replace($oldProperty, $newProperty)
                $changed = $true
                Write-Host "  [fixed] ssoCode property   $($file.FullName)"
            } elseif ($text.Contains($newProperty)) {
                Write-Host "  [ok]    property already correct  $($file.FullName)"
            } else {
                Write-Host "  [skip]  property line not found (file differs from expected)  $($file.FullName)"
            }
        }

        if ($changed) {
            $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
            [System.IO.File]::WriteAllText($file.FullName, $text, $utf8NoBom)
        }
    }
}

Write-Host ""
if ($totalFound -eq 0) {
    Write-Host "Didn't find login\callback.html or auth\callback\index.html under:"
    Write-Host "  $root"
    Write-Host "Move this script inside (or one level above) your dalus-main folder and run it again."
} else {
    Write-Host "Checked $totalFound file(s)."
}
