# run-npm-all.ps1
# Stops immediately if any command fails

$ErrorActionPreference = "Stop"

$commands = @(
    "npm install",
    "npm run format",
    "npm run lint",
    "npm test",
    "npm start"
)

foreach ($cmd in $commands) {
    Write-Host "Running: $cmd"
    & powershell -NoProfile -Command $cmd

    if ($LASTEXITCODE -ne 0) {
        Write-Error "Command failed: $cmd"
        exit $LASTEXITCODE
    }
}

Write-Host "All npm commands completed successfully."