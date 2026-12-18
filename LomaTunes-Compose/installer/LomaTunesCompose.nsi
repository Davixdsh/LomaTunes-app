; LomaTunes Compose for Windows - NSIS installer, same family and
; behaviour as the LomaTube TV installer: MUI2, per-user install
; (RequestExecutionLevel user, no UAC), the same nine languages with
; English fallback, update in place over a previous installation,
; Start Menu shortcut, optional desktop shortcut on the finish page,
; run after install, unsigned.
;
; This experimental Compose build installs side by side with the
; React Native LomaTunes: its own folder, registry key, executable
; name and data directory (%LOCALAPPDATA%\LomaTunesComposeData), so it
; never overwrites the production install or its data.
;
; The setup is online for the embedded-CPython payload only: it
; downloads the pinned payload zip from the public
; Davixdsh/LomaTunes-Python-dependances repository, verifies the
; SHA-256 passed at build time and extracts it into the app folder.
; An update whose payload marker already matches skips the download.
; Everything else (Compose app image with bundled JVM, native bridge,
; Python app code) ships inside this setup. No Java, Python, WebView2
; or Windows App SDK needs to be installed by hand.
;
; Build: makensis /DVERSION=0.3.2 /DDISTDIR=<staged dist> ^
;   /DOUTFILE=<setup.exe> /DPYTHON_URL=<url> /DPYTHON_SHA256=<sha256> ^
;   LomaTunesCompose.nsi

Unicode True
ManifestDPIAware True
ManifestDPIAwareness PerMonitorV2
SetCompressor /SOLID lzma

!ifndef VERSION
  !define VERSION "0.3.2"
!endif
!ifndef DISTDIR
  !error "DISTDIR must point at the staged distribution folder"
!endif
!ifndef OUTFILE
  !define OUTFILE "LomaTunes-Compose-Setup-${VERSION}.exe"
!endif
!ifndef PYTHON_URL
  !error "PYTHON_URL is required (see LomaTunes-app-for-Windows/installer/python-payload.json)"
!endif
!ifndef PYTHON_SHA256
  !error "PYTHON_SHA256 is required (see LomaTunes-app-for-Windows/installer/python-payload.json)"
!endif

!define PRODUCTNAME "LomaTunes Compose"
!define PUBLISHER "ThisIsLoma"
!define EXENAME "LomaTunesCompose.exe"
!define UNINSTKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\LomaTunesCompose"
!define ICONFILE "..\..\LomaTunes-app-for-Windows\windows\LomaTunesWindows\LomaTunesWindows.ico"

!include MUI2.nsh
!include FileFunc.nsh
!include LogicLib.nsh

Name "${PRODUCTNAME}"
BrandingText "${PUBLISHER}"
OutFile "${OUTFILE}"
InstallDir "$LOCALAPPDATA\LomaTunesCompose"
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

; Finish page: run the app, plus the desktop-shortcut checkbox in the
; same slot LomaTube's NSIS installer uses.
!define MUI_FINISHPAGE_NOAUTOCLOSE
!define MUI_FINISHPAGE_RUN "$INSTDIR\${EXENAME}"
!define MUI_FINISHPAGE_SHOWREADME
!define MUI_FINISHPAGE_SHOWREADME_TEXT "$(createDesktop)"
!define MUI_FINISHPAGE_SHOWREADME_FUNCTION CreateDesktopShortcut

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_LICENSE "..\LICENSE"
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

; Same nine languages as LomaTube, English first (fallback). No
; language selector: the installer follows the Windows language.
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

Function CreateDesktopShortcut
  CreateShortCut "$DESKTOP\${PRODUCTNAME}.lnk" "$INSTDIR\${EXENAME}" "" "$INSTDIR\LomaTunes.ico"
FunctionEnd

Function .onInit
  ; Update in place: restore the previous install folder, like the
  ; LomaTube installer, instead of asking to uninstall first.
  ReadRegStr $R0 HKCU "${UNINSTKEY}" "InstallLocation"
  ${If} $R0 != ""
    StrCpy $INSTDIR $R0
  ${EndIf}
FunctionEnd

Function CloseRunningApp
  ; The Compose launcher and its JVM hold the jars/DLLs open.
  nsExec::ExecToLog 'taskkill /IM "${EXENAME}" /F'
  Sleep 500
FunctionEnd

Function InstallPythonPayload
  ; Skip the ~21 MB download when the installed payload already
  ; matches the pinned SHA-256 (marker written after extraction).
  IfFileExists "$INSTDIR\python\.payload-sha256" 0 download
  FileOpen $0 "$INSTDIR\python\.payload-sha256" r
  FileRead $0 $1
  FileClose $0
  ${If} $1 == "${PYTHON_SHA256}"
  ${AndIf} ${FileExists} "$INSTDIR\python\python312.dll"
    DetailPrint "Python components already up to date."
    Goto copyDlls
  ${EndIf}

  download:
  DetailPrint "Downloading Python components..."
  RMDir /r "$INSTDIR\python"
  CreateDirectory "$INSTDIR"
  ; PowerShell does the download, SHA-256 verification and extraction;
  ; any failure aborts the install instead of shipping a broken app.
  nsExec::ExecToStack 'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "$$ErrorActionPreference=''Stop''; $$ProgressPreference=''SilentlyContinue''; [Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12; $$zip=Join-Path $$env:TEMP ''lomatunes-python-payload.zip''; Invoke-WebRequest -Uri ''${PYTHON_URL}'' -OutFile $$zip; $$hash=(Get-FileHash -LiteralPath $$zip -Algorithm SHA256).Hash.ToLowerInvariant(); if ($$hash -ne ''${PYTHON_SHA256}'') { throw \"Python payload SHA-256 mismatch: $$hash\" }; Expand-Archive -LiteralPath $$zip -DestinationPath ''$INSTDIR'' -Force"'
  Pop $0
  Pop $2
  FileOpen $3 "$TEMP\lomatunes-compose-install.log" w
  FileWrite $3 "payload exit=$0$\r$\n$2"
  FileClose $3
  DetailPrint "$2"
  ${If} $0 != 0
    MessageBox MB_ICONSTOP|MB_OK "Could not download or verify the Python components. Check the internet connection and try again." /SD IDOK
    Abort
  ${EndIf}
  IfFileExists "$INSTDIR\python\python312.dll" +2
    Abort "Downloaded Python components are incomplete."
  FileOpen $0 "$INSTDIR\python\.payload-sha256" w
  FileWrite $0 "${PYTHON_SHA256}"
  FileClose $0

  copyDlls:
  ; The native bridge links python312.dll; keep the loader DLLs beside
  ; the executable and the bridge, where Windows finds them first.
  CopyFiles /SILENT "$INSTDIR\python\python312.dll" "$INSTDIR\python312.dll"
  CopyFiles /SILENT "$INSTDIR\python\python312.dll" "$INSTDIR\native\python312.dll"
  CopyFiles /SILENT "$INSTDIR\python\vcruntime140.dll" "$INSTDIR\vcruntime140.dll"
  CopyFiles /SILENT "$INSTDIR\python\vcruntime140_1.dll" "$INSTDIR\vcruntime140_1.dll"
  CopyFiles /SILENT "$INSTDIR\python\msvcp140.dll" "$INSTDIR\msvcp140.dll"
FunctionEnd

Section "Install"
  Call CloseRunningApp
  SetOutPath "$INSTDIR"
  File /r "${DISTDIR}\*.*"
  Call InstallPythonPayload

  CreateDirectory "$SMPROGRAMS"
  CreateShortCut "$SMPROGRAMS\${PRODUCTNAME}.lnk" "$INSTDIR\${EXENAME}" "" "$INSTDIR\LomaTunes.ico"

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

  ; Disposable caches only; library/history/downloads in the data
  ; directory are preserved across update and uninstall.
  RMDir /r "$LOCALAPPDATA\LomaTunesComposeData\audio_cache"
  RMDir /r "$LOCALAPPDATA\LomaTunesComposeData\video_cache"
  RMDir /r "$LOCALAPPDATA\LomaTunesComposeData\cache"
  CreateDirectory "$LOCALAPPDATA\LomaTunesComposeData"
  FileOpen $0 "$LOCALAPPDATA\LomaTunesComposeData\installed-version.txt" w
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
  ; User data in %LOCALAPPDATA%\LomaTunesComposeData is kept by default.
SectionEnd
