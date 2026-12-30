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
; Bootstrapper build (/DBOOTSTRAPPER, Davi 2026-12-29): the single
; version-independent LomaTunes-Testing-Setup.exe. It carries NO
; app files -- only these scripts -- so the same installer serves
; every future version: prerequisites from the official links,
; then LomaTunes-Bootstrap.ps1 downloads the current Testing
; payload manifest + files from the nativeupdate-testing branch
; (anonymous HTTPS, SHA-256 per file, unchanged files reused from
; the current install, so reinstalling is a delta update) into
; staging, and the staged swap below installs it with the Testing
; identity. The installed version shown everywhere (registry,
; version marker, the app itself) is the downloaded payload's
; version, never this installer's own VERSION. No network on a
; first install aborts before the app is closed or anything is
; overwritten; running the installer again retries cleanly.
;
; Online build (/DONLINE): small setup; downloads only what is
; missing -- Windows App SDK Runtime 1.8 from the official aka.ms
; link (Authenticode verified) and the embedded-Python payload from
; Davixdsh/LomaTunes-Python-dependances (SHA-256 pinned, verified).
; Offline build: Python in distribution and the Microsoft
; prerequisite installers embedded -- but the WebView2 one is
; Microsoft's Evergreen bootstrapper, which downloads the runtime
; itself when it is missing/unhealthy, so "offline" is only fully
; offline when a healthy WebView2 runtime is already present.
; The prerequisites phase runs before anything is overwritten
; and says so plainly when that download fails.
;
; Install is staged and recoverable: the distribution is
; extracted to a sibling staging folder, hash-verified against
; distribution-manifest.json, user files from the previous
; install are carried over (obsolete app files are not), then
; staging and the previous install are swapped by rename. Any
; failure after the swap renames the previous install back.
; FFmpeg (minimal static LGPL build from pinned source, see
; ffmpeg-payload.json and tools/build-ffmpeg.ps1) rides in the
; distribution's ffmpeg subfolder in both embedded variants
; (bootstrapper: downloaded with the payload, same hash/sidecar/
; license/notice checks in the download stage), with its
; LICENSE.txt and FFMPEG-NOTICE.txt; see docs/ffmpeg-license.md.
; User data in %LOCALAPPDATA%\LomaTunes survives update/uninstall;
; only disposable cache folders are cleared on install.
;
; Build (bootstrapper, the single Testing installer):
;   makensis /DBOOTSTRAPPER /DPYTHON_URL=<url> ^
;     /DPYTHON_SHA256=<sha256> LomaTunes.nsi
;   -> Output\LomaTunes-Testing-Setup.exe (no version in the
;      name, no app inside; PYTHON_* is only the fallback CPython
;      pin for payloads that do not declare their own yet)
; Build (embedded, main/offline): makensis /DVERSION=0.7.2 ^
;   /DDISTDIR=..\dist\LomaTunes ^
;   /DOUTFILE=Output\LomaTunes-Setup-0.7.2.exe /DONLINE ^
;   /DPYTHON_URL=<url> /DPYTHON_SHA256=<sha256> LomaTunes.nsi

Unicode True
ManifestDPIAware True
ManifestDPIAwareness PerMonitorV2
SetCompressor /SOLID lzma

!ifdef BOOTSTRAPPER
  ; Online-only by construction: everything is downloaded.
  !ifndef ONLINE
    !define ONLINE
  !endif
  ; VERSION is the BOOTSTRAPPER's own version (file metadata
  ; only); bump it only when the installer itself changes. The
  ; app version always comes from the downloaded payload.
  !ifndef VERSION
    !define VERSION "1.0.0"
  !endif
!else
  !ifndef VERSION
    !define VERSION "0.7.2"
  !endif
!endif
!ifndef DISTDIR
  !define DISTDIR "..\dist\LomaTunes"
!endif
!ifndef OUTFILE
  !ifdef BOOTSTRAPPER
    !define OUTFILE "Output\LomaTunes-Testing-Setup.exe"
  !else
    !define OUTFILE "Output\LomaTunes-Setup-${VERSION}.exe"
  !endif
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
; "Testing"; VERSION stays numeric for Windows metadata. The
; bootstrapper downloads the Testing payload, so its defaults ARE
; the Testing identity (the workflow still passes them explicitly)
; and its VERSIONDISPLAY is only the bootstrapper metadata version
; until the payload's real version replaces it at install time.
!ifndef PRODUCTNAME
  !ifdef BOOTSTRAPPER
    !define PRODUCTNAME "LomaTunes Testing"
  !else
    !define PRODUCTNAME "LomaTunes"
  !endif
!endif
!ifndef EXENAME
  !ifdef BOOTSTRAPPER
    !define EXENAME "LomaTunesTesting.exe"
  !else
    !define EXENAME "LomaTunes.exe"
  !endif
!endif
!ifndef DATADIRNAME
  !ifdef BOOTSTRAPPER
    !define DATADIRNAME "LomaTunes Testing"
  !else
    !define DATADIRNAME "LomaTunes"
  !endif
!endif
!ifndef INSTALLDIRNAME
  !ifdef BOOTSTRAPPER
    !define INSTALLDIRNAME "LomaTunes Testing"
  !else
    !define INSTALLDIRNAME "LomaTunes"
  !endif
!endif
!ifndef VERSIONDISPLAY
  !define VERSIONDISPLAY "${VERSION}"
!endif
!ifdef BOOTSTRAPPER
  !ifndef TESTING
    !define TESTING 1
  !endif
  ; Where the current app comes from: anonymous read of the
  ; native payload branch, same source the in-app native updater
  ; uses. Defines only so a mirror/test build can point elsewhere.
  !ifndef BOOTSTRAP_REPO
    !define BOOTSTRAP_REPO "Davixdsh/LomaTunes-app"
  !endif
  !ifndef BOOTSTRAP_BRANCH
    !define BOOTSTRAP_BRANCH "nativeupdate-testing"
  !endif
!endif
; Pinned FFmpeg version (installer/ffmpeg-payload.json); the
; workflow passes /DFFMPEG_VERSION from the pin so the two cannot
; drift, this default only covers manual makensis runs.
!ifndef FFMPEG_VERSION
  !define FFMPEG_VERSION "8.1"
!endif
!define PUBLISHER "ThisIsLoma"
!define UNINSTKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${PRODUCTNAME}"
!define ICONFILE "..\windows\LomaTunesWindows\LomaTunesWindows.ico"

; Compile-time payload verification (embedded builds only; the
; bootstrapper carries no distribution, and its download stage
; refuses an incomplete payload at install time instead): an
; installer must never be built from a distribution missing the
; FFmpeg payload (exe, license, notice, hash sidecar) or the
; lazily-imported Python modules -- at install time the previous
; installation's copies would mask the gap and the broken payload
; would only surface when a videoclip or audio decode was attempted.
!ifndef BOOTSTRAPPER
!if /FileExists "${DISTDIR}\ffmpeg\ffmpeg.exe"
!else
  !error "Distribution is missing ffmpeg\ffmpeg.exe (run tools/build-ffmpeg.ps1)"
!endif
!if /FileExists "${DISTDIR}\ffmpeg\LICENSE.txt"
!else
  !error "Distribution is missing ffmpeg\LICENSE.txt"
!endif
!if /FileExists "${DISTDIR}\ffmpeg\FFMPEG-NOTICE.txt"
!else
  !error "Distribution is missing ffmpeg\FFMPEG-NOTICE.txt"
!endif
!if /FileExists "${DISTDIR}\ffmpeg\ffmpeg.exe.sha256"
!else
  !error "Distribution is missing ffmpeg\ffmpeg.exe.sha256 (rebuild FFmpeg)"
!endif
!if /FileExists "${DISTDIR}\python-app\ytdlp\windows_video.py"
!else
  !error "Distribution is missing python-app\ytdlp\windows_video.py"
!endif
!if /FileExists "${DISTDIR}\python-app\ytdlp\main.py"
!else
  !error "Distribution is missing python-app\ytdlp\main.py"
!endif
!if /FileExists "${DISTDIR}\python-app\ytdlp\innertube.py"
!else
  !error "Distribution is missing python-app\ytdlp\innertube.py"
!endif
!if /FileExists "${DISTDIR}\distribution-manifest.json"
!else
  !error "Distribution is missing distribution-manifest.json (run scripts/distribution-manifest.mjs write)"
!endif
!endif

!include MUI2.nsh
!include FileFunc.nsh
!include LogicLib.nsh
!include x64.nsh
!include WinVer.nsh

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
!define MUI_PAGE_CUSTOMFUNCTION_LEAVE ValidateInstallDirPage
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

LangString closeAppFailed ${LANG_ENGLISH} "Could not close the running app. Close it manually and run the installer again."
LangString closeAppFailed ${LANG_PORTUGUESEBR} "Não foi possível fechar o aplicativo em execução. Feche-o manualmente e execute o instalador novamente."
LangString closeAppFailed ${LANG_SPANISH} "No se pudo cerrar la aplicación en ejecución. Ciérrala manualmente y ejecuta el instalador de nuevo."
LangString closeAppFailed ${LANG_FRENCH} "Impossible de fermer l'application en cours d'exécution. Fermez-la manuellement et relancez l'installateur."
LangString closeAppFailed ${LANG_GERMAN} "Die laufende App konnte nicht geschlossen werden. Schließen Sie sie manuell und starten Sie die Installation erneut."
LangString closeAppFailed ${LANG_ITALIAN} "Impossibile chiudere l'app in esecuzione. Chiudila manualmente ed esegui di nuovo il programma di installazione."
LangString closeAppFailed ${LANG_JAPANESE} "実行中のアプリを閉じられませんでした。手動で閉じて、インストーラーをもう一度実行してください。"
LangString closeAppFailed ${LANG_KOREAN} "실행 중인 앱을 닫을 수 없습니다. 수동으로 닫은 뒤 설치 프로그램을 다시 실행하세요."
LangString closeAppFailed ${LANG_SIMPCHINESE} "无法关闭正在运行的应用。请手动关闭后重新运行安装程序。"
LangString installFailed ${LANG_ENGLISH} "The installation could not be completed. Close the app and run the installer again."
LangString installFailed ${LANG_PORTUGUESEBR} "Não foi possível concluir a instalação. Feche o aplicativo e execute o instalador novamente."
LangString installFailed ${LANG_SPANISH} "No se pudo completar la instalación. Cierra la aplicación y ejecuta el instalador de nuevo."
LangString installFailed ${LANG_FRENCH} "L'installation n'a pas pu se terminer. Fermez l'application et relancez l'installateur."
LangString installFailed ${LANG_GERMAN} "Die Installation konnte nicht abgeschlossen werden. Schließen Sie die App und starten Sie die Installation erneut."
LangString installFailed ${LANG_ITALIAN} "Impossibile completare l'installazione. Chiudi l'app ed esegui di nuovo il programma di installazione."
LangString installFailed ${LANG_JAPANESE} "インストールを完了できませんでした。アプリを閉じて、インストーラーをもう一度実行してください。"
LangString installFailed ${LANG_KOREAN} "설치를 완료할 수 없습니다. 앱을 닫은 뒤 설치 프로그램을 다시 실행하세요."
LangString installFailed ${LANG_SIMPCHINESE} "无法完成安装。请关闭应用后重新运行安装程序。"
LangString uninstallFailed ${LANG_ENGLISH} "The uninstallation could not be completed. Close the app and try again."
LangString uninstallFailed ${LANG_PORTUGUESEBR} "Não foi possível concluir a desinstalação. Feche o aplicativo e tente novamente."
LangString uninstallFailed ${LANG_SPANISH} "No se pudo completar la desinstalación. Cierra la aplicación e inténtalo de nuevo."
LangString uninstallFailed ${LANG_FRENCH} "La désinstallation n'a pas pu se terminer. Fermez l'application et réessayez."
LangString uninstallFailed ${LANG_GERMAN} "Die Deinstallation konnte nicht abgeschlossen werden. Schließen Sie die App und versuchen Sie es erneut."
LangString uninstallFailed ${LANG_ITALIAN} "Impossibile completare la disinstallazione. Chiudi l'app e riprova."
LangString uninstallFailed ${LANG_JAPANESE} "アンインストールを完了できませんでした。アプリを閉じて、もう一度お試しください。"
LangString uninstallFailed ${LANG_KOREAN} "제거를 완료할 수 없습니다. 앱을 닫은 뒤 다시 시도하세요."
LangString uninstallFailed ${LANG_SIMPCHINESE} "无法完成卸载。请关闭应用后重试。"

Var DesktopIcon
Var StagingDir
Var BackupDir
Var HelperDir
; Runtime identity of what is being installed: the embedded
; builds know it at compile time (${VERSIONDISPLAY} + the baked
; CPython pin); the bootstrapper replaces all three from the
; downloaded payload's result file before anything is swapped.
Var AppVersionDisplay
Var PythonUrl
Var PythonSha256
Var BootstrapDownloaded
Var BootstrapReused
Var BootstrapBytesDownloaded
Var BootstrapBytesReused
Var ResultLine
Var ResultValue
Var FailText
Var FailStep
Var Swapped
Var HadPreviousInstall
Var HotupdateAside
Var RegistryTouched
Var VersionMarkerTouched
Var ShortcutsTouched
Var OldRegExists
Var OldDisplayName
Var OldDisplayVersion
Var OldPublisher
Var OldInstallLocation
Var OldDisplayIcon
Var OldUninstallString
Var OldInstallerLanguage
Var OldNoModify
Var OldNoRepair
Var OldEstimatedSize
Var OldVersionMarkerExists
Var OldVersionMarker
Var DesktopShortcutExisted
Var StartMenuShortcutExisted
Var CanonInput
Var CanonOutput
Var CanonPrefix
Var CanonRemainder
Var ProtLocal
Var ProtPrograms
Var ProtAppData
Var ProtProfile
Var ProtWinDir
Var ProtProgramFiles
Var ProtProgramFiles64

Function CreateDesktopShortcut
  CreateShortCut "$DESKTOP\${PRODUCTNAME}.lnk" "$INSTDIR\${EXENAME}" "" "$INSTDIR\LomaTunes.ico"
FunctionEnd

!ifdef BOOTSTRAPPER
; Trim trailing CR/LF from $ResultValue (FileRead keeps them).
Function TrimResultValue
  trimResultLoop:
    StrLen $R0 $ResultValue
    IntCmp $R0 0 trimResultDone trimResultDone trimResultBody
  trimResultBody:
    IntOp $R0 $R0 - 1
    StrCpy $R1 $ResultValue 1 $R0
    StrCmp $R1 "$\r" trimResultCut
    StrCmp $R1 "$\n" trimResultCut
    Goto trimResultDone
  trimResultCut:
    StrCpy $ResultValue $ResultValue $R0
    Goto trimResultLoop
  trimResultDone:
FunctionEnd

; Read the bootstrapper download stage's result file
; (key=value lines in $HelperDir): the payload's real version
; replaces the compile-time placeholder everywhere below, and a
; CPython pin declared by the payload overrides the baked one.
; Returns 1 in $R7 when a version was read.
Function ReadBootstrapResult
  StrCpy $R7 0
  ClearErrors
  FileOpen $0 "$HelperDir\bootstrap-result.txt" r
  IfErrors readBootstrapDone
  readBootstrapLoop:
    ClearErrors
    FileRead $0 $ResultLine
    IfErrors readBootstrapClose
    StrCpy $R2 $ResultLine 15
    StrCmp $R2 "versionDisplay=" 0 readBootstrapPythonUrl
      StrCpy $ResultValue $ResultLine "" 15
      Call TrimResultValue
      StrCmp $ResultValue "" readBootstrapLoop
      StrCpy $AppVersionDisplay $ResultValue
      StrCpy $R7 1
      Goto readBootstrapLoop
    readBootstrapPythonUrl:
    StrCpy $R2 $ResultLine 10
    StrCmp $R2 "pythonUrl=" 0 readBootstrapPythonSha
      StrCpy $ResultValue $ResultLine "" 10
      Call TrimResultValue
      StrCmp $ResultValue "" readBootstrapLoop
      StrCpy $PythonUrl $ResultValue
      Goto readBootstrapLoop
    readBootstrapPythonSha:
    StrCpy $R2 $ResultLine 13
    StrCmp $R2 "pythonSha256=" 0 readBootstrapDownloaded
      StrCpy $ResultValue $ResultLine "" 13
      Call TrimResultValue
      StrCmp $ResultValue "" readBootstrapLoop
      StrCpy $PythonSha256 $ResultValue
      Goto readBootstrapLoop
    readBootstrapDownloaded:
    StrCpy $R2 $ResultLine 16
    StrCmp $R2 "filesDownloaded=" 0 readBootstrapReused
      StrCpy $ResultValue $ResultLine "" 16
      Call TrimResultValue
      StrCpy $BootstrapDownloaded $ResultValue
      Goto readBootstrapLoop
    readBootstrapReused:
    StrCpy $R2 $ResultLine 12
    StrCmp $R2 "filesReused=" 0 readBootstrapBytesDown
      StrCpy $ResultValue $ResultLine "" 12
      Call TrimResultValue
      StrCpy $BootstrapReused $ResultValue
      Goto readBootstrapLoop
    readBootstrapBytesDown:
    StrCpy $R2 $ResultLine 16
    StrCmp $R2 "bytesDownloaded=" 0 readBootstrapBytesReused
      StrCpy $ResultValue $ResultLine "" 16
      Call TrimResultValue
      StrCpy $BootstrapBytesDownloaded $ResultValue
      Goto readBootstrapLoop
    readBootstrapBytesReused:
    StrCpy $R2 $ResultLine 12
    StrCmp $R2 "bytesReused=" 0 readBootstrapLoop
      StrCpy $ResultValue $ResultLine "" 12
      Call TrimResultValue
      StrCpy $BootstrapBytesReused $ResultValue
      Goto readBootstrapLoop
  readBootstrapClose:
    FileClose $0
  readBootstrapDone:
FunctionEnd
!endif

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

; Resolve $CanonInput to its final on-disk path in $CanonOutput
; (empty on failure): the longest existing ancestor is opened
; and GetFinalPathNameByHandle expands 8.3 short names
; (PROGRA~1, DAVI~1), junctions, symlinks and subst drives to
; the real folder, then the not-yet-existing remainder is
; appended verbatim. Lexical comparison alone let
; "$PROGRAMFILES\.." shapes, 8.3 aliases and a junction
; pointing into a protected folder walk straight past
; CheckInstallDirSafe, and the staged swap then renamed (or
; the uninstaller cleaned) the protected target.
!macro CanonicalizeFunction un
Function ${un}CanonicalizeInstallPath
  Push $0
  Push $1
  Push $2
  Push $3
  StrCpy $CanonOutput ""
  StrCpy $CanonPrefix $CanonInput
  StrCpy $CanonRemainder ""
  canonLoop:
    System::Call 'kernel32::GetFileAttributes(t "$CanonPrefix") i .r0'
    IntCmp $0 -1 canonStrip canonStrip canonExists
  canonExists:
    IntOp $1 $0 & 16
    IntCmp $1 0 canonFail
    Goto canonResolve
  canonStrip:
    ; Strip the last segment into the remainder and retry with
    ; the parent; running out of segments means no existing
    ; ancestor (missing drive/share) and fails closed.
    StrLen $1 $CanonPrefix
    canonFindSlash:
      IntOp $1 $1 - 1
      IntCmp $1 0 canonFail canonFail canonSlashBody
    canonSlashBody:
      StrCpy $2 $CanonPrefix 1 $1
      StrCmp $2 "\" canonSlashFound
      Goto canonFindSlash
    canonSlashFound:
      IntOp $3 $1 + 1
      StrCpy $2 $CanonPrefix "" $3
      StrCmp $2 "" canonFail
      StrCmp $CanonRemainder "" canonRemainderFirst
      StrCpy $CanonRemainder "$2\$CanonRemainder"
      Goto canonParent
    canonRemainderFirst:
      StrCpy $CanonRemainder $2
    canonParent:
      StrCpy $CanonPrefix $CanonPrefix $1
      ; A bare "\" parent is a stripped UNC server, not a
      ; folder that exists: fail instead of resolving the
      ; current drive's root under the remainder.
      StrCmp $CanonPrefix "\" canonFail
      StrCmp $CanonPrefix "\\" canonFail
      StrLen $3 $CanonPrefix
      IntCmp $3 2 canonDriveRoot canonLoop canonLoop
    canonDriveRoot:
      StrCpy $2 $CanonPrefix 1 1
      StrCmp $2 ":" 0 canonLoop
      StrCpy $CanonPrefix "$CanonPrefix\"
      Goto canonLoop
  canonResolve:
    ; FILE_FLAG_BACKUP_SEMANTICS opens a directory handle;
    ; access 0 + full sharing never blocks another process.
    System::Call 'kernel32::CreateFile(t "$CanonPrefix", i 0, i 7, i 0, i 3, i 33554432, i 0) i .r0'
    IntCmp $0 -1 canonFail
    System::Call 'kernel32::GetFinalPathNameByHandle(i r0, t .r1, i 1024, i 0) i .r2'
    System::Call 'kernel32::CloseHandle(i r0)'
    IntCmp $2 0 canonFail canonFail canonLengthOk
  canonLengthOk:
    IntCmp $2 1024 canonFail canonStripPrefix canonFail
  canonStripPrefix:
    StrCpy $3 $1 8
    StrCmp $3 "\\?\UNC\" canonUncPrefix
    StrCpy $3 $1 4
    StrCmp $3 "\\?\" canonDosPrefix
    StrCpy $CanonOutput $1
    Goto canonTrim
  canonUncPrefix:
    StrCpy $2 $1 "" 8
    StrCpy $CanonOutput "\\$2"
    Goto canonTrim
  canonDosPrefix:
    StrCpy $CanonOutput $1 "" 4
  canonTrim:
    StrLen $3 $CanonOutput
    IntCmp $3 3 canonAppend canonAppend canonTrimBody
  canonTrimBody:
    IntOp $3 $3 - 1
    StrCpy $2 $CanonOutput 1 $3
    StrCmp $2 "\" 0 canonAppend
    StrCpy $CanonOutput $CanonOutput $3
  canonAppend:
    StrCmp $CanonRemainder "" canonDone
    StrLen $3 $CanonOutput
    IntOp $3 $3 - 1
    StrCpy $2 $CanonOutput 1 $3
    StrCmp $2 "\" canonAppendDirect
    StrCpy $CanonOutput "$CanonOutput\$CanonRemainder"
    Goto canonDone
  canonAppendDirect:
    StrCpy $CanonOutput "$CanonOutput$CanonRemainder"
  canonDone:
    Pop $3
    Pop $2
    Pop $1
    Pop $0
    Return
  canonFail:
    StrCpy $CanonOutput ""
    Pop $3
    Pop $2
    Pop $1
    Pop $0
FunctionEnd
!macroend
!insertmacro CanonicalizeFunction ""
!insertmacro CanonicalizeFunction "un."

!macro CanonProtected call input output
  StrCpy $CanonInput ${input}
  Call ${call}
  StrCpy ${output} $CanonOutput
  StrCmp ${output} "" 0 +2
    StrCpy ${output} ${input}
!macroend

; Reject $R5 when it is a DESCENDANT of a protected folder
; (the swap would rename e.g. $WINDIR\System32 or
; $PROFILE\Documents itself). The one allowed descent is the
; per-user Programs tree, where the default install lives.
!macro RejectProtectedDescendant protected suffix allowPrograms
  StrLen $R0 ${protected}
  IntOp $R0 $R0 + 1
  StrCpy $R2 $R5 $R0
  StrCmp $R2 "${protected}\" 0 descendantDone_${suffix}
!if ${allowPrograms} == 1
  StrLen $R0 $ProtPrograms
  IntOp $R0 $R0 + 1
  StrCpy $R2 $R5 $R0
  StrCmp $R2 "$ProtPrograms\" descendantDone_${suffix}
!endif
  Goto unsafeDir
  descendantDone_${suffix}:
!macroend

; The staged swap renames $INSTDIR itself, and the uninstaller
; deletes app files inside it: both are only safe for a real
; app folder, never a drive root or a shared system/profile
; folder the user picked by mistake. Returns 1 in $R7 when safe.
; The path is NORMALIZED first (forward slashes, trailing
; slash, "." and ".." segments, trailing dots/spaces Windows
; strips): "$LOCALAPPDATA\" and
; "$LOCALAPPDATA\Programs\..\.." used to bypass the exact
; comparisons below, and a trailing slash also turned the
; sibling staging path "$INSTDIR.lomatunes-staging" into a
; folder INSIDE the install dir. On success $INSTDIR itself
; is rewritten to the normalized form every later step uses.
!macro CheckInstallDirSafeFunction un
Function ${un}CheckInstallDirSafe
  Push $R0
  Push $R1
  Push $R2
  Push $R3
  Push $R4
  Push $R5
  Push $R6
  Push $R8
  Push $R9
  StrCpy $R7 0
  StrCpy $R6 $INSTDIR
  ; Forward slashes become backslashes.
  StrLen $R0 $R6
  StrCpy $R1 0
  slashLoop:
    IntCmp $R1 $R0 slashDone slashBody slashDone
  slashBody:
    StrCpy $R2 $R6 1 $R1
    StrCmp $R2 "/" 0 slashNext
      StrCpy $R3 $R6 $R1
      IntOp $R4 $R1 + 1
      StrCpy $R5 $R6 "" $R4
      StrCpy $R6 "$R3\$R5"
    slashNext:
    IntOp $R1 $R1 + 1
    Goto slashLoop
  slashDone:
  ; Only drive-rooted (C:\...) or UNC (\\server\share\...) paths
  ; are install folders; relative and drive-relative (C:foo)
  ; forms depend on a working directory nobody controls here.
  ; $R5 = normalized path built so far, $R9 = its segment
  ; count, $R4 = protected segments ".." may never pop
  ; (the drive, or the UNC server+share).
  StrCpy $R2 $R6 2
  StrCmp $R2 "\\" uncPath
  StrCpy $R2 $R6 1 1
  StrCmp $R2 ":" 0 unsafeDir
  StrCpy $R2 $R6 1 2
  StrCmp $R2 "\" drivePath
  StrCmp $R2 "" drivePath
  Goto unsafeDir
  drivePath:
    StrCpy $R5 $R6 2
    StrCpy $R9 1
    StrCpy $R4 1
    StrCpy $R1 2
    Goto segLoop
  uncPath:
    StrCpy $R5 "\\"
    StrCpy $R9 0
    StrCpy $R4 2
    StrCpy $R1 2
  segLoop:
    StrLen $R0 $R6
    IntCmp $R1 $R0 segDone segBody segDone
  segBody:
    StrCpy $R2 $R1
    findSegEnd:
      IntCmp $R2 $R0 foundSeg findSegBody foundSeg
    findSegBody:
      StrCpy $R3 $R6 1 $R2
      StrCmp $R3 "\" foundSeg
      IntOp $R2 $R2 + 1
      Goto findSegEnd
    foundSeg:
      IntOp $R3 $R2 - $R1
      StrCpy $R8 $R6 $R3 $R1
      IntOp $R1 $R2 + 1
      StrCmp $R8 "" segLoop
      StrCmp $R8 "." segLoop
      StrCmp $R8 ".." popSeg
      ; Windows strips trailing dots/spaces from a segment
      ; ("Programs." is Programs): strip them here too, or
      ; the protected-folder comparisons below are bypassed.
      trimSeg:
        StrLen $R3 $R8
        IntCmp $R3 0 segLoop segLoop trimSegBody
      trimSegBody:
        IntOp $R3 $R3 - 1
        StrCpy $R2 $R8 1 $R3
        StrCmp $R2 "." trimSegCut
        StrCmp $R2 " " trimSegCut
        Goto appendSeg
      trimSegCut:
        StrCpy $R8 $R8 $R3
        Goto trimSeg
      appendSeg:
        StrLen $R3 $R5
        IntOp $R3 $R3 - 1
        StrCpy $R2 $R5 1 $R3
        StrCmp $R2 "\" appendDirect
        StrCpy $R5 "$R5\$R8"
        Goto appendedSeg
      appendDirect:
        StrCpy $R5 "$R5$R8"
      appendedSeg:
        IntOp $R9 $R9 + 1
        Goto segLoop
    popSeg:
      IntCmp $R9 $R4 segLoop segLoop popSegBody
    popSegBody:
      StrLen $R2 $R5
      findLastSlash:
        IntOp $R2 $R2 - 1
        StrCpy $R8 $R5 1 $R2
        StrCmp $R8 "\" lastSlashFound
        IntCmp $R2 0 lastSlashFound findLastSlash findLastSlash
      lastSlashFound:
        StrCpy $R5 $R5 $R2
        IntOp $R9 $R9 - 1
        Goto segLoop
  segDone:
  ; Root/share only, or a protected shared folder: unsafe.
  IntCmp $R9 $R4 unsafeDir unsafeDir checkProtected
  checkProtected:
  ; Canonicalize before comparing: 8.3 aliases, junctions,
  ; symlinks and subst drives resolve to the real folder, for
  ; the candidate and for every protected folder (a redirected
  ; profile/AppData compares by its real target too). A
  ; candidate with no existing ancestor fails closed.
  StrCpy $CanonInput $R5
  Call ${un}CanonicalizeInstallPath
  StrCmp $CanonOutput "" unsafeDir
  StrCpy $R5 $CanonOutput
  !insertmacro CanonProtected ${un}CanonicalizeInstallPath $LOCALAPPDATA $ProtLocal
  !insertmacro CanonProtected ${un}CanonicalizeInstallPath "$LOCALAPPDATA\Programs" $ProtPrograms
  !insertmacro CanonProtected ${un}CanonicalizeInstallPath $APPDATA $ProtAppData
  !insertmacro CanonProtected ${un}CanonicalizeInstallPath $PROFILE $ProtProfile
  !insertmacro CanonProtected ${un}CanonicalizeInstallPath $WINDIR $ProtWinDir
  !insertmacro CanonProtected ${un}CanonicalizeInstallPath $PROGRAMFILES $ProtProgramFiles
  !insertmacro CanonProtected ${un}CanonicalizeInstallPath $PROGRAMFILES64 $ProtProgramFiles64
  StrLen $R0 $R5
  ${If} $R0 <= 3
    Goto unsafeDir
  ${EndIf}
  ${If} $R5 == $ProtLocal
  ${OrIf} $R5 == $ProtPrograms
  ${OrIf} $R5 == $ProtAppData
  ${OrIf} $R5 == $ProtProfile
  ${OrIf} $R5 == $ProtWinDir
  ${OrIf} $R5 == $ProtProgramFiles
  ${OrIf} $R5 == $ProtProgramFiles64
    Goto unsafeDir
  ${EndIf}
  ; A DESCENDANT of a protected folder is unsafe too: the
  ; swap renames the chosen folder itself, so picking
  ; $WINDIR\System32, $PROGRAMFILES\Common Files,
  ; $PROFILE\Documents or $LOCALAPPDATA\Microsoft would
  ; rename a shared system/profile folder. Only the per-user
  ; Programs tree (the default) may be descended into.
  !insertmacro RejectProtectedDescendant $ProtWinDir windir 0
  !insertmacro RejectProtectedDescendant $ProtProgramFiles programfiles 0
  !insertmacro RejectProtectedDescendant $ProtProgramFiles64 programfiles64 0
  !insertmacro RejectProtectedDescendant $ProtAppData appdata 0
  !insertmacro RejectProtectedDescendant $ProtLocal localappdata 1
  !insertmacro RejectProtectedDescendant $ProtProfile profile 1
  ; An ANCESTOR of a protected folder is just as unsafe: the
  ; swap would rename C:\Users or ...\AppData itself, which
  ; is exactly where ".." segments can land the path.
  StrLen $R0 $R5
  IntOp $R0 $R0 + 1
  StrCpy $R2 $ProtProfile $R0
  StrCmp $R2 "$R5\" unsafeDir
  StrCpy $R2 $ProtLocal $R0
  StrCmp $R2 "$R5\" unsafeDir
  StrCpy $R2 $ProtAppData $R0
  StrCmp $R2 "$R5\" unsafeDir
  StrCpy $R2 $ProtWinDir $R0
  StrCmp $R2 "$R5\" unsafeDir
  StrCpy $R2 $ProtProgramFiles $R0
  StrCmp $R2 "$R5\" unsafeDir
  StrCpy $R2 $ProtProgramFiles64 $R0
  StrCmp $R2 "$R5\" unsafeDir
  StrCpy $INSTDIR $R5
  StrCpy $R7 1
  unsafeDir:
  Pop $R9
  Pop $R8
  Pop $R6
  Pop $R5
  Pop $R4
  Pop $R3
  Pop $R2
  Pop $R1
  Pop $R0
FunctionEnd
!macroend
!insertmacro CheckInstallDirSafeFunction ""
!insertmacro CheckInstallDirSafeFunction "un."

Function ValidateInstallDirPage
  Call CheckInstallDirSafe
  ${If} $R7 != 1
    DetailPrint "Refusing unsafe install folder: $INSTDIR"
    Abort "$(installFailed)"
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
  ; Platform gate: x64 Windows 10 1809 (build 17763) or later,
  ; matching the release notes. The distribution is x64-only
  ; (exe, CPython, FFmpeg, WebView2); on ARM64/x86 or an older
  ; Windows the old behaviour was a half-installed app that
  ; could not start. Fail before anything is touched.
  ${IfNot} ${RunningX64}
    DetailPrint "LomaTunes requires 64-bit Windows (x64)."
    Abort "$(installFailed)"
  ${EndIf}
  ${IfNot} ${AtLeastWin10}
    DetailPrint "LomaTunes requires Windows 10 version 1809 (build 17763) or later."
    Abort "$(installFailed)"
  ${EndIf}
  ReadRegStr $R0 HKLM "SOFTWARE\Microsoft\Windows NT\CurrentVersion" "CurrentBuildNumber"
  ${If} $R0 == ""
  ${OrIf} $R0 < 17763
    DetailPrint "LomaTunes requires Windows 10 version 1809 (build 17763) or later; this system reports build $R0."
    Abort "$(installFailed)"
  ${EndIf}
  ; Update in place over a previous installation.
  ReadRegStr $R0 HKCU "${UNINSTKEY}" "InstallLocation"
  ${If} $R0 != ""
    StrCpy $INSTDIR $R0
  ${EndIf}
  Call CheckInstallDirSafe
  ${If} $R7 != 1
    DetailPrint "Ignoring unsafe recorded install folder: $INSTDIR"
    StrCpy $INSTDIR "$LOCALAPPDATA\Programs\${INSTALLDIRNAME}"
  ${EndIf}
FunctionEnd

; Kill orphan ffmpeg.exe children of THIS install (audio decode /
; videoclip remux processes survive a killed app and lock
; ffmpeg\ffmpeg.exe, so the overwrite failed or left the old
; binary next to the new notice/license). Scoped by exact path:
; a user's own ffmpeg elsewhere is never touched. Fails closed:
; only a verified-empty process list lets the install proceed.
!macro KillOrphanFFmpegFunction un
Function ${un}KillOrphanFFmpeg
  ; Path via environment, never interpolated: an apostrophe in
  ; the user profile path would break the PowerShell string.
  ; Retry like the app kill loop (20 x 250ms): one attempt +
  ; 250ms aborted the install whenever ffmpeg was slow to die
  ; or respawned by a dying app instance. Still fails closed:
  ; only a verified-empty process list lets the install proceed.
  System::Call 'kernel32::SetEnvironmentVariable(t "LOMATUNES_INSTDIR", t "$INSTDIR")'
  StrCpy $R6 0
  orphanFFmpegKillLoop:
    nsExec::ExecToStack '"$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -Command "$$target = Join-Path $$env:LOMATUNES_INSTDIR $\'ffmpeg\ffmpeg.exe$\'; Get-Process ffmpeg -ErrorAction SilentlyContinue | Where-Object { $$_.Path -eq $$target } | Stop-Process -Force -ErrorAction SilentlyContinue; Start-Sleep -Milliseconds 250; if (Get-Process ffmpeg -ErrorAction SilentlyContinue | Where-Object { $$_.Path -eq $$target }) { exit 1 }"'
    Pop $R4
    Pop $R5
    FileOpen $R8 "$TEMP\lomatunes-installer-diag.log" a
    FileWrite $R8 "orphan-ffmpeg exit=$R4 out=$R5$\r$\n"
    FileClose $R8
    StrCmp $R4 "0" orphanFFmpegGone
    IntOp $R6 $R6 + 1
    IntCmp $R6 20 orphanFFmpegKillFailed orphanFFmpegKillLoop orphanFFmpegKillLoop
    orphanFFmpegKillFailed:
      Abort "$(closeAppFailed)"
  orphanFFmpegGone:
FunctionEnd
!macroend
!insertmacro KillOrphanFFmpegFunction ""
!insertmacro KillOrphanFFmpegFunction "un."

; Verify the FFmpeg payload this installer carries -- hash,
; version and notice -- BEFORE anything is overwritten: extract
; it to a temp folder and check the exact bytes, so a corrupt or
; mismatched payload aborts with the previous installation (and
; the running app) still untouched.
Function VerifyFFmpegPayload
!ifdef BOOTSTRAPPER
  ; No carried FFmpeg payload to verify: the download stage
  ; hash-verifies the staged ffmpeg.exe and checks its sidecar,
  ; notice and license before the swap (LomaTunes-Bootstrap.ps1).
  DetailPrint "FFmpeg payload arrives with the downloaded app; verified during download."
  Return
!endif
  ClearErrors
  ; Unique temp dir per installer run (GetTempFileName reserves
  ; a name atomically; the file is deleted and the name reused
  ; as the folder): the old fixed path collided with a second
  ; concurrent installer and with a stale locked folder from a
  ; crashed run, failing verification for an unrelated reason.
  StrCpy $R6 ""
  System::Call 'kernel32::GetTempFileName(t "$TEMP", t "ltv", i 0, t .R6) i .R7'
  StrCmp $R7 "0" ffmpegPayloadBad
  Delete "$R6"
  SetOutPath "$R6"
  File "${DISTDIR}\ffmpeg\ffmpeg.exe"
  File "${DISTDIR}\ffmpeg\LICENSE.txt"
  File "${DISTDIR}\ffmpeg\FFMPEG-NOTICE.txt"
  File "${DISTDIR}\ffmpeg\ffmpeg.exe.sha256"
  IfErrors ffmpegPayloadBad ffmpegPayloadExtracted
  ffmpegPayloadExtracted:
  System::Call 'kernel32::SetEnvironmentVariable(t "LOMATUNES_FFMPEG_VERIFY", t "$R6")'
  nsExec::ExecToStack '"$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -Command "$$dir = $$env:LOMATUNES_FFMPEG_VERIFY; $$sha = [Security.Cryptography.SHA256]::Create(); $$hash = ([BitConverter]::ToString($$sha.ComputeHash([IO.File]::ReadAllBytes((Join-Path $$dir $\'ffmpeg.exe$\'))))).Replace($\'-$\', $\'$\').ToLowerInvariant(); $$recorded = (Get-Content -LiteralPath (Join-Path $$dir $\'ffmpeg.exe.sha256$\') -Raw).Trim().ToLowerInvariant(); if ($$hash -ne $$recorded) { exit 1 }; $$version = & (Join-Path $$dir $\'ffmpeg.exe$\') -version 2>&1 | Out-String; if (-not $$version.Contains($\'ffmpeg version ${FFMPEG_VERSION}$\')) { exit 1 }; if ($$version -match $\'--enable-gpl|--enable-nonfree$\') { exit 1 }; $$notice = Get-Content -LiteralPath (Join-Path $$dir $\'FFMPEG-NOTICE.txt$\') -Raw; if (-not $$notice.Contains($\'FFmpeg ${FFMPEG_VERSION}$\') -or -not $$notice.Contains($\'LomaAudioEngine$\')) { exit 1 }; $$license = Get-Content -LiteralPath (Join-Path $$dir $\'LICENSE.txt$\') -Raw; if ($$license -notmatch $\'GNU LESSER GENERAL PUBLIC LICENSE$\') { exit 1 }"'
  Pop $R4
  Pop $R5
  FileOpen $R8 "$TEMP\lomatunes-installer-diag.log" a
  FileWrite $R8 "ffmpeg-verify exit=$R4 dir=$R6 out=$R5$\r$\n"
  FileClose $R8
  RMDir /r "$R6"
  StrCmp $R4 "0" ffmpegPayloadOk
  ffmpegPayloadBad:
    ; Every error path removes the temp extraction (a partial
    ; ffmpeg.exe left in TEMP on extraction failure was the
    ; leak); $R6 is "" only when GetTempFileName itself
    ; failed and there is nothing to remove.
    StrCmp $R6 "" ffmpegPayloadAbort
    RMDir /r "$R6"
  ffmpegPayloadAbort:
    Abort "$(ffmpegIncomplete)"
  ffmpegPayloadOk:
FunctionEnd

; Hot update rename-aside / restore / commit. The applied hot
; bundle is RENAMED aside (never deleted) once the new install
; verifies, and only deleted at the commit point after the
; registry/version marker land: a failure in between rolls the
; previous app back WITH its hot update, instead of restoring
; the old binary over a hotupdate folder already wiped.
!macro HotupdateAsideDir name
  RMDir /r "$LOCALAPPDATA\${DATADIRNAME}\hotupdate\${name}.lomatunes-rollback"
  IfFileExists "$LOCALAPPDATA\${DATADIRNAME}\hotupdate\${name}.lomatunes-rollback\*.*" 0 asideClean_${name}
    Goto installFail
  asideClean_${name}:
  IfFileExists "$LOCALAPPDATA\${DATADIRNAME}\hotupdate\${name}\*.*" 0 asideDone_${name}
    ClearErrors
    Rename "$LOCALAPPDATA\${DATADIRNAME}\hotupdate\${name}" "$LOCALAPPDATA\${DATADIRNAME}\hotupdate\${name}.lomatunes-rollback"
    IfErrors installFail
    IfFileExists "$LOCALAPPDATA\${DATADIRNAME}\hotupdate\${name}.lomatunes-rollback\*.*" 0 installFail
    IfFileExists "$LOCALAPPDATA\${DATADIRNAME}\hotupdate\${name}\*.*" 0 asideDone_${name}
      Goto installFail
  asideDone_${name}:
!macroend
!macro HotupdateRestoreDir name
  IfFileExists "$LOCALAPPDATA\${DATADIRNAME}\hotupdate\${name}.lomatunes-rollback\*.*" 0 restoreDone_${name}
    RMDir /r "$LOCALAPPDATA\${DATADIRNAME}\hotupdate\${name}"
    ClearErrors
    Rename "$LOCALAPPDATA\${DATADIRNAME}\hotupdate\${name}.lomatunes-rollback" "$LOCALAPPDATA\${DATADIRNAME}\hotupdate\${name}"
    IfErrors 0 restoreDone_${name}
      DetailPrint "Hot update preserved at $LOCALAPPDATA\${DATADIRNAME}\hotupdate\${name}.lomatunes-rollback (could not be restored)"
  restoreDone_${name}:
!macroend
!macro HotupdateCommitDir name
  RMDir /r "$LOCALAPPDATA\${DATADIRNAME}\hotupdate\${name}.lomatunes-rollback"
  IfFileExists "$LOCALAPPDATA\${DATADIRNAME}\hotupdate\${name}.lomatunes-rollback\*.*" 0 commitAsideDone_${name}
    DetailPrint "Previous hot update copy left at $LOCALAPPDATA\${DATADIRNAME}\hotupdate\${name}.lomatunes-rollback (could not be removed)"
  commitAsideDone_${name}:
  ; Empty leftover folder the rename-aside did not move.
  RMDir "$LOCALAPPDATA\${DATADIRNAME}\hotupdate\${name}"
!macroend

Section "Install"
  ; Silent installs skip the directory page and /D= can carry
  ; any path: re-validate (and normalize) here, before the
  ; staging/backup sibling names are derived from $INSTDIR.
  Call CheckInstallDirSafe
  ${If} $R7 != 1
    DetailPrint "Refusing unsafe install folder: $INSTDIR"
    Abort "$(installFailed)"
  ${EndIf}
  StrCpy $Swapped "0"
  StrCpy $FailText "$(installFailed)"
  StrCpy $FailStep "start"
  ; Compile-time identity until the bootstrapper download stage
  ; replaces it with the payload's real version/pin (embedded
  ; builds keep these values for the whole install).
  StrCpy $AppVersionDisplay "${VERSIONDISPLAY}"
!ifdef ONLINE
  StrCpy $PythonUrl "${PYTHON_URL}"
  StrCpy $PythonSha256 "${PYTHON_SHA256}"
!else
  StrCpy $PythonUrl ""
  StrCpy $PythonSha256 ""
!endif
  StrCpy $HadPreviousInstall "0"
  StrCpy $HotupdateAside "0"
  StrCpy $RegistryTouched "0"
  StrCpy $VersionMarkerTouched "0"
  StrCpy $ShortcutsTouched "0"
  ; Snapshot everything a rollback must put back exactly as it
  ; was: uninstall registry entry, installed-version marker
  ; and shortcut existence. Writing the new values before the
  ; commit point is only recoverable because these are saved.
  StrCpy $OldRegExists "0"
  ReadRegStr $OldDisplayName HKCU "${UNINSTKEY}" "DisplayName"
  ReadRegStr $OldDisplayVersion HKCU "${UNINSTKEY}" "DisplayVersion"
  ReadRegStr $OldPublisher HKCU "${UNINSTKEY}" "Publisher"
  ReadRegStr $OldInstallLocation HKCU "${UNINSTKEY}" "InstallLocation"
  ReadRegStr $OldDisplayIcon HKCU "${UNINSTKEY}" "DisplayIcon"
  ReadRegStr $OldUninstallString HKCU "${UNINSTKEY}" "UninstallString"
  ReadRegStr $OldInstallerLanguage HKCU "${UNINSTKEY}" "Installer Language"
  ReadRegDWORD $OldNoModify HKCU "${UNINSTKEY}" "NoModify"
  ReadRegDWORD $OldNoRepair HKCU "${UNINSTKEY}" "NoRepair"
  ReadRegDWORD $OldEstimatedSize HKCU "${UNINSTKEY}" "EstimatedSize"
  ${If} $OldDisplayName != ""
  ${OrIf} $OldInstallLocation != ""
    StrCpy $OldRegExists "1"
  ${EndIf}
  StrCpy $OldVersionMarkerExists "0"
  StrCpy $OldVersionMarker ""
  IfFileExists "$LOCALAPPDATA\${DATADIRNAME}\installed-version.txt" 0 snapshotMarkerDone
    ClearErrors
    FileOpen $0 "$LOCALAPPDATA\${DATADIRNAME}\installed-version.txt" r
    IfErrors snapshotMarkerDone
    FileRead $0 $OldVersionMarker
    FileClose $0
    StrCpy $OldVersionMarkerExists "1"
  snapshotMarkerDone:
  StrCpy $DesktopShortcutExisted "0"
  IfFileExists "$DESKTOP\${PRODUCTNAME}.lnk" 0 snapshotDesktopDone
    StrCpy $DesktopShortcutExisted "1"
  snapshotDesktopDone:
  StrCpy $StartMenuShortcutExisted "0"
  IfFileExists "$SMPROGRAMS\${PRODUCTNAME}.lnk" 0 snapshotStartMenuDone
    StrCpy $StartMenuShortcutExisted "1"
  snapshotStartMenuDone:
  ClearErrors
  Call VerifyFFmpegPayload
  ; Helper scripts + prerequisite installers go to a unique temp
  ; folder, never into the install folder being replaced.
  StrCpy $HelperDir ""
  System::Call 'kernel32::GetTempFileName(t "$TEMP", t "lth", i 0, t .R6) i .R7'
  StrCmp $R7 "0" helperDirFailed
  Delete "$R6"
  StrCpy $HelperDir $R6
  ClearErrors
  SetOutPath "$HelperDir"
  File "install-prerequisites.ps1"
  File "distribution-files.ps1"
  File "close-install-processes.ps1"
!ifdef BOOTSTRAPPER
  File "LomaTunes-Bootstrap.ps1"
!endif
!ifndef ONLINE
  File /oname=windowsappruntimeinstall-x64.exe "prereqs\windowsappruntimeinstall-x64.exe"
  File /oname=MicrosoftEdgeWebview2Setup.exe "prereqs\MicrosoftEdgeWebview2Setup.exe"
!endif
  IfErrors helperDirFailed helperDirOk
  helperDirFailed:
    Abort "$(installFailed)"
  helperDirOk:
  ; Prerequisites FIRST (Windows App SDK + WebView2 version/
  ; health), before the app is closed or any file overwritten:
  ; a missing runtime or failed download aborts with the
  ; previous installation and hot update completely untouched.
  ; The Python payload phase runs after the staged swap.
!ifdef ONLINE
  nsExec::ExecToStack '"$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "$HelperDir\install-prerequisites.ps1" -Mode online -Phase Prerequisites -Destination "$INSTDIR" -PythonUrl "$PythonUrl" -PythonSha256 "$PythonSha256"'
!else
  nsExec::ExecToStack '"$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "$HelperDir\install-prerequisites.ps1" -Mode offline -Phase Prerequisites -Destination "$INSTDIR" -OfflineRuntimeInstaller "$HelperDir\windowsappruntimeinstall-x64.exe" -OfflineWebView2Installer "$HelperDir\MicrosoftEdgeWebview2Setup.exe"'
!endif
  Pop $0
  Pop $2
  DetailPrint "$2"
  ${If} $0 != 0
    RMDir /r "$HelperDir"
    Abort "$(componentsFailed)"
  ${EndIf}
!ifdef BOOTSTRAPPER
  ; Download stage, still before the app is closed or anything
  ; overwritten: manifest + changed files from GitHub into the
  ; staging sibling, every file SHA-256 verified, unchanged
  ; files reused from the current install (reinstall = delta
  ; update). No network / bad payload aborts here with the
  ; previous installation, hot update and user data untouched
  ; and no half-installed folder; the script removes its staging
  ; on failure and this block removes any remainder.
  StrCpy $StagingDir "$INSTDIR.lomatunes-staging"
  DetailPrint "Downloading the current ${PRODUCTNAME} from GitHub..."
  nsExec::ExecToStack '"$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "$HelperDir\LomaTunes-Bootstrap.ps1" -StagingDir "$StagingDir" -InstallDir "$INSTDIR" -Repo "${BOOTSTRAP_REPO}" -Branch "${BOOTSTRAP_BRANCH}" -ExeName "${EXENAME}" -ResultFile "$HelperDir\bootstrap-result.txt"'
  Pop $0
  Pop $2
  DetailPrint "$2"
  ${If} $0 != 0
    RMDir /r "$StagingDir"
    RMDir /r "$HelperDir"
    Abort "$(componentsFailed)"
  ${EndIf}
  Call ReadBootstrapResult
  ${If} $R7 != 1
    DetailPrint "Downloaded payload did not report its version."
    RMDir /r "$StagingDir"
    RMDir /r "$HelperDir"
    Abort "$(componentsFailed)"
  ${EndIf}
  ; Davi 2026-12-29: show the difference plainly -- how many
  ; files actually downloaded vs reused from the install on
  ; disk (installed-vs-latest hash comparison; a first install
  ; downloads everything, skipped versions still land in one go).
  DetailPrint "Arquivos baixados: $BootstrapDownloaded ($BootstrapBytesDownloaded bytes) - reaproveitados da instalacao atual: $BootstrapReused ($BootstrapBytesReused bytes)"
  FileOpen $R8 "$TEMP\lomatunes-installer-diag.log" a
  FileWrite $R8 "bootstrap version=$AppVersionDisplay filesDownloaded=$BootstrapDownloaded filesReused=$BootstrapReused bytesDownloaded=$BootstrapBytesDownloaded bytesReused=$BootstrapBytesReused$\r$\n"
  FileClose $R8
  DetailPrint "Installing ${PRODUCTNAME} $AppVersionDisplay"
!endif
  ; Kill any running copy and CONFIRM it is gone before the swap:
  ; an ignored taskkill left a partial overwrite (new bundle,
  ; old exe/fingerprint) and the old JS kept running over the
  ; new install (Davi 2026-12-26). The check fails CLOSED:
  ; findstr exit 1 (no match) is the only proof the process is
  ; gone; exit 0 means still running, and any other result
  ; (tasklist/findstr/cmd failure) is unknown -- retry, then
  ; abort, never treat unknown as gone.
  StrCpy $R3 0
  killLoop:
    nsExec::ExecToLog 'taskkill /IM "${EXENAME}" /F'
    Sleep 250
    nsExec::ExecToStack 'cmd /c tasklist /FI "IMAGENAME eq ${EXENAME}" /NH | findstr /I /C:"${EXENAME}"'
    Pop $R4
    Pop $R5
    StrCmp $R4 "1" notRunning
    IntOp $R3 $R3 + 1
    IntCmp $R3 20 killFailed killLoop killLoop
    killFailed:
      RMDir /r "$HelperDir"
      Abort "$(closeAppFailed)"
    notRunning:
  ; Leftover updater PowerShell / WebView2 children can hold the
  ; folder after the app itself closed (Davi 2026-12-30: "close
  ; the app" with the app already closed). Close scoped holders
  ; and name any that remain instead of a generic refusal.
  nsExec::ExecToStack '"$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "$HelperDir\close-install-processes.ps1" -InstallDir "$INSTDIR"'
  Pop $0
  Pop $2
  DetailPrint "$2"
  ${If} $0 != 0
    RMDir /r "$HelperDir"
    Abort "$2"
  ${EndIf}
  Call KillOrphanFFmpeg
  ; Staging + backup are siblings of the install folder (same
  ; volume, so the swap is a rename, never a copy). Leftovers
  ; from a crashed installer are reconciled first: staging was
  ; never committed, and a backup with no install folder is
  ; the previous install to restore; a backup beside a present
  ; install folder means the swap had completed.
  StrCpy $StagingDir "$INSTDIR.lomatunes-staging"
  StrCpy $BackupDir "$INSTDIR.lomatunes-backup"
!ifdef BOOTSTRAPPER
  ; Staging is the verified download from above, not a leftover:
  ; it must still be there, and it is never deleted here.
  IfFileExists "$StagingDir\${EXENAME}" stagingClean
    Goto installFail
  stagingClean:
!else
  RMDir /r "$StagingDir"
  IfFileExists "$StagingDir\*.*" 0 stagingClean
    Goto installFail
  stagingClean:
!endif
  IfFileExists "$BackupDir\*.*" 0 backupClean
  IfFileExists "$INSTDIR\*.*" backupBesideInstall
    Rename "$BackupDir" "$INSTDIR"
    IfErrors installFail backupClean
  backupBesideInstall:
    RMDir /r "$BackupDir"
    IfFileExists "$BackupDir\*.*" 0 backupClean
      Goto installFail
  backupClean:
  ClearErrors
  StrCpy $FailStep "extract-staging"
!ifdef BOOTSTRAPPER
  ; Nothing embedded to extract: staging already holds the
  ; downloaded, hash-verified app (see the download stage).
  DetailPrint "Staged downloaded app $AppVersionDisplay"
!else
  SetOutPath "$StagingDir"
  File /r "${DISTDIR}\*.*"
  IfErrors installFail
!endif
  ; Verify the staged copy byte-for-byte against the manifest
  ; the workflow generated after the last packaging mutation
  ; (bootstrapper: the distribution manifest the payload carried
  ; or the download stage synthesized from the native manifest).
  StrCpy $FailStep "verify-staging"
  nsExec::ExecToStack '"$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "$HelperDir\distribution-files.ps1" -Mode Verify -Root "$StagingDir"'
  Pop $0
  Pop $2
  DetailPrint "$2"
  ${If} $0 != 0
    Goto installFail
  ${EndIf}
  IfFileExists "$StagingDir\${EXENAME}" +2
    Goto installFail
  IfFileExists "$StagingDir\Bundle\index.windows.bundle" +2
    Goto installFail
!ifdef TESTING
  IfFileExists "$StagingDir\native-fingerprint.json" +2
    Goto installFail
  ; The staged identity must name the version being installed:
  ; embedded builds know it at compile time, the bootstrapper
  ; read it from the downloaded payload's manifest.
  nsExec::ExecToStack 'cmd /c findstr /C:"versionDisplay" "$StagingDir\native-fingerprint.json" | findstr /C:"$AppVersionDisplay"'
  Pop $R4
  Pop $R5
  StrCmp $R4 "0" stagedVersionOk
    Goto installFail
  stagedVersionOk:
!ifdef BOOTSTRAPPER
  ; The payload's hot-update base may be older than the delivery
  ; version (that is the point of updating without a new
  ; installer); it only has to be declared, with its commit.
  nsExec::ExecToStack 'cmd /c findstr /C:"baseVersionDisplay" "$StagingDir\native-fingerprint.json"'
!else
  nsExec::ExecToStack 'cmd /c findstr /C:"baseVersionDisplay" "$StagingDir\native-fingerprint.json" | findstr /C:"${VERSIONDISPLAY}"'
!endif
  Pop $R4
  Pop $R5
  StrCmp $R4 "0" stagedBaseVersionOk
    Goto installFail
  stagedBaseVersionOk:
  nsExec::ExecToStack 'cmd /c findstr /C:"baseCommit" "$StagingDir\native-fingerprint.json"'
  Pop $R4
  Pop $R5
  StrCmp $R4 "0" stagedBaseCommitOk
    Goto installFail
  stagedBaseCommitOk:
!endif
  ; Carry user files over; obsolete app files from the previous
  ; manifest are reconciled away by the swap (never copied).
  IfFileExists "$INSTDIR\*.*" 0 preserveDone
  StrCpy $FailStep "preserve-user-files"
    nsExec::ExecToStack '"$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "$HelperDir\distribution-files.ps1" -Mode Preserve -Root "$INSTDIR" -Staging "$StagingDir"'
    Pop $0
    Pop $2
    DetailPrint "$2"
    ${If} $0 != 0
      Goto installFail
    ${EndIf}
!ifdef ONLINE
    ; The online distribution has no python\ tree: carry the
    ; installed one (and the root Python DLLs) into staging so
    ; the swap does not force a payload re-download, and a
    ; rollback still has the untouched original in the backup.
    System::Call 'kernel32::SetEnvironmentVariable(t "LOMATUNES_OLD_INSTDIR", t "$INSTDIR")'
    System::Call 'kernel32::SetEnvironmentVariable(t "LOMATUNES_STAGING", t "$StagingDir")'
    nsExec::ExecToStack '"$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -Command "$$old = $$env:LOMATUNES_OLD_INSTDIR; $$stage = $$env:LOMATUNES_STAGING; if ((Test-Path (Join-Path $$old $\'python$\')) -and -not (Test-Path (Join-Path $$stage $\'python$\'))) { Copy-Item (Join-Path $$old $\'python$\') (Join-Path $$stage $\'python$\') -Recurse -Force }; foreach ($$dll in @($\'python312.dll$\', $\'vcruntime140.dll$\', $\'vcruntime140_1.dll$\', $\'msvcp140.dll$\')) { $$src = Join-Path $$old $$dll; $$dst = Join-Path $$stage $$dll; if ((Test-Path $$src) -and -not (Test-Path $$dst)) { Copy-Item $$src $$dst -Force } }"'
    Pop $0
    Pop $2
    DetailPrint "$2"
    ${If} $0 != 0
      Goto installFail
    ${EndIf}
!endif
  StrCpy $FailStep "write-uninstaller"
  preserveDone:
  ClearErrors
  WriteUninstaller "$StagingDir\uninstall.exe"
  IfErrors installFail
  ; Sentinel in the staged tree: after every rename the
  ; sentinel's location proves WHICH tree is where, instead
  ; of trusting Rename's error flag or a "\*.*" existence
  ; probe (an empty folder fails that probe). The backup
  ; tree gets its own sentinel before it is renamed aside.
  StrCpy $FailStep "staging-sentinel"
  ClearErrors
  FileOpen $0 "$StagingDir\.lomatunes-new-install" w
  IfErrors installFail
  FileWrite $0 "$AppVersionDisplay"
  FileClose $0
  ; The swap: previous install -> backup, staging -> install.
  ; Either rename failing restores the previous install, and
  ; every rename is verified by its sentinel arriving.
  ClearErrors
  RMDir "$INSTDIR"
  IfFileExists "$INSTDIR\*.*" 0 swapStaging
    StrCpy $HadPreviousInstall "1"
    StrCpy $FailStep "backup-sentinel"
    ClearErrors
    FileOpen $0 "$INSTDIR\.lomatunes-backup" w
    IfErrors installFail
    FileWrite $0 "$AppVersionDisplay"
    FileClose $0
    StrCpy $FailStep "backup-rename"
    SetOutPath "$TEMP"
    RMDir "$BackupDir"
    ClearErrors
    Rename "$INSTDIR" "$BackupDir"
    IfErrors installFail
    IfFileExists "$BackupDir\.lomatunes-backup" 0 installFail
    IfFileExists "$INSTDIR\*.*" 0 swapStaging
      Goto installFail
  StrCpy $FailStep "swap"
  swapStaging:
  SetOutPath "$TEMP"
  RMDir "$INSTDIR"
  ClearErrors
  Rename "$StagingDir" "$INSTDIR"
  IfErrors swapFailed
  IfFileExists "$INSTDIR\.lomatunes-new-install" 0 swapFailed
  Goto swapDone
  swapFailed:
    ; Restore the previous install and verify by sentinel.
    ; If that rename fails the backup is PRESERVED untouched
    ; (installFail before the swap only drops staging), so
    ; the next installer run can still restore it.
    IfFileExists "$BackupDir\.lomatunes-backup" 0 installFail
      ClearErrors
      Rename "$BackupDir" "$INSTDIR"
      IfErrors installFail
      IfFileExists "$INSTDIR\.lomatunes-backup" 0 installFail
      Delete "$INSTDIR\.lomatunes-backup"
      Goto installFail
  StrCpy $FailStep "post-verify"
  swapDone:
  StrCpy $Swapped "1"
  ; Post-copy hash verify on the installed tree itself.
  nsExec::ExecToStack '"$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "$HelperDir\distribution-files.ps1" -Mode Verify -Root "$INSTDIR"'
  Pop $0
  Pop $2
  DetailPrint "$2"
  ${If} $0 != 0
    Goto installFail
  ${EndIf}
  IfFileExists "$INSTDIR\${EXENAME}" +2
    Goto installFail
  IfFileExists "$INSTDIR\Bundle\index.windows.bundle" +2
    Goto installFail
  StrCpy $FailStep "python-phase"
  ; Python payload phase (online download/repair or offline
  ; verification). Failure rolls the whole install back.
!ifdef ONLINE
  nsExec::ExecToStack '"$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "$HelperDir\install-prerequisites.ps1" -Mode online -Phase Python -Destination "$INSTDIR" -PythonUrl "$PythonUrl" -PythonSha256 "$PythonSha256"'
!else
  nsExec::ExecToStack '"$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "$HelperDir\install-prerequisites.ps1" -Mode offline -Phase Python -Destination "$INSTDIR" -OfflineRuntimeInstaller "$HelperDir\windowsappruntimeinstall-x64.exe" -OfflineWebView2Installer "$HelperDir\MicrosoftEdgeWebview2Setup.exe"'
!endif
  Pop $0
  Pop $2
  DetailPrint "$2"
  ${If} $0 != 0
    StrCpy $FailText "$(componentsFailed)"
    Goto installFail
  ${EndIf}
  IfFileExists "$INSTDIR\python\python312.dll" +3
    StrCpy $FailText "$(pythonIncomplete)"
    Goto installFail
  ; Bundled FFmpeg + its license must have landed with the
  ; distribution (both variants); never install a clip-less app
  ; silently.
  IfFileExists "$INSTDIR\ffmpeg\ffmpeg.exe" +3
    StrCpy $FailText "$(ffmpegIncomplete)"
    Goto installFail
  IfFileExists "$INSTDIR\ffmpeg\LICENSE.txt" +3
    StrCpy $FailText "$(ffmpegIncomplete)"
    Goto installFail
  IfFileExists "$INSTDIR\ffmpeg\FFMPEG-NOTICE.txt" +3
    StrCpy $FailText "$(ffmpegIncomplete)"
    Goto installFail
  IfFileExists "$INSTDIR\ffmpeg\ffmpeg.exe.sha256" +3
    StrCpy $FailText "$(ffmpegIncomplete)"
    Goto installFail
  IfFileExists "$INSTDIR\python-app\ytdlp\windows_video.py" +3
    StrCpy $FailText "$(pythonIncomplete)"
    Goto installFail
  ; Testing hot update: an installer is authoritative. The
  ; applied hot bundle is RENAMED aside only now that the new
  ; install verified, and deleted at the commit point below:
  ; a failure in the shortcut/registry/version steps rolls
  ; the previous app back WITH its hot update intact (the old
  ; delete-here order restored the old binary over a wiped
  ; hotupdate folder). Re-pulling from GitHub is cheap and
  ; the version counts up again from this base. Main has no
  ; hotupdate folder. Every rename is verified.
  StrCpy $FailStep "hotupdate-aside"
  StrCpy $HotupdateAside "1"
  !insertmacro HotupdateAsideDir current
  !insertmacro HotupdateAsideDir previous
  !insertmacro HotupdateAsideDir staging
  !insertmacro HotupdateAsideDir trash
  Delete "$LOCALAPPDATA\${DATADIRNAME}\hotupdate\state.json.lomatunes-rollback"
  IfFileExists "$LOCALAPPDATA\${DATADIRNAME}\hotupdate\state.json" 0 hotupdateStateAsideDone
    ClearErrors
    Rename "$LOCALAPPDATA\${DATADIRNAME}\hotupdate\state.json" "$LOCALAPPDATA\${DATADIRNAME}\hotupdate\state.json.lomatunes-rollback"
    IfErrors installFail
    IfFileExists "$LOCALAPPDATA\${DATADIRNAME}\hotupdate\state.json.lomatunes-rollback" 0 installFail
  hotupdateStateAsideDone:
  ClearErrors
  StrCpy $FailStep "shortcuts"
  StrCpy $ShortcutsTouched "1"
  CreateDirectory "$SMPROGRAMS"
  ClearErrors
  CreateShortCut "$SMPROGRAMS\${PRODUCTNAME}.lnk" "$INSTDIR\${EXENAME}" "" "$INSTDIR\LomaTunes.ico"
  IfErrors installFail
  ${If} $DesktopIcon == "1"
    ClearErrors
    Call CreateDesktopShortcut
    IfErrors installFail
  ${Else}
    ; Deleting an absent shortcut sets the error flag; that
    ; is the desired end state, not a failure.
    Delete "$DESKTOP\${PRODUCTNAME}.lnk"
    ClearErrors
  ${EndIf}
  StrCpy $FailStep "registry"
  StrCpy $RegistryTouched "1"
  ClearErrors
  WriteRegStr HKCU "${UNINSTKEY}" "DisplayName" "${PRODUCTNAME}"
  WriteRegStr HKCU "${UNINSTKEY}" "DisplayVersion" "$AppVersionDisplay"
  WriteRegStr HKCU "${UNINSTKEY}" "Publisher" "${PUBLISHER}"
  WriteRegStr HKCU "${UNINSTKEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTKEY}" "DisplayIcon" "$INSTDIR\LomaTunes.ico"
  WriteRegStr HKCU "${UNINSTKEY}" "UninstallString" '"$INSTDIR\uninstall.exe"'
  ; Uninstaller (MUI_UNGETLANGUAGE) reuses the install language.
  WriteRegStr HKCU "${UNINSTKEY}" "Installer Language" "$LANGUAGE"
  WriteRegDWORD HKCU "${UNINSTKEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINSTKEY}" "NoRepair" 1
  IfErrors installFail
  ; The registered version must read back as the version being
  ; installed (bootstrapper: the downloaded payload's version).
  ReadRegStr $R6 HKCU "${UNINSTKEY}" "DisplayVersion"
  StrCmp $R6 "$AppVersionDisplay" registryVersionOk
    Goto installFail
  registryVersionOk:
  ${GetSize} "$INSTDIR" "/S=0K" $0 $1 $2
  WriteRegDWORD HKCU "${UNINSTKEY}" "EstimatedSize" $0
  ; Disposable caches only; user data preserved. A cache folder
  ; that cannot be removed is reported in the log (the app's
  ; own post-install cache clear retries), never silent.
  RMDir /r "$LOCALAPPDATA\${DATADIRNAME}\audio_cache"
  IfFileExists "$LOCALAPPDATA\${DATADIRNAME}\audio_cache\*.*" 0 +2
    DetailPrint "audio_cache could not be cleared; the app will retry"
  RMDir /r "$LOCALAPPDATA\${DATADIRNAME}\video_cache"
  IfFileExists "$LOCALAPPDATA\${DATADIRNAME}\video_cache\*.*" 0 +2
    DetailPrint "video_cache could not be cleared; the app will retry"
  RMDir /r "$LOCALAPPDATA\${DATADIRNAME}\cache"
  IfFileExists "$LOCALAPPDATA\${DATADIRNAME}\cache\*.*" 0 +2
    DetailPrint "cache could not be cleared; the app will retry"
  RMDir /r "$INSTDIR\python-app\ytdlp\__pycache__"
  StrCpy $FailStep "version-marker"
  StrCpy $VersionMarkerTouched "1"
  CreateDirectory "$LOCALAPPDATA\${DATADIRNAME}"
  ClearErrors
  FileOpen $0 "$LOCALAPPDATA\${DATADIRNAME}\installed-version.txt" w
  IfErrors installFail
  FileWrite $0 "$AppVersionDisplay"
  FileClose $0
  ; The version marker must read back as the installed version.
  ClearErrors
  FileOpen $0 "$LOCALAPPDATA\${DATADIRNAME}\installed-version.txt" r
  IfErrors installFail
  FileRead $0 $R6
  FileClose $0
  StrCmp $R6 "$AppVersionDisplay" versionMarkerReadOk
    Goto installFail
  versionMarkerReadOk:
  ; Commit point: everything recoverable has verified
  ; (installed tree, Python, FFmpeg, shortcuts, registry
  ; readback, version marker). Only now are the renamed-aside
  ; hot update, the staging sentinel and the previous install
  ; copy deleted; failures here are reported, never fatal,
  ; and nothing after this point jumps to installFail.
  !insertmacro HotupdateCommitDir current
  !insertmacro HotupdateCommitDir previous
  !insertmacro HotupdateCommitDir staging
  !insertmacro HotupdateCommitDir trash
  RMDir /r "$LOCALAPPDATA\${DATADIRNAME}\hotupdate\current"
  IfFileExists "$LOCALAPPDATA\${DATADIRNAME}\hotupdate\current\*.*" 0 +2
    DetailPrint "hotupdate current could not be cleared"
  Delete "$LOCALAPPDATA\${DATADIRNAME}\hotupdate\state.json"
  IfFileExists "$LOCALAPPDATA\${DATADIRNAME}\hotupdate\state.json" 0 +2
    DetailPrint "hotupdate state could not be cleared"
  Delete "$LOCALAPPDATA\${DATADIRNAME}\hotupdate\state.json.lomatunes-rollback"
  Delete "$INSTDIR\.lomatunes-new-install"
  IfFileExists "$INSTDIR\.lomatunes-new-install" 0 +2
    DetailPrint "Install sentinel left at $INSTDIR\.lomatunes-new-install (could not be removed)"
  RMDir /r "$BackupDir"
  IfFileExists "$BackupDir\*.*" 0 backupRemoved
    DetailPrint "Previous install copy left at $BackupDir (could not be removed)"
  backupRemoved:
  RMDir /r "$HelperDir"
  Goto installDone
  installFail:
    ; Recoverable failure: before the swap only staging exists;
    ; after it, rename the new tree back to staging and the
    ; previous install back into place. Every rename is
    ; verified by its sentinel, and staging is dropped only
    ; after the previous install is verified back in place:
    ; the old unchecked renames plus unconditional staging
    ; deletion could turn one locked file into no app at all.
    DetailPrint "Installation failed; restoring the previous installation."
    FileOpen $R8 "$TEMP\lomatunes-installer-diag.log" a
    FileWrite $R8 "install-fail step=$FailStep text=$FailText instdir=$INSTDIR$\r$\n"
    FileClose $R8
    StrCmp $Swapped "1" rollbackSwap
      RMDir /r "$StagingDir"
      Goto rollbackRestoreState
    rollbackSwap:
      ClearErrors
      Rename "$INSTDIR" "$StagingDir"
      IfErrors rollbackPreserveBackup
      IfFileExists "$StagingDir\.lomatunes-new-install" 0 rollbackPreserveBackup
      IfFileExists "$INSTDIR\*.*" 0 rollbackRestoreBackup
        Goto rollbackPreserveBackup
      rollbackRestoreBackup:
      StrCmp $HadPreviousInstall "1" 0 rollbackNoBackup
        IfFileExists "$BackupDir\.lomatunes-backup" 0 rollbackPreserveBackup
        ClearErrors
        Rename "$BackupDir" "$INSTDIR"
        IfErrors rollbackPreserveBackup
        IfFileExists "$INSTDIR\.lomatunes-backup" 0 rollbackPreserveBackup
        Delete "$INSTDIR\.lomatunes-backup"
        RMDir /r "$StagingDir"
        Goto rollbackRestoreState
      rollbackNoBackup:
        RMDir /r "$StagingDir"
        Goto rollbackRestoreState
      rollbackPreserveBackup:
        ; A rename could not be verified: delete NEITHER tree.
        ; The previous install stays preserved in $BackupDir
        ; (sentinel-verified) for the next installer run or
        ; manual recovery, and the new tree stays in staging
        ; or $INSTDIR, instead of the rollback destroying the
        ; only copy it was meant to restore.
        DetailPrint "Rollback could not complete; previous installation preserved at $BackupDir"
    rollbackRestoreState:
      ; Hot update, registry, version marker and shortcuts go
      ; back exactly as snapshotted, for whichever of them
      ; this install had already touched.
      StrCmp $HotupdateAside "1" 0 rollbackHotupdateDone
        !insertmacro HotupdateRestoreDir current
        !insertmacro HotupdateRestoreDir previous
        !insertmacro HotupdateRestoreDir staging
        !insertmacro HotupdateRestoreDir trash
        IfFileExists "$LOCALAPPDATA\${DATADIRNAME}\hotupdate\state.json.lomatunes-rollback" 0 rollbackHotupdateDone
          Delete "$LOCALAPPDATA\${DATADIRNAME}\hotupdate\state.json"
          ClearErrors
          Rename "$LOCALAPPDATA\${DATADIRNAME}\hotupdate\state.json.lomatunes-rollback" "$LOCALAPPDATA\${DATADIRNAME}\hotupdate\state.json"
          IfErrors 0 rollbackHotupdateDone
            DetailPrint "Hot update state preserved at $LOCALAPPDATA\${DATADIRNAME}\hotupdate\state.json.lomatunes-rollback (could not be restored)"
      rollbackHotupdateDone:
      StrCmp $RegistryTouched "1" 0 rollbackRegistryDone
        StrCmp $OldRegExists "1" rollbackRegistryValues
          DeleteRegKey HKCU "${UNINSTKEY}"
          Goto rollbackRegistryDone
        rollbackRegistryValues:
          WriteRegStr HKCU "${UNINSTKEY}" "DisplayName" "$OldDisplayName"
          WriteRegStr HKCU "${UNINSTKEY}" "DisplayVersion" "$OldDisplayVersion"
          WriteRegStr HKCU "${UNINSTKEY}" "Publisher" "$OldPublisher"
          WriteRegStr HKCU "${UNINSTKEY}" "InstallLocation" "$OldInstallLocation"
          WriteRegStr HKCU "${UNINSTKEY}" "DisplayIcon" "$OldDisplayIcon"
          WriteRegStr HKCU "${UNINSTKEY}" "UninstallString" "$OldUninstallString"
          WriteRegStr HKCU "${UNINSTKEY}" "Installer Language" "$OldInstallerLanguage"
          WriteRegDWORD HKCU "${UNINSTKEY}" "NoModify" $OldNoModify
          WriteRegDWORD HKCU "${UNINSTKEY}" "NoRepair" $OldNoRepair
          WriteRegDWORD HKCU "${UNINSTKEY}" "EstimatedSize" $OldEstimatedSize
      rollbackRegistryDone:
      StrCmp $VersionMarkerTouched "1" 0 rollbackMarkerDone
        StrCmp $OldVersionMarkerExists "1" rollbackMarkerValue
          Delete "$LOCALAPPDATA\${DATADIRNAME}\installed-version.txt"
          Goto rollbackMarkerDone
        rollbackMarkerValue:
          CreateDirectory "$LOCALAPPDATA\${DATADIRNAME}"
          ClearErrors
          FileOpen $0 "$LOCALAPPDATA\${DATADIRNAME}\installed-version.txt" w
          IfErrors rollbackMarkerDone
          FileWrite $0 "$OldVersionMarker"
          FileClose $0
      rollbackMarkerDone:
      StrCmp $ShortcutsTouched "1" 0 rollbackShortcutsDone
        StrCmp $StartMenuShortcutExisted "1" 0 rollbackStartMenuDelete
          CreateDirectory "$SMPROGRAMS"
          CreateShortCut "$SMPROGRAMS\${PRODUCTNAME}.lnk" "$INSTDIR\${EXENAME}" "" "$INSTDIR\LomaTunes.ico"
          Goto rollbackDesktopShortcut
        rollbackStartMenuDelete:
          Delete "$SMPROGRAMS\${PRODUCTNAME}.lnk"
        rollbackDesktopShortcut:
        StrCmp $DesktopShortcutExisted "1" 0 rollbackDesktopDelete
          Call CreateDesktopShortcut
          Goto rollbackShortcutsDone
        rollbackDesktopDelete:
          Delete "$DESKTOP\${PRODUCTNAME}.lnk"
      rollbackShortcutsDone:
      ClearErrors
    rollbackDone:
    RMDir /r "$HelperDir"
    Abort "$FailText"
  installDone:
SectionEnd

Function un.onInit
  !insertmacro MUI_UNGETLANGUAGE
  Call un.CheckInstallDirSafe
  ${If} $R7 != 1
    Abort "$(uninstallFailed)"
  ${EndIf}
FunctionEnd

Section "Uninstall"
  ; Same fail-closed kill confirmation as the installer: only
  ; findstr exit 1 proves the app is gone.
  StrCpy $R3 0
  unKillLoop:
    nsExec::ExecToLog 'taskkill /IM "${EXENAME}" /F'
    Sleep 250
    nsExec::ExecToStack 'cmd /c tasklist /FI "IMAGENAME eq ${EXENAME}" /NH | findstr /I /C:"${EXENAME}"'
    Pop $R4
    Pop $R5
    StrCmp $R4 "1" unNotRunning
    IntOp $R3 $R3 + 1
    IntCmp $R3 20 unKillFailed unKillLoop unKillLoop
    unKillFailed:
      Abort "$(closeAppFailed)"
    unNotRunning:
  Call un.KillOrphanFFmpeg
  Delete "$SMPROGRAMS\${PRODUCTNAME}.lnk"
  Delete "$DESKTOP\${PRODUCTNAME}.lnk"
  ; Delete only the app's own files (distribution manifest +
  ; app-owned trees/bookkeeping), never the whole chosen
  ; folder recursively: files the user placed in the install
  ; folder stay. The helper is extracted to temp because the
  ; install folder is what is being cleaned.
  StrCpy $HelperDir ""
  System::Call 'kernel32::GetTempFileName(t "$TEMP", t "ltu", i 0, t .R6) i .R7'
  StrCmp $R7 "0" unHelperFailed
  Delete "$R6"
  StrCpy $HelperDir $R6
  ClearErrors
  SetOutPath "$HelperDir"
  File "distribution-files.ps1"
  IfErrors unHelperFailed
  nsExec::ExecToStack '"$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "$HelperDir\distribution-files.ps1" -Mode Uninstall -Root "$INSTDIR"'
  Pop $0
  Pop $2
  DetailPrint "$2"
  RMDir /r "$HelperDir"
  ${If} $0 != 0
    Abort "$(uninstallFailed)"
  ${EndIf}
  Goto unHelperOk
  unHelperFailed:
    Abort "$(uninstallFailed)"
  unHelperOk:
  ; The uninstaller itself, then the folder only if now empty
  ; (RMDir without /r refuses a folder holding user files).
  Delete "$INSTDIR\uninstall.exe"
  RMDir "$INSTDIR"
  IfFileExists "$INSTDIR\${EXENAME}" 0 +2
    Abort "$(uninstallFailed)"
  DeleteRegKey HKCU "${UNINSTKEY}"
  ; User data kept by default; ask only when interactive.
  ${IfNot} ${Silent}
    MessageBox MB_YESNO|MB_DEFBUTTON2 "$(removeUserData)" /SD IDNO IDNO keepData
    RMDir /r "$LOCALAPPDATA\${DATADIRNAME}"
    IfFileExists "$LOCALAPPDATA\${DATADIRNAME}\*.*" 0 +2
      Abort "$(uninstallFailed)"
    keepData:
  ${EndIf}
SectionEnd
