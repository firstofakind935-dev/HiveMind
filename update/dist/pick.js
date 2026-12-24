import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { findCommand } from './util.js';
/** The normal Windows folder window. The old one is the fallback where compiling is not allowed. */
const WINDOWS = String.raw `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
Add-Type -AssemblyName System.Windows.Forms
$owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true; ShowInTaskbar = $false; Opacity = 0; FormBorderStyle = 'None'; StartPosition = 'CenterScreen'; Width = 1; Height = 1 }
$owner.Show(); $owner.Activate()
$path = $null
try {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class HivePick {
  [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")] class Dialog { }
  [ComImport, Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)] interface IItem {
    void BindToHandler(); void GetParent(); void GetDisplayName(uint kind, [MarshalAs(UnmanagedType.LPWStr)] out string name);
  }
  [ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)] interface IDialog {
    [PreserveSig] int Show(IntPtr owner);
    void SetFileTypes(); void SetFileTypeIndex(); void GetFileTypeIndex(); void Advise(); void Unadvise();
    void SetOptions(uint options); void GetOptions(out uint options);
    void SetDefaultFolder(); void SetFolder(); void GetFolder(); void GetCurrentSelection(); void SetFileName(); void GetFileName();
    void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string title); void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string label); void SetFileNameLabel();
    void GetResult(out IItem item);
  }
  public static string Ask(IntPtr owner) {
    IDialog d = (IDialog)new Dialog();
    uint options; d.GetOptions(out options); d.SetOptions(options | 0x20 | 0x40);
    d.SetTitle("Choose a project folder"); d.SetOkButtonLabel("Use this folder");
    int r = d.Show(owner);
    if (r == unchecked((int)0x800704C7)) return null;
    Marshal.ThrowExceptionForHR(r);
    IItem item; d.GetResult(out item);
    string name; item.GetDisplayName(0x80058000, out name);
    return name;
  }
}
'@
  $path = [HivePick]::Ask($owner.Handle)
} catch {
  $old = New-Object System.Windows.Forms.FolderBrowserDialog -Property @{ Description = 'Choose a project folder'; ShowNewFolderButton = $true }
  if ($old.ShowDialog($owner) -eq 'OK') { $path = $old.SelectedPath }
}
if ($path) { [Console]::Out.Write($path) }
$owner.Close()
`;
/** Opens the system's own folder window. null means the user closed it. */
export function pickFolder(signal) {
    const [file, args] = command();
    return new Promise((resolve, reject) => {
        const child = spawn(file, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], signal });
        let out = '';
        let err = '';
        child.stdout.setEncoding('utf8').on('data', (d) => { out += d; });
        child.stderr.on('data', (d) => { err += d.toString(); });
        child.on('error', () => reject(new Error(FAILED)));
        child.on('close', (code) => {
            const path = out.replace(/^\ufeff/, '').replace(/\r?\n$/, '');
            if (path)
                resolve(path);
            else if (code === 0 || code === 1 && (process.platform === 'linux' || /-128/.test(err)))
                resolve(null);
            else
                reject(new Error(FAILED));
        });
    });
}
const FAILED = 'The folder window did not open. Type the folder\'s path instead.';
function command() {
    if (process.platform === 'win32') {
        return [join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NoLogo', '-STA', '-Command', WINDOWS]];
    }
    if (process.platform === 'darwin')
        return ['/usr/bin/osascript', ['-e', 'activate', '-e', 'POSIX path of (choose folder with prompt "Choose a project folder")']];
    const zenity = findCommand('zenity', '/nowhere');
    if (!zenity)
        throw new Error(FAILED);
    return [zenity.file, ['--file-selection', '--directory', '--title=Choose a project folder']];
}
