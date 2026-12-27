# Installs HiveMind for real, opens the app from the desktop shortcut, picks a folder in the Windows folder window,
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

$running = "$env:USERPROFILE\.hivemind\running.json"
$ui = [System.Windows.Automation.AutomationElement]
function Find($root, $scope, $property, $value) { $root.FindFirst($scope, (New-Object System.Windows.Automation.PropertyCondition $property, $value)) }
function Engines { @(Get-Process node -ErrorAction SilentlyContinue | Where-Object { $_.Path -like "$dir*" }) }

# Like a user: from the desktop, look, close.
Start-Process $link
Wait-For 'the engine' { Test-Path $running } | Out-Null
$main = Wait-For 'the HiveMind window' { Get-Process HiveMind -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowTitle -eq 'HiveMind' } | Select-Object -First 1 }
Start-Sleep 3
Shot 'desktop-app'
if ((Engines)[0].MainWindowHandle -ne 0) { throw 'The engine shows a window of its own' }
$busy = Start-Process $Setup '/S' -Wait -PassThru
if ($busy.ExitCode -eq 0) { throw 'Setup replaced files while HiveMind was open' }
$main.CloseMainWindow() | Out-Null
Wait-For 'everything to stop' { !(Engines) -and !(Get-Process HiveMind -ErrorAction SilentlyContinue) -and !(Test-Path $running) } | Out-Null
'Opened from the shortcut and closed'

# A pretend release, so the app can update itself. Same files, higher version.
$code = "$env:RUNNER_TEMP\release"
New-Item -ItemType Directory $code | Out-Null
Copy-Item "$dir\app\resources\server" "$code\update" -Recurse
$about = "$code\update\package.json"
[IO.File]::WriteAllText($about, ([IO.File]::ReadAllText($about) -replace '"version": "[^"]+"', '"version": "99.0.0"'))
git -C $code init -q -b main; git -C $code config core.autocrlf false; git -C $code add -A -f
git -C $code -c user.name=T -c user.email=t@t commit -q -m release
if ($LASTEXITCODE -ne 0) { throw 'Could not make the pretend release' }
$env:HIVEMIND_UPDATE_REPO = $code

$exe = (New-Object -ComObject WScript.Shell).CreateShortcut($link).TargetPath
Start-Process $exe '--remote-debugging-port=9333'
Wait-For 'the engine' { Test-Path $running } | Out-Null

$page = Start-Process node "installer\check-page.mjs http://127.0.0.1:9333 `"$shots`"" -PassThru -NoNewWindow
$null = $page.Handle # without this, PowerShell forgets the exit code
$window = Wait-For 'the folder window' { Find $ui::RootElement 'Descendants' $ui::NameProperty 'Choose a project folder' }
Start-Sleep 1
Shot 'folder-window'
# Plain window messages: they work the same on every Windows version.
Add-Type -Namespace Hive -Name Win -MemberDefinition @'
[DllImport("user32.dll")] public static extern IntPtr GetDlgItem(IntPtr window, int id);
[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr SendMessageW(IntPtr window, uint message, IntPtr w, string text);
[DllImport("user32.dll")] public static extern bool PostMessageW(IntPtr window, uint message, IntPtr w, IntPtr l);
'@
$h = [IntPtr]$window.Current.NativeWindowHandle
$box = [Hive.Win]::GetDlgItem($h, 1152); $button = [Hive.Win]::GetDlgItem($h, 1)
if ($box -eq 0 -or $button -eq 0) { Shot 'failed'; throw 'The folder window looks different' }
[Hive.Win]::SendMessageW($box, 0x0C, 0, $project) | Out-Null
Start-Sleep 1; Shot 'folder-typed'
[Hive.Win]::PostMessageW($button, 0xF5, 0, 0) | Out-Null
if (!$page.WaitForExit(150000)) { Shot 'failed'; throw 'The page check hangs' }
if ($page.ExitCode -ne 0) { Shot 'failed'; throw 'The page check failed' }
if (!(Test-Path "$project\INSTRUCTIONS.md")) { throw 'The project was not set up' }

Wait-For 'HiveMind to quit' { !(Test-Path $running) -and !(Engines) -and !(Get-Process HiveMind -ErrorAction SilentlyContinue) } | Out-Null
Start-Sleep 2
# Two broken releases: one whose window fails, one whose engine fails. The app has to go back to the last good one.
$versions = "$env:USERPROFILE\.hivemind\updates\versions"
foreach ($bad in '99.0.1', '99.0.2') {
  Copy-Item "$versions\99.0.0" "$versions\$bad" -Recurse
  $about = "$versions\$bad\package.json"
  [IO.File]::WriteAllText($about, ([IO.File]::ReadAllText($about) -replace '99\.0\.0', $bad))
}
Set-Content "$versions\99.0.1\dist\cli.js" 'throw new Error("broken engine")'
Set-Content "$versions\99.0.2\window.cjs" 'throw new Error("broken window")'
Start-Process $link
Wait-For 'the last good version' { (Test-Path $running) -and (Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match '99\.0\.0' }) } 60 | Out-Null
$main = Wait-For 'its window' { Get-Process HiveMind -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowTitle -eq 'HiveMind' } | Select-Object -First 1 }
$tries = Get-Content "$env:USERPROFILE\.hivemind\updates\tries.json" | ConvertFrom-Json
if ($tries.'99.0.1' -lt 2 -or $tries.'99.0.2' -lt 2) { throw 'The broken versions were not tried and given up' }
$main.CloseMainWindow() | Out-Null
Wait-For 'HiveMind to quit' { !(Test-Path $running) -and !(Engines) -and !(Get-Process HiveMind -ErrorAction SilentlyContinue) } | Out-Null
Start-Sleep 2
'Went back from two broken updates'

# The switch to Queen Bee and back, with a pretend GitHub. HiveMind.exe opens Queen Bee by itself after the restart.
$env:HIVEMIND_QUEEN_FEED = 'http://127.0.0.1:8899/queen.json'
# Lets the check into Queen Bee's window. The variable may not count for an administrator, which the build PC is, so also the registry.
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--remote-debugging-port=9334'
$policy = 'HKLM:\Software\Policies\Microsoft\Edge\WebView2\AdditionalBrowserArguments'
New-Item $policy -Force | Out-Null
Set-ItemProperty $policy 'HiveMind Queen Bee.exe' '--remote-debugging-port=9334'
function Explain {
  Shot 'failed'
  Get-Process HiveMind*, msedgewebview2 -ErrorAction SilentlyContinue | Format-Table Id, ProcessName, MainWindowTitle, Responding -AutoSize | Out-String -Width 200
  Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" | ForEach-Object { $_.CommandLine } | Where-Object { $_ -notmatch '--type=' } | Out-String -Width 2000
}
Start-Process $exe '--remote-debugging-port=9333'
$page = Start-Process node "installer\check-queen.mjs `"$((Get-Item HiveMind-Queen-Bee-win32-x64.exe).FullName)`" `"$shots`"" -PassThru -NoNewWindow
$null = $page.Handle
$window = Wait-For 'the folder window of Queen Bee' { if ($page.HasExited) { Explain | Out-Host; throw 'The Queen Bee check ended early' }; Find $ui::RootElement 'Descendants' $ui::NameProperty 'Choose a project folder' } 150
Start-Sleep 1; Shot 'queen-folder-window'
[Hive.Win]::PostMessageW([Hive.Win]::GetDlgItem([IntPtr]$window.Current.NativeWindowHandle, 2), 0xF5, 0, 0) | Out-Null
if (!$page.WaitForExit(90000)) { Explain; throw 'The Queen Bee check hangs' }
if ($page.ExitCode -ne 0) { Explain; throw 'The Queen Bee check failed' }
$main = Wait-For 'regular HiveMind' { if (Test-Path $running) { Get-Process HiveMind -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowTitle -eq 'HiveMind' } | Select-Object -First 1 } } 60
if (Get-Process 'HiveMind Queen Bee' -ErrorAction SilentlyContinue) { throw 'Queen Bee is still running' }
if (!(Engines)) { throw 'This is not regular HiveMind' }
Start-Sleep 2; Shot 'went-back'
$main.CloseMainWindow() | Out-Null
Wait-For 'HiveMind to quit' { !(Test-Path $running) -and !(Engines) -and !(Get-Process HiveMind* -ErrorAction SilentlyContinue) } | Out-Null
Start-Sleep 2
'Upgraded to Queen Bee and went back'

$p = Start-Process "$dir\uninstall.exe" '/S' -PassThru -Wait
Wait-For 'removal' { !(Test-Path "$dir") -and !(Test-Path $link) } | Out-Null
if (!(Test-Path "$project\index.html") -or !(Get-ChildItem "$env:USERPROFILE\.hivemind\history")) { throw 'Removing HiveMind touched the project' }
'Removed. The project and its history are still there.'
