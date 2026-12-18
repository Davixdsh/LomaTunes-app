; LomaTunes for Windows - NSIS installer, same family as LomaTube:
; MUI2, per-user (no UAC), nine languages with English fallback,
; update in place, Start Menu shortcut, optional desktop shortcut
; (unchecked by default), run after install, unsigned.
;
; Online build (/DONLINE): small setup; downloads only what is
; missing -- Windows App SDK Runtime 1.8 from the official aka.ms
; link (Authenticode verified) and the embedded-Python payload from
; Davixdsh/LomaTunes-Python-dependances (SHA-256 pinned, verified).
; Offline build: runtime installer embedded, Python in distribution.
; User data in %LOCALAPPDATA%\LomaTunes survives update/uninstall;
; only disposable cache folders are cleared on install.
;
; Build: makensis /DVERSION=0.3.1 /DDISTDIR=..\dist\LomaTunes ^
;   /DOUTFILE=Output\LomaTunes-Setup-0.3.1.exe /DONLINE ^
;   /DPYTHON_URL=<url> /DPYTHON_SHA256=<sha256> LomaTunes.nsi

Unicode True
ManifestDPIAware True
ManifestDPIAwareness PerMonitorV2
SetCompressor /SOLID lzma

!ifndef VERSION
  !define VERSION "0.3.1"
!endif
!ifndef DISTDIR
  !define DISTDIR "..\dist\LomaTunes"
!endif
!ifndef OUTFILE
  !define OUTFILE "Output\LomaTunes-Setup-${VERSION}.exe"
!endif
!ifdef ONLINE
  !ifndef PYTHON_URL
    !error "PYTHON_URL is required for the online installer"
  !endif
  !ifndef PYTHON_SHA256
    !error "PYTHON_SHA256 is required for the online installer"
  !endif
!endif

!define PRODUCTNAME "LomaTunes"
!define PUBLISHER "ThisIsLoma"
!define EXENAME "LomaTunes.exe"
!define UNINSTKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\LomaTunes"
!define ICONFILE "..\windows\LomaTunesWindows\LomaTunesWindows.ico"

!include MUI2.nsh
!include FileFunc.nsh
!include LogicLib.nsh

Name "${PRODUCTNAME}"
BrandingText "${PUBLISHER}"
OutFile "${OUTFILE}"
InstallDir "$LOCALAPPDATA\Programs\LomaTunes"
RequestExecutionLevel user
ShowInstDetails show
ShowUninstDetails show

VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "${PRODUCTNAME}"
VIAddVersionKey "FileDescription" "${PRODUCTNAME} Setup"
VIAddVersionKey "CompanyName" "${PUBLISHER}"
VIAddVersionKey "LegalCopyright" "${PUBLISHER}"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"

!define MUI_ICON "${ICONFILE}"
!define MUI_UNICON "${ICONFILE}"
!define MUI_ABORTWARNING
!define MUI_FINISHPAGE_NOAUTOCLOSE
!define MUI_FINISHPAGE_RUN "$INSTDIR\${EXENAME}"
!define MUI_FINISHPAGE_SHOWREADME
!define MUI_FINISHPAGE_SHOWREADME_TEXT "$(createDesktop)"
!define MUI_FINISHPAGE_SHOWREADME_FUNCTION CreateDesktopShortcut
; Desktop shortcut is opt-in, unchecked by default.
!define MUI_FINISHPAGE_SHOWREADME_NOTCHECKED

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "English"
!insertmacro MUI_LANGUAGE "PortugueseBR"
!insertmacro MUI_LANGUAGE "Spanish"
!insertmacro MUI_LANGUAGE "French"
!insertmacro MUI_LANGUAGE "German"
!insertmacro MUI_LANGUAGE "Italian"
!insertmacro MUI_LANGUAGE "Japanese"
!insertmacro MUI_LANGUAGE "Korean"
!insertmacro MUI_LANGUAGE "SimpChinese"
!insertmacro MUI_RESERVEFILE_LANGDLL

LangString createDesktop ${LANG_ENGLISH} "Create desktop shortcut"
LangString createDesktop ${LANG_PORTUGUESEBR} "Criar atalho na área de trabalho"
LangString createDesktop ${LANG_SPANISH} "Crear acceso directo en el escritorio"
LangString createDesktop ${LANG_FRENCH} "Créer un raccourci sur le bureau"
LangString createDesktop ${LANG_GERMAN} "Desktop-Verknüpfung erstellen"
LangString createDesktop ${LANG_ITALIAN} "Crea collegamento sul desktop"
LangString createDesktop ${LANG_JAPANESE} "デスクトップショートカットを作成"
LangString createDesktop ${LANG_KOREAN} "바탕 화면 바로 가기 만들기"
LangString createDesktop ${LANG_SIMPCHINESE} "创建桌面快捷方式"

Var DesktopIcon

Function CreateDesktopShortcut
  CreateShortCut "$DESKTOP\${PRODUCTNAME}.lnk" "$INSTDIR\${EXENAME}" "" "$INSTDIR\LomaTunes.ico"
FunctionEnd

Function .onInit
  StrCpy $DesktopIcon "0"
  ${GetParameters} $R1
  ${GetOptions} $R1 "/DESKTOPICON=" $R2
  ${IfNot} ${Errors}
    StrCpy $DesktopIcon $R2
  ${EndIf}
  ; Update in place over a previous installation.
  ReadRegStr $R0 HKCU "${UNINSTKEY}" "InstallLocation"
  ${If} $R0 != ""
    StrCpy $INSTDIR $R0
  ${EndIf}
FunctionEnd

Section "Install"
  nsExec::ExecToLog 'taskkill /IM "${EXENAME}" /F'
  Sleep 500
  SetOutPath "$INSTDIR"
  File /r "${DISTDIR}\*.*"

  ; Prerequisites + Python payload (online download or offline).
  SetOutPath "$TEMP"
  File "install-prerequisites.ps1"
!ifdef ONLINE
  nsExec::ExecToStack '"$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$TEMP\install-prerequisites.ps1" -Mode online -Destination "$INSTDIR" -PythonUrl "${PYTHON_URL}" -PythonSha256 "${PYTHON_SHA256}"'
!else
  File /oname=windowsappruntimeinstall-x64.exe "prereqs\windowsappruntimeinstall-x64.exe"
  nsExec::ExecToStack '"$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$TEMP\install-prerequisites.ps1" -Mode offline -Destination "$INSTDIR" -OfflineRuntimeInstaller "$TEMP\windowsappruntimeinstall-x64.exe"'
!endif
  Pop $0
  Pop $2
  DetailPrint "$2"
  ${If} $0 != 0
    MessageBox MB_ICONSTOP|MB_OK "Could not install the required components. Check the internet connection and try again." /SD IDOK
    Abort
  ${EndIf}
  IfFileExists "$INSTDIR\python\python312.dll" +2
    Abort "Python components are incomplete."

  CreateDirectory "$SMPROGRAMS"
  CreateShortCut "$SMPROGRAMS\${PRODUCTNAME}.lnk" "$INSTDIR\${EXENAME}" "" "$INSTDIR\LomaTunes.ico"
  ${If} $DesktopIcon == "1"
    Call CreateDesktopShortcut
  ${EndIf}

  WriteUninstaller "$INSTDIR\uninstall.exe"
  WriteRegStr HKCU "${UNINSTKEY}" "DisplayName" "${PRODUCTNAME}"
  WriteRegStr HKCU "${UNINSTKEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${UNINSTKEY}" "Publisher" "${PUBLISHER}"
  WriteRegStr HKCU "${UNINSTKEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTKEY}" "DisplayIcon" "$INSTDIR\LomaTunes.ico"
  WriteRegStr HKCU "${UNINSTKEY}" "UninstallString" '"$INSTDIR\uninstall.exe"'
  WriteRegDWORD HKCU "${UNINSTKEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINSTKEY}" "NoRepair" 1
  ${GetSize} "$INSTDIR" "/S=0K" $0 $1 $2
  WriteRegDWORD HKCU "${UNINSTKEY}" "EstimatedSize" $0

  ; Disposable caches only; user data preserved.
  RMDir /r "$LOCALAPPDATA\LomaTunes\audio_cache"
  RMDir /r "$LOCALAPPDATA\LomaTunes\video_cache"
  RMDir /r "$LOCALAPPDATA\LomaTunes\cache"
  RMDir /r "$INSTDIR\python-app\ytdlp\__pycache__"
  CreateDirectory "$LOCALAPPDATA\LomaTunes"
  FileOpen $0 "$LOCALAPPDATA\LomaTunes\installed-version.txt" w
  FileWrite $0 "${VERSION}"
  FileClose $0
SectionEnd

Section "Uninstall"
  nsExec::ExecToLog 'taskkill /IM "${EXENAME}" /F'
  Sleep 500
  Delete "$SMPROGRAMS\${PRODUCTNAME}.lnk"
  Delete "$DESKTOP\${PRODUCTNAME}.lnk"
  RMDir /r "$INSTDIR"
  DeleteRegKey HKCU "${UNINSTKEY}"
  ; User data kept by default; ask only when interactive.
  ${IfNot} ${Silent}
    MessageBox MB_YESNO|MB_DEFBUTTON2 "Remove user data too (settings, cache and downloads)?" /SD IDNO IDNO keepData
    RMDir /r "$LOCALAPPDATA\LomaTunes"
    keepData:
  ${EndIf}
SectionEnd
