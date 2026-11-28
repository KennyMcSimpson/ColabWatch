$ErrorActionPreference = "Stop"

$Title = $env:COLAB_WATCH_NOTIFY_TITLE
$Body = $env:COLAB_WATCH_NOTIFY_BODY

if ([string]::IsNullOrWhiteSpace($Title)) {
    $Title = "ColabWatch"
}
if ($null -eq $Body) {
    $Body = ""
}

try {
    [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
    [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null

    $escTitle = [System.Security.SecurityElement]::Escape($Title)
    $escBody = [System.Security.SecurityElement]::Escape($Body)

    $xmlStr = @"
<toast duration="long">
  <visual>
    <binding template="ToastGeneric">
      <text>$escTitle</text>
      <text>$escBody</text>
    </binding>
  </visual>
  <audio src="ms-winsoundevent:Notification.Default" />
</toast>
"@

    $xmlDoc = New-Object Windows.Data.Xml.Dom.XmlDocument
    $xmlDoc.LoadXml($xmlStr)
    $toast = [Windows.UI.Notifications.ToastNotification]::new($xmlDoc)
    $appId = "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe"
    $notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId)
    $notifier.Show($toast)
    Write-Output "WINRT_TOAST_OK"
    exit 0
} catch {
    try {
        [System.Media.SystemSounds]::Exclamation.Play()
        Write-Output "SOUND_FALLBACK_OK"
        exit 0
    } catch {
        Write-Error $_.Exception.Message
        exit 1
    }
}
