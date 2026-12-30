# Windows notification when the on-track check (check_track.mjs -> french-data/health.json) found something.
# It stays on screen until you close it. The same findings are not repeated for 7 days; the app's home screen
# shows them as long as they last.   -Test: show a sample   -File: another health.json
param([switch]$Test, [string]$File)

$Data = Join-Path (Split-Path (Split-Path $PSScriptRoot)) "french-data"
if (-not $File) { $File = Join-Path $Data "health.json" }
$stamp = Join-Path $Data "imports\logs\last_notice.json"
if ($Test) { $items = @([pscustomobject]@{ k = "test"; text = "Test: this is how the on-track check speaks up." }) }
else {
    if (-not (Test-Path $File)) { return }
    $items = @((Get-Content $File -Raw -Encoding UTF8 | ConvertFrom-Json).items)
    if (-not $items.Count) { Remove-Item $stamp -ErrorAction SilentlyContinue; return }
    $keys = ($items | ForEach-Object { $_.k }) -join ","
    if (Test-Path $stamp) {
        $last = Get-Content $stamp -Raw | ConvertFrom-Json
        $new = @($items | Where-Object { ($last.keys -split ",") -notcontains $_.k })
        if (-not $new.Count -and ((Get-Date) - [datetime]$last.t).TotalDays -lt 7) { return }
    }
}
$text = ($items | Select-Object -First 3 | ForEach-Object { $_.text }) -join "`n"
if ($items.Count -gt 3) { $text += "`n+ $($items.Count - 3) more in the app" }
$text = [Security.SecurityElement]::Escape($text)
[void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
[void][Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom, ContentType = WindowsRuntime]
$xml = New-Object Windows.Data.Xml.Dom.XmlDocument
$xml.LoadXml("<toast scenario='reminder'><visual><binding template='ToastGeneric'><text>French Trainer: not on track</text><text>$text</text></binding></visual><actions><action content='OK' arguments='dismiss' activationType='system'/></actions></toast>")
$app = "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe"
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app).Show((New-Object Windows.UI.Notifications.ToastNotification $xml))
if (-not $Test) { @{ keys = $keys; t = (Get-Date -Format s) } | ConvertTo-Json -Compress | Out-File $stamp -Encoding ascii }
"notification shown: $($items.Count) finding(s)"
