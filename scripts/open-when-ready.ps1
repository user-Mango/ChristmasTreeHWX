# Waits until the local server answers, then opens the page in Chrome (or the system default browser).
# Called by start.bat.  Usage: powershell -NoProfile -ExecutionPolicy Bypass -File scripts\open-when-ready.ps1 [-Url http://127.0.0.1:5173/] [-CheckOnly]
#   -CheckOnly  wait for the server and report, but do not open a browser (used by automated checks)
param([string]$Url = 'http://127.0.0.1:5173/', [switch]$CheckOnly)

$port = ([uri]$Url).Port
$chromePaths = @(
    "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
    "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
    "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe"
)
$chrome = $chromePaths | Where-Object { Test-Path $_ } | Select-Object -First 1

function Test-PortOpen([int]$Port) {
    # Bounded connect attempt: Windows can take tens of seconds to report a refused loopback connection,
    # which would stretch "40 seconds" into many minutes when the server never comes up.
    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $pending = $client.BeginConnect('127.0.0.1', $Port, $null, $null)
        if (-not $pending.AsyncWaitHandle.WaitOne(400)) { return $false }
        $client.EndConnect($pending)
        return $true
    } catch {
        return $false
    } finally {
        $client.Close()
    }
}

# Up to 40 seconds: installing dependencies or a cold start can take a while.
$deadline = (Get-Date).AddSeconds(40)
while ((Get-Date) -lt $deadline) {
    if (Test-PortOpen $port) {
        if ($CheckOnly) {
            Write-Output "server ready at $Url (browser not opened: -CheckOnly)"
        } elseif ($chrome) {
            Start-Process -FilePath $chrome -ArgumentList $Url
        } else {
            Start-Process $Url
        }
        exit 0
    }
    Start-Sleep -Milliseconds 500
}
Write-Output "the server did not start within 40 seconds ($Url)"
exit 1
