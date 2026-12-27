; Built by installer/build.sh. Installs for one user, without admin rights.
Unicode true
!include MUI2.nsh
!include LogicLib.nsh
!include x64.nsh
!include FileFunc.nsh

Name "HiveMind"
OutFile "${OUT}"
RequestExecutionLevel user
InstallDir "$LOCALAPPDATA\Programs\HiveMind"
SetCompressor /SOLID lzma
BrandingText "HiveMind ${VERSION}"
VIProductVersion "${VERSION}.0"
VIAddVersionKey ProductName "HiveMind"
VIAddVersionKey FileDescription "HiveMind Setup"
VIAddVersionKey FileVersion "${VERSION}"
VIAddVersionKey ProductVersion "${VERSION}"
VIAddVersionKey LegalCopyright ""

!define KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\HiveMind"
!define MUI_ICON "hivemind.ico"
!define MUI_UNICON "hivemind.ico"
!define MUI_ABORTWARNING
!define MUI_WELCOMEPAGE_TITLE "Install HiveMind"
!define MUI_WELCOMEPAGE_TEXT "This puts HiveMind on your PC, with a shortcut on your desktop.$\r$\n$\r$\nIf Git is missing, Setup installs it too. Windows may ask for your permission.$\r$\n$\r$\nAfter that, HiveMind opens and you choose your project folder."
!define MUI_FINISHPAGE_TITLE "HiveMind is ready"
!define MUI_FINISHPAGE_TEXT "Next, choose your project folder. HiveMind sets up the rest."
!define MUI_FINISHPAGE_RUN
!define MUI_FINISHPAGE_RUN_TEXT "Open HiveMind and choose a folder"
!define MUI_FINISHPAGE_RUN_FUNCTION Launch
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

Function Launch
  ExecShell "" "$DESKTOP\HiveMind.lnk"
FunctionEnd

; Windows locks the files of a program that runs.
!macro CloseFirst un
Function ${un}CheckFree
  ${If} ${FileExists} "$1"
    ClearErrors
    FileOpen $0 "$1" a
    ${If} ${Errors}
      StrCpy $2 "1"
    ${Else}
      FileClose $0
    ${EndIf}
  ${EndIf}
FunctionEnd
Function ${un}CloseFirst
  again:
  StrCpy $2 ""
  StrCpy $1 "$INSTDIR\app\HiveMind.exe"
  Call ${un}CheckFree
  StrCpy $1 "$INSTDIR\app\resources\node.exe"
  Call ${un}CheckFree
  StrCpy $1 "$INSTDIR\node.exe"
  Call ${un}CheckFree
  ${If} $2 == "1"
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "HiveMind is still open. Close it, then press Retry." /SD IDCANCEL IDRETRY again
    SetErrorLevel 3
    Abort "HiveMind is still open."
  ${EndIf}
FunctionEnd
!macroend
!insertmacro CloseFirst ""
!insertmacro CloseFirst "un."

; Leaves "1" in $1 when Git is there.
Function FindGit
  StrCpy $1 ""
  nsExec::Exec '"$SYSDIR\where.exe" git.exe'
  Pop $0
  ${If} $0 == 0
  ${OrIf} ${FileExists} "$PROGRAMFILES64\Git\cmd\git.exe"
  ${OrIf} ${FileExists} "$LOCALAPPDATA\Programs\Git\cmd\git.exe"
    StrCpy $1 "1"
  ${EndIf}
FunctionEnd

Function .onInit
  ${IfNot} ${RunningX64}
    MessageBox MB_ICONSTOP "HiveMind needs a 64-bit Windows." /SD IDOK
    Abort
  ${EndIf}
  ; Fixed, so removing it later can never touch another folder.
  StrCpy $INSTDIR "$LOCALAPPDATA\Programs\HiveMind"
FunctionEnd
Function un.onInit
  StrCpy $INSTDIR "$LOCALAPPDATA\Programs\HiveMind"
FunctionEnd

Section
  Call CloseFirst
  RMDir /r "$INSTDIR\app"
  SetOutPath "$INSTDIR"
  ; Left over from version 0.1, which ran in the browser.
  Delete "$INSTDIR\node.exe"
  Delete "$INSTDIR\NODE-LICENSE.txt"
  File "hivemind.ico"
  SetOutPath "$INSTDIR\app"
  File /r "${STAGE}/*.*"

  Call FindGit
  ${If} $1 == ""
    DetailPrint "Installing Git. This can take a few minutes."
    nsExec::ExecToLog '"$LOCALAPPDATA\Microsoft\WindowsApps\winget.exe" install --id Git.Git --exact --source winget --silent --accept-source-agreements --accept-package-agreements'
    Pop $0
    Call FindGit
    ${If} $1 == ""
      MessageBox MB_OK|MB_ICONINFORMATION "Git could not be installed by itself. The download page opens now. Install it, then open HiveMind." /SD IDOK
      ${IfNot} ${Silent}
        ExecShell "open" "https://git-scm.com/download/win"
      ${EndIf}
    ${EndIf}
  ${EndIf}

  SetOutPath "$PROFILE" ; where the shortcuts start
  CreateShortCut "$DESKTOP\HiveMind.lnk" "$INSTDIR\app\HiveMind.exe" "" "$INSTDIR\hivemind.ico" 0 SW_SHOWNORMAL "" "Work on one project together, each with your own AI"
  CreateShortCut "$SMPROGRAMS\HiveMind.lnk" "$INSTDIR\app\HiveMind.exe" "" "$INSTDIR\hivemind.ico" 0 SW_SHOWNORMAL "" "Work on one project together, each with your own AI"

  WriteUninstaller "$INSTDIR\uninstall.exe"
  WriteRegStr HKCU "${KEY}" DisplayName "HiveMind"
  WriteRegStr HKCU "${KEY}" DisplayVersion "${VERSION}"
  WriteRegStr HKCU "${KEY}" DisplayIcon "$INSTDIR\hivemind.ico"
  WriteRegStr HKCU "${KEY}" UninstallString '"$INSTDIR\uninstall.exe"'
  WriteRegStr HKCU "${KEY}" QuietUninstallString '"$INSTDIR\uninstall.exe" /S'
  WriteRegDWORD HKCU "${KEY}" NoModify 1
  WriteRegDWORD HKCU "${KEY}" NoRepair 1
  ${GetSize} "$INSTDIR" "/S=0K" $0 $1 $2
  WriteRegDWORD HKCU "${KEY}" EstimatedSize $0
SectionEnd

; Projects and their history in the user folder (.hivemind) stay.
Section Uninstall
  Call un.CloseFirst
  RMDir /r "$INSTDIR\app"
  Delete "$INSTDIR\node.exe"
  Delete "$INSTDIR\NODE-LICENSE.txt"
  Delete "$INSTDIR\hivemind.ico"
  Delete "$INSTDIR\uninstall.exe"
  RMDir "$INSTDIR"
  RMDir /r "$PROFILE\.hivemind\updates"
  RMDir /r "$PROFILE\.hivemind\queen"
  Delete "$DESKTOP\HiveMind.lnk"
  Delete "$SMPROGRAMS\HiveMind.lnk"
  DeleteRegKey HKCU "${KEY}"
SectionEnd
