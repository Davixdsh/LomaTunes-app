; LomaTunes for Windows - NSIS installer, same family as LomaTube:
; MUI2, per-user (no UAC), nine languages following the Windows UI
; language (Portuguese system opens in pt-BR) with English fallback,
; update in place, Start Menu shortcut, desktop shortcut
; (checked by default), run after install, unsigned.
;
; This script MUST stay UTF-8 with BOM: makensis treats a BOM-less
; script as ANSI and every non-ASCII LangString below turns into
; mojibake in the Unicode installer.
;
; Online build (/DONLINE): small setup; downloads only what is
; missing -- Windows App SDK Runtime 1.8 from the official aka.ms
; link (Authenticode verified) and the embedded-Python payload from
; Davixdsh/LomaTunes-Python-dependances (SHA-256 pinned, verified).
; Offline build: runtime installer embedded, Python in distribution.
; FFmpeg (minimal static LGPL build from pinned source, see
; ffmpeg-payload.json and tools/build-ffmpeg.ps1) rides in the
; distribution's ffmpeg subfolder in both variants, with its
; LICENSE.txt and
; FFMPEG-NOTICE.txt; see docs/ffmpeg-license.md.
; User data in %LOCALAPPDATA%\LomaTunes survives update/uninstall;
; only disposable cache folders are cleared on install.
;
; Build: makensis /DVERSION=0.7.2 /DDISTDIR=..\dist\LomaTunes ^
;   /DOUTFILE=Output\LomaTunes-Setup-0.7.2.exe /DONLINE ^
;   /DPYTHON_URL=<url> /DPYTHON_SHA256=<sha256> LomaTunes.nsi

Unicode True
ManifestDPIAware True
ManifestDPIAwareness PerMonitorV2
SetCompressor /SOLID lzma

!ifndef VERSION
  !define VERSION "0.7.2"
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

; Identity defines: main defaults; Testing build overrides all of
; them (/DPRODUCTNAME="LomaTunes Testing" /DEXENAME=LomaTunesTesting.exe
; /DDATADIRNAME="LomaTunes Testing" /DINSTALLDIRNAME="LomaTunes Testing"
; /DVERSIONDISPLAY=0.1.7Testing). Testing versions ALWAYS end in
; "Testing"; VERSION stays numeric for Windows metadata.
!ifndef PRODUCTNAME
  !define PRODUCTNAME "LomaTunes"
!endif
!ifndef EXENAME
  !define EXENAME "LomaTunes.exe"
!endif
!ifndef DATADIRNAME
  !define DATADIRNAME "LomaTunes"
!endif
!ifndef INSTALLDIRNAME
  !define INSTALLDIRNAME "LomaTunes"
!endif
!ifndef VERSIONDISPLAY
  !define VERSIONDISPLAY "${VERSION}"
!endif
!define PUBLISHER "ThisIsLoma"
!define UNINSTKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${PRODUCTNAME}"
!define ICONFILE "..\windows\LomaTunesWindows\LomaTunesWindows.ico"

!include MUI2.nsh
!include FileFunc.nsh
!include LogicLib.nsh

Name "${PRODUCTNAME}"
BrandingText "${PUBLISHER}"
OutFile "${OUTFILE}"
InstallDir "$LOCALAPPDATA\Programs\${INSTALLDIRNAME}"
RequestExecutionLevel user
ShowInstDetails show
ShowUninstDetails show

VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "${PRODUCTNAME}"
VIAddVersionKey "FileDescription" "${PRODUCTNAME} Setup"
VIAddVersionKey "CompanyName" "${PUBLISHER}"
VIAddVersionKey "LegalCopyright" "${PUBLISHER}"
VIAddVersionKey "FileVersion" "${VERSIONDISPLAY}"
VIAddVersionKey "ProductVersion" "${VERSIONDISPLAY}"

!define MUI_ICON "${ICONFILE}"
!define MUI_UNICON "${ICONFILE}"
!define MUI_ABORTWARNING
!define MUI_FINISHPAGE_NOAUTOCLOSE
!define MUI_FINISHPAGE_RUN "$INSTDIR\${EXENAME}"
!define MUI_FINISHPAGE_SHOWREADME
!define MUI_FINISHPAGE_SHOWREADME_TEXT "$(createDesktop)"
!define MUI_FINISHPAGE_SHOWREADME_FUNCTION CreateDesktopShortcut
; Desktop shortcut checkbox is checked by default.

!define MUI_LANGDLL_REGISTRY_ROOT "HKCU"
!define MUI_LANGDLL_REGISTRY_KEY "${UNINSTKEY}"
!define MUI_LANGDLL_REGISTRY_VALUENAME "Installer Language"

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

LangString createDesktop ${LANG_ENGLISH} "Create desktop shortcut"
LangString createDesktop ${LANG_PORTUGUESEBR} "Criar atalho na área de trabalho"
LangString createDesktop ${LANG_SPANISH} "Crear acceso directo en el escritorio"
LangString createDesktop ${LANG_FRENCH} "Créer un raccourci sur le bureau"
LangString createDesktop ${LANG_GERMAN} "Desktop-Verknüpfung erstellen"
LangString createDesktop ${LANG_ITALIAN} "Crea collegamento sul desktop"
LangString createDesktop ${LANG_JAPANESE} "デスクトップショートカットを作成"
LangString createDesktop ${LANG_KOREAN} "바탕 화면 바로 가기 만들기"
LangString createDesktop ${LANG_SIMPCHINESE} "创建桌面快捷方式"

LangString componentsFailed ${LANG_ENGLISH} "Could not install the required components. Check the internet connection and try again."
LangString componentsFailed ${LANG_PORTUGUESEBR} "Não foi possível instalar os componentes necessários. Verifique a conexão com a internet e tente novamente."
LangString componentsFailed ${LANG_SPANISH} "No se pudieron instalar los componentes necesarios. Comprueba la conexión a internet e inténtalo de nuevo."
LangString componentsFailed ${LANG_FRENCH} "Impossible d'installer les composants requis. Vérifiez la connexion Internet et réessayez."
LangString componentsFailed ${LANG_GERMAN} "Die erforderlichen Komponenten konnten nicht installiert werden. Prüfen Sie die Internetverbindung und versuchen Sie es erneut."
LangString componentsFailed ${LANG_ITALIAN} "Impossibile installare i componenti richiesti. Controlla la connessione Internet e riprova."
LangString componentsFailed ${LANG_JAPANESE} "必要なコンポーネントをインストールできませんでした。インターネット接続を確認して、もう一度お試しください。"
LangString componentsFailed ${LANG_KOREAN} "필요한 구성 요소를 설치할 수 없습니다. 인터넷 연결을 확인하고 다시 시도하세요."
LangString componentsFailed ${LANG_SIMPCHINESE} "无法安装所需的组件。请检查互联网连接后重试。"
LangString pythonIncomplete ${LANG_ENGLISH} "Python components are incomplete."
LangString pythonIncomplete ${LANG_PORTUGUESEBR} "Os componentes do Python estão incompletos."
LangString pythonIncomplete ${LANG_SPANISH} "Los componentes de Python están incompletos."
LangString pythonIncomplete ${LANG_FRENCH} "Les composants Python sont incomplets."
LangString pythonIncomplete ${LANG_GERMAN} "Die Python-Komponenten sind unvollständig."
LangString pythonIncomplete ${LANG_ITALIAN} "I componenti Python sono incompleti."
LangString pythonIncomplete ${LANG_JAPANESE} "Python コンポーネントが不完全です。"
LangString pythonIncomplete ${LANG_KOREAN} "Python 구성 요소가 불완전합니다."
LangString pythonIncomplete ${LANG_SIMPCHINESE} "Python 组件不完整。"
LangString ffmpegIncomplete ${LANG_ENGLISH} "FFmpeg components are incomplete."
LangString ffmpegIncomplete ${LANG_PORTUGUESEBR} "Os componentes do FFmpeg estão incompletos."
LangString ffmpegIncomplete ${LANG_SPANISH} "Los componentes de FFmpeg están incompletos."
LangString ffmpegIncomplete ${LANG_FRENCH} "Les composants FFmpeg sont incomplets."
LangString ffmpegIncomplete ${LANG_GERMAN} "Die FFmpeg-Komponenten sind unvollständig."
LangString ffmpegIncomplete ${LANG_ITALIAN} "I componenti FFmpeg sono incompleti."
LangString ffmpegIncomplete ${LANG_JAPANESE} "FFmpeg コンポーネントが不完全です。"
LangString ffmpegIncomplete ${LANG_KOREAN} "FFmpeg 구성 요소가 불완전합니다."
LangString ffmpegIncomplete ${LANG_SIMPCHINESE} "FFmpeg 组件不完整。"
LangString removeUserData ${LANG_ENGLISH} "Remove user data too (settings, cache and downloads)?"
LangString removeUserData ${LANG_PORTUGUESEBR} "Remover também os dados do usuário (configurações, cache e downloads)?"
LangString removeUserData ${LANG_SPANISH} "¿Eliminar también los datos del usuario (ajustes, caché y descargas)?"
LangString removeUserData ${LANG_FRENCH} "Supprimer aussi les données utilisateur (paramètres, cache et téléchargements) ?"
LangString removeUserData ${LANG_GERMAN} "Benutzerdaten ebenfalls entfernen (Einstellungen, Cache und Downloads)?"
LangString removeUserData ${LANG_ITALIAN} "Rimuovere anche i dati utente (impostazioni, cache e download)?"
LangString removeUserData ${LANG_JAPANESE} "ユーザーデータ（設定、キャッシュ、ダウンロード）も削除しますか？"
LangString removeUserData ${LANG_KOREAN} "사용자 데이터(설정, 캐시 및 다운로드)도 제거하시겠습니까?"
LangString removeUserData ${LANG_SIMPCHINESE} "是否同时删除用户数据（设置、缓存和下载）？"

Var DesktopIcon

Function CreateDesktopShortcut
  CreateShortCut "$DESKTOP\${PRODUCTNAME}.lnk" "$INSTDIR\${EXENAME}" "" "$INSTDIR\LomaTunes.ico"
FunctionEnd

; Map a Windows LANGID ($R8 full id, $R9 primary id) to one of the
; nine installer languages in $R7, or 0 when unsupported. Decimal
; comparisons only: LogicLib/runtime integer parsing of hex literals
; is not reliable, which silently fell back to English (0.3.5).
Function MapInstallerLanguage
  StrCpy $R7 0
  ${If} $R9 == 22
    StrCpy $R7 ${LANG_PORTUGUESEBR}
  ${ElseIf} $R9 == 10
    StrCpy $R7 ${LANG_SPANISH}
  ${ElseIf} $R9 == 12
    StrCpy $R7 ${LANG_FRENCH}
  ${ElseIf} $R9 == 7
    StrCpy $R7 ${LANG_GERMAN}
  ${ElseIf} $R9 == 16
    StrCpy $R7 ${LANG_ITALIAN}
  ${ElseIf} $R9 == 17
    StrCpy $R7 ${LANG_JAPANESE}
  ${ElseIf} $R9 == 18
    StrCpy $R7 ${LANG_KOREAN}
  ${ElseIf} $R8 == 2052
    StrCpy $R7 ${LANG_SIMPCHINESE}
  ${ElseIf} $R8 == 4100
    StrCpy $R7 ${LANG_SIMPCHINESE}
  ${ElseIf} $R9 == 9
    StrCpy $R7 ${LANG_ENGLISH}
  ${EndIf}
FunctionEnd

Function .onInit
  ; Language follows Windows, no selector dialog and no stale saved
  ; choice. The UI language wins when it is one of the nine app
  ; languages; when the UI is English (or unsupported) the user
  ; locale decides instead, so a Brazilian system with an English
  ; Windows UI still opens in pt-BR instead of English only.
  ; Simplified Chinese only for zh-CN/zh-SG (Traditional -> English).
  StrCpy $LANGUAGE ${LANG_ENGLISH}
  System::Call 'kernel32::GetUserDefaultUILanguage() i.r0'
  IntOp $1 $0 & 1023
  StrCpy $R8 $0
  StrCpy $R9 $1
  Call MapInstallerLanguage
  ${If} $R7 != 0
  ${AndIf} $1 != 9
    StrCpy $LANGUAGE $R7
  ${Else}
    System::Call 'kernel32::GetUserDefaultLangID() i.r2'
    IntOp $3 $2 & 1023
    StrCpy $R8 $2
    StrCpy $R9 $3
    Call MapInstallerLanguage
    ${If} $R7 != 0
      StrCpy $LANGUAGE $R7
    ${EndIf}
  ${EndIf}
  ; Interactive installs use the checked finish-page checkbox;
  ; silent installs create the shortcut unless /DESKTOPICON=0.
  StrCpy $DesktopIcon "0"
  ${If} ${Silent}
    StrCpy $DesktopIcon "1"
  ${EndIf}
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
  ; Kill any running copy and CONFIRM it is gone before
  ; overwriting: an ignored taskkill left a partial overwrite
  ; (new bundle, old exe/fingerprint) and the old JS kept
  ; running over the new install (Davi 2026-12-26).
  StrCpy $R3 0
  killLoop:
    nsExec::ExecToLog 'taskkill /IM "${EXENAME}" /F'
    Sleep 250
    nsExec::ExecToStack 'cmd /c tasklist /FI "IMAGENAME eq ${EXENAME}" /NH | findstr /I /C:"${EXENAME}"'
    Pop $R4
    Pop $R5
    StrCmp $R4 "0" stillRunning notRunning
    stillRunning:
      IntOp $R3 $R3 + 1
      IntCmp $R3 20 killFailed killLoop killLoop
    killFailed:
      MessageBox MB_ICONSTOP|MB_OK "$(componentsFailed)" /SD IDOK
      Abort
    notRunning:
  ; Testing hot update: an installer is authoritative. Drop any
  ; applied hot bundle BEFORE overwriting, so no abort later in
  ; the install can leave it shadowing a partial overwrite;
  ; re-pulling from GitHub is cheap and the version counts up
  ; again from this base. Main has no hotupdate folder.
  RMDir /r "$LOCALAPPDATA\${DATADIRNAME}\hotupdate\current"
  RMDir /r "$LOCALAPPDATA\${DATADIRNAME}\hotupdate\previous"
  RMDir /r "$LOCALAPPDATA\${DATADIRNAME}\hotupdate\staging"
  RMDir /r "$LOCALAPPDATA\${DATADIRNAME}\hotupdate\trash"
  Delete "$LOCALAPPDATA\${DATADIRNAME}\hotupdate\state.json"
  SetOutPath "$INSTDIR"
  File /r "${DISTDIR}\*.*"

  ; Prerequisites + Python payload (online download or offline).
  SetOutPath "$TEMP"
  File "install-prerequisites.ps1"
!ifdef ONLINE
  nsExec::ExecToStack '"$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$TEMP\install-prerequisites.ps1" -Mode online -Destination "$INSTDIR" -PythonUrl "${PYTHON_URL}" -PythonSha256 "${PYTHON_SHA256}"'
!else
  File /oname=windowsappruntimeinstall-x64.exe "prereqs\windowsappruntimeinstall-x64.exe"
  File /oname=MicrosoftEdgeWebview2Setup.exe "prereqs\MicrosoftEdgeWebview2Setup.exe"
  nsExec::ExecToStack '"$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$TEMP\install-prerequisites.ps1" -Mode offline -Destination "$INSTDIR" -OfflineRuntimeInstaller "$TEMP\windowsappruntimeinstall-x64.exe" -OfflineWebView2Installer "$TEMP\MicrosoftEdgeWebview2Setup.exe"'
!endif
  Pop $0
  Pop $2
  DetailPrint "$2"
  ${If} $0 != 0
    MessageBox MB_ICONSTOP|MB_OK "$(componentsFailed)" /SD IDOK
    Abort
  ${EndIf}
  IfFileExists "$INSTDIR\python\python312.dll" +2
    Abort "$(pythonIncomplete)"
  ; Bundled FFmpeg + its license must have landed with the
  ; distribution (both variants); never install a clip-less app
  ; silently.
  IfFileExists "$INSTDIR\ffmpeg\ffmpeg.exe" +2
    Abort "$(ffmpegIncomplete)"
  IfFileExists "$INSTDIR\ffmpeg\LICENSE.txt" +2
    Abort "$(ffmpegIncomplete)"

  CreateDirectory "$SMPROGRAMS"
  CreateShortCut "$SMPROGRAMS\${PRODUCTNAME}.lnk" "$INSTDIR\${EXENAME}" "" "$INSTDIR\LomaTunes.ico"
  ${If} $DesktopIcon == "1"
    Call CreateDesktopShortcut
  ${Else}
    Delete "$DESKTOP\${PRODUCTNAME}.lnk"
  ${EndIf}

  WriteUninstaller "$INSTDIR\uninstall.exe"
  WriteRegStr HKCU "${UNINSTKEY}" "DisplayName" "${PRODUCTNAME}"
  WriteRegStr HKCU "${UNINSTKEY}" "DisplayVersion" "${VERSIONDISPLAY}"
  WriteRegStr HKCU "${UNINSTKEY}" "Publisher" "${PUBLISHER}"
  WriteRegStr HKCU "${UNINSTKEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTKEY}" "DisplayIcon" "$INSTDIR\LomaTunes.ico"
  WriteRegStr HKCU "${UNINSTKEY}" "UninstallString" '"$INSTDIR\uninstall.exe"'
  ; Uninstaller (MUI_UNGETLANGUAGE) reuses the install language.
  WriteRegStr HKCU "${UNINSTKEY}" "Installer Language" "$LANGUAGE"
  WriteRegDWORD HKCU "${UNINSTKEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINSTKEY}" "NoRepair" 1
  ${GetSize} "$INSTDIR" "/S=0K" $0 $1 $2
  WriteRegDWORD HKCU "${UNINSTKEY}" "EstimatedSize" $0

  ; Disposable caches only; user data preserved.
  RMDir /r "$LOCALAPPDATA\${DATADIRNAME}\audio_cache"
  RMDir /r "$LOCALAPPDATA\${DATADIRNAME}\video_cache"
  RMDir /r "$LOCALAPPDATA\${DATADIRNAME}\cache"
  RMDir /r "$INSTDIR\python-app\ytdlp\__pycache__"
  CreateDirectory "$LOCALAPPDATA\${DATADIRNAME}"
  FileOpen $0 "$LOCALAPPDATA\${DATADIRNAME}\installed-version.txt" w
  FileWrite $0 "${VERSIONDISPLAY}"
  FileClose $0
SectionEnd

Function un.onInit
  !insertmacro MUI_UNGETLANGUAGE
FunctionEnd

Section "Uninstall"
  nsExec::ExecToLog 'taskkill /IM "${EXENAME}" /F'
  Sleep 500
  Delete "$SMPROGRAMS\${PRODUCTNAME}.lnk"
  Delete "$DESKTOP\${PRODUCTNAME}.lnk"
  RMDir /r "$INSTDIR"
  DeleteRegKey HKCU "${UNINSTKEY}"
  ; User data kept by default; ask only when interactive.
  ${IfNot} ${Silent}
    MessageBox MB_YESNO|MB_DEFBUTTON2 "$(removeUserData)" /SD IDNO IDNO keepData
    RMDir /r "$LOCALAPPDATA\${DATADIRNAME}"
    keepData:
  ${EndIf}
SectionEnd
