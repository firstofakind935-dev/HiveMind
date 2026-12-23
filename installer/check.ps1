# Installs HiveMind for real, opens it from the desktop shortcut, picks a folder in the Windows folder window,
# and removes it again. Run by GitHub Actions. Usage: check.ps1 <HiveMind-Setup.exe>
param([string]$Setup)
$ErrorActionPreference = 'Stop'
$shots = New-Item -ItemType Directory -Force shots
Add-Type -AssemblyName System.Windows.Forms, System.Drawing, UIAutomationClient, UIAutomationTypes
function Shot($name) {
  $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
  $bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
  [System.Drawing.Graphics]::FromImage($bmp).CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size)
  $bmp.Save("$shots\$name.png")
}
function Wait-For($what, [scriptblock]$test, $seconds = 40) {
  for ($i = 0; $i -lt $seconds * 4; $i++) { $r = & $test; if ($r) { return $r }; Start-Sleep -Milliseconds 250 }
  Shot 'failed'; throw "Timed out waiting for $what"
}
$dir = "$env:LOCALAPPDATA\Programs\HiveMind"
$link = "$([Environment]::GetFolderPath('Desktop'))\HiveMind.lnk"
$project = "$env:USERPROFILE\My Projects\Bäckerei"
New-Item -ItemType Directory -Force $project | Out-Null
Set-Content "$project\index.html" '<h1>Hi</h1>'

$p = Start-Process $Setup '/S' -Wait -PassThru
if ($p.ExitCode -ne 0) { throw "Setup ended with $($p.ExitCode)" }
if (!(Test-Path $link)) { throw 'No desktop shortcut' }
'Installed'

Start-Process $link
$running = "$env:USERPROFILE\.hivemind\running.json"
Wait-For 'HiveMind to start' { Test-Path $running } | Out-Null
$url = (Get-Content $running | ConvertFrom-Json).url
'Started from the shortcut'

$page = Start-Process node "installer\check-page.mjs `"$url`" `"$shots`"" -PassThru -NoNewWindow
$ui = [System.Windows.Automation.AutomationElement]
function Find($root, $scope, $property, $value) { $root.FindFirst($scope, (New-Object System.Windows.Automation.PropertyCondition $property, $value)) }
$window = Wait-For 'the folder window' { Find $ui::RootElement 'Descendants' $ui::NameProperty 'Choose a project folder' }
Start-Sleep 1
Shot 'folder-window'
$box = Wait-For 'the Folder box' { Find $window 'Descendants' $ui::AutomationIdProperty '1152' }
$box.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).SetValue($project)
$button = Find $window 'Children' $ui::AutomationIdProperty '1'
$button.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
if (!$page.WaitForExit(60000)) { Shot 'failed'; throw 'The page check hangs' }
if ($page.ExitCode -ne 0) { Shot 'failed'; throw 'The page check failed' }
if (!(Test-Path "$project\INSTRUCTIONS.md")) { throw 'The project was not set up' }

Wait-For 'HiveMind to quit' { !(Test-Path $running) } | Out-Null
Start-Sleep 2
$p = Start-Process "$dir\uninstall.exe" '/S' -PassThru -Wait
Wait-For 'removal' { !(Test-Path "$dir\node.exe") -and !(Test-Path $link) } | Out-Null
if (!(Test-Path "$project\index.html") -or !(Get-ChildItem "$env:USERPROFILE\.hivemind\history")) { throw 'Removing HiveMind touched the project' }
'Removed. The project and its history are still there.'
