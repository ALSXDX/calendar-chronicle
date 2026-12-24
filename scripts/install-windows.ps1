param(
    [Parameter(Mandatory = $true, HelpMessage = "SillyTavern root folder (contains server.js)")]
    [string]$SillyTavernPath,
    [string]$UserName = "default-user"
)

$ErrorActionPreference = "Stop"
$PackageDir = Split-Path -Parent $PSScriptRoot
$StDir = (Resolve-Path -LiteralPath $SillyTavernPath).Path

if (-not (Test-Path -LiteralPath (Join-Path $StDir "server.js"))) {
    throw "server.js was not found in $StDir. Pass the SillyTavern root folder as -SillyTavernPath."
}

$UserDir = Join-Path $StDir ("data\" + $UserName)
if (-not (Test-Path -LiteralPath $UserDir)) {
    throw "User data folder not found: $UserDir. Use -UserName to choose another SillyTavern user."
}

$ExtDir = Join-Path $UserDir "extensions\calendar-chronicle"
$WorldDir = Join-Path $UserDir "worlds"
New-Item -ItemType Directory -Path $ExtDir, $WorldDir -Force | Out-Null

foreach ($file in "manifest.json", "index.js", "package.json", "settings.html", "style.css", "README.md", "THIRD_PARTY_NOTICES.md") {
    Copy-Item -LiteralPath (Join-Path $PackageDir $file) -Destination (Join-Path $ExtDir $file) -Force
}
foreach ($dir in "src", "docs") {
    $target = Join-Path $ExtDir $dir
    New-Item -ItemType Directory -Path $target -Force | Out-Null
    Copy-Item -Path (Join-Path $PackageDir ($dir + "\*")) -Destination $target -Recurse -Force
}

# Keep this script ASCII-only so Windows PowerShell 5.1 can read it without a BOM.
$WorldBookName = ([string][char]0x65F6) + [char]0x5E8F + [char]0x518C + ".json"
$WorldBookSource = Join-Path $PackageDir ("worldbook\" + $WorldBookName)
Copy-Item -LiteralPath $WorldBookSource -Destination (Join-Path $WorldDir $WorldBookName) -Force

Write-Host "Installed:"
Write-Host "  Extension: $ExtDir"
Write-Host "  Worldbook: $WorldDir\$WorldBookName"
Write-Host ""
Write-Host "Restart SillyTavern and hard-refresh the browser page (Ctrl + F5)."
