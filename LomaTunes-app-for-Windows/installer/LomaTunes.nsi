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
; Pinned FFmpeg version (installer/ffmpeg-payload.json); the
; workflow passes /DFFMPEG_VERSION from the pin so the two cannot
; drift, this default only covers manual makensis runs.
!ifndef FFMPEG_VERSION
  !define FFMPEG_VERSION "8.1"
!endif
!define PUBLISHER "ThisIsLoma"
!define UNINSTKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${PRODUCTNAME}"
!define ICONFILE "..\windows\LomaTunesWindows\LomaTunesWindows.ico"

; Compile-time payload verification: an installer must never be
; built from a distribution missing the FFmpeg payload (exe,
; license, notice, hash sidecar) or the lazily-imported Python
; modules -- at install time the previous installation's copies
; would mask the gap and the broken payload would only surface
; when a videoclip or audio decode was attempted.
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
    nsExec::ExecToStack '"$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "$$target = Join-Path $$env:LOMATUNES_INSTDIR $\'ffmpeg\ffmpeg.exe$\'; Get-Process ffmpeg -ErrorAction SilentlyContinue | Where-Object { $$_.Path -eq $$target } | Stop-Process -Force -ErrorAction SilentlyContinue; Start-Sleep -Milliseconds 250; if (Get-Process ffmpeg -ErrorAction SilentlyContinue | Where-Object { $$_.Path -eq $$target }) { exit 1 }"'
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
  nsExec::ExecToStack '"$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "$$dir = $$env:LOMATUNES_FFMPEG_VERIFY; $$sha = [Security.Cryptography.SHA256]::Create(); $$hash = ([BitConverter]::ToString($$sha.ComputeHash([IO.File]::ReadAllBytes((Join-Path $$dir $\'ffmpeg.exe$\'))))).Replace($\'-$\', $\'$\').ToLowerInvariant(); $$recorded = (Get-Content -LiteralPath (Join-Path $$dir $\'ffmpeg.exe.sha256$\') -Raw).Trim().ToLowerInvariant(); if ($$hash -ne $$recorded) { exit 1 }; $$version = & (Join-Path $$dir $\'ffmpeg.exe$\') -version 2>&1 | Out-String; if (-not $$version.Contains($\'ffmpeg version ${FFMPEG_VERSION}$\')) { exit 1 }; if ($$version -match $\'--enable-gpl|--enable-nonfree$\') { exit 1 }; $$notice = Get-Content -LiteralPath (Join-Path $$dir $\'FFMPEG-NOTICE.txt$\') -Raw; if (-not $$notice.Contains($\'FFmpeg ${FFMPEG_VERSION}$\') -or -not $$notice.Contains($\'LomaAudioEngine$\')) { exit 1 }; $$license = Get-Content -LiteralPath (Join-Path $$dir $\'LICENSE.txt$\') -Raw; if ($$license -notmatch $\'GNU LESSER GENERAL PUBLIC LICENSE$\') { exit 1 }"'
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

Section "Install"
  Call VerifyFFmpegPayload
  ; Kill any running copy and CONFIRM it is gone before
  ; overwriting: an ignored taskkill left a partial overwrite
  ; (new bundle, old exe/fingerprint) and the old JS kept
  ; running over the new install (Davi 2026-12-26). The check
  ; fails CLOSED: findstr exit 1 (no match) is the only proof
  ; the process is gone; exit 0 means still running, and any
  ; other result (tasklist/findstr/cmd failure) is unknown --
  ; retry, then abort, never treat unknown as gone.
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
      Abort "$(closeAppFailed)"
    notRunning:
  Call KillOrphanFFmpeg
  ; Testing hot update: an installer is authoritative. Drop any
  ; applied hot bundle BEFORE overwriting, so no abort later in
  ; the install can leave it shadowing a partial overwrite;
  ; re-pulling from GitHub is cheap and the version counts up
  ; again from this base. Main has no hotupdate folder. Every
  ; removal is verified: a hot bundle that could not be
  ; deleted aborts the install before anything is overwritten.
  ClearErrors
  RMDir /r "$LOCALAPPDATA\${DATADIRNAME}\hotupdate\current"
  IfFileExists "$LOCALAPPDATA\${DATADIRNAME}\hotupdate\current\*.*" 0 +2
    Abort "$(installFailed)"
  RMDir /r "$LOCALAPPDATA\${DATADIRNAME}\hotupdate\previous"
  IfFileExists "$LOCALAPPDATA\${DATADIRNAME}\hotupdate\previous\*.*" 0 +2
    Abort "$(installFailed)"
  RMDir /r "$LOCALAPPDATA\${DATADIRNAME}\hotupdate\staging"
  IfFileExists "$LOCALAPPDATA\${DATADIRNAME}\hotupdate\staging\*.*" 0 +2
    Abort "$(installFailed)"
  RMDir /r "$LOCALAPPDATA\${DATADIRNAME}\hotupdate\trash"
  IfFileExists "$LOCALAPPDATA\${DATADIRNAME}\hotupdate\trash\*.*" 0 +2
    Abort "$(installFailed)"
  Delete "$LOCALAPPDATA\${DATADIRNAME}\hotupdate\state.json"
  IfFileExists "$LOCALAPPDATA\${DATADIRNAME}\hotupdate\state.json" 0 +2
    Abort "$(installFailed)"
  ClearErrors
  SetOutPath "$INSTDIR"
  File /r "${DISTDIR}\*.*"
  IfErrors fileFailed fileOk
  fileFailed:
    Abort "$(installFailed)"
  fileOk:
  ; Post-overwrite verification: the exe and bundle that just
  ; landed are this installer's, and (Testing) the installed
  ; identity file carries exactly this version and its base
  ; commit. A locked/partial overwrite that File somehow did
  ; not flag must not be registered as a successful install.
  IfFileExists "$INSTDIR\${EXENAME}" +2
    Abort "$(installFailed)"
  IfFileExists "$INSTDIR\Bundle\index.windows.bundle" +2
    Abort "$(installFailed)"
!ifdef TESTING
  IfFileExists "$INSTDIR\native-fingerprint.json" +2
    Abort "$(installFailed)"
  nsExec::ExecToStack 'cmd /c findstr /C:"versionDisplay" "$INSTDIR\native-fingerprint.json" | findstr /C:"${VERSIONDISPLAY}"'
  Pop $R4
  Pop $R5
  StrCmp $R4 "0" versionOk
    Abort "$(installFailed)"
  versionOk:
  nsExec::ExecToStack 'cmd /c findstr /C:"baseVersionDisplay" "$INSTDIR\native-fingerprint.json" | findstr /C:"${VERSIONDISPLAY}"'
  Pop $R4
  Pop $R5
  StrCmp $R4 "0" baseVersionOk
    Abort "$(installFailed)"
  baseVersionOk:
  nsExec::ExecToStack 'cmd /c findstr /C:"baseCommit" "$INSTDIR\native-fingerprint.json"'
  Pop $R4
  Pop $R5
  StrCmp $R4 "0" baseCommitOk
    Abort "$(installFailed)"
  baseCommitOk:
!endif

  ; Prerequisites + Python payload (online download or offline).
  ClearErrors
  SetOutPath "$TEMP"
  File "install-prerequisites.ps1"
!ifdef ONLINE
  IfErrors prereqFileFailed prereqFileOk
  prereqFileFailed:
    Abort "$(installFailed)"
  prereqFileOk:
  nsExec::ExecToStack '"$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$TEMP\install-prerequisites.ps1" -Mode online -Destination "$INSTDIR" -PythonUrl "${PYTHON_URL}" -PythonSha256 "${PYTHON_SHA256}"'
!else
  File /oname=windowsappruntimeinstall-x64.exe "prereqs\windowsappruntimeinstall-x64.exe"
  File /oname=MicrosoftEdgeWebview2Setup.exe "prereqs\MicrosoftEdgeWebview2Setup.exe"
  IfErrors prereqFileFailed prereqFileOk
  prereqFileFailed:
    Abort "$(installFailed)"
  prereqFileOk:
  nsExec::ExecToStack '"$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$TEMP\install-prerequisites.ps1" -Mode offline -Destination "$INSTDIR" -OfflineRuntimeInstaller "$TEMP\windowsappruntimeinstall-x64.exe" -OfflineWebView2Installer "$TEMP\MicrosoftEdgeWebview2Setup.exe"'
!endif
  Pop $0
  Pop $2
  DetailPrint "$2"
  ${If} $0 != 0
    Abort "$(componentsFailed)"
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
  IfFileExists "$INSTDIR\ffmpeg\FFMPEG-NOTICE.txt" +2
    Abort "$(ffmpegIncomplete)"
  IfFileExists "$INSTDIR\ffmpeg\ffmpeg.exe.sha256" +2
    Abort "$(ffmpegIncomplete)"
  ; The lazily-imported videoclip module must have landed too; a
  ; partial overwrite that kept an older python-app would only
  ; fail when a clip was opened.
  IfFileExists "$INSTDIR\python-app\ytdlp\windows_video.py" +2
    Abort "$(pythonIncomplete)"

  CreateDirectory "$SMPROGRAMS"
  ClearErrors
  CreateShortCut "$SMPROGRAMS\${PRODUCTNAME}.lnk" "$INSTDIR\${EXENAME}" "" "$INSTDIR\LomaTunes.ico"
  IfErrors shortcutFailed shortcutOk
  shortcutFailed:
    Abort "$(installFailed)"
  shortcutOk:
  ${If} $DesktopIcon == "1"
    ClearErrors
    Call CreateDesktopShortcut
    IfErrors desktopShortcutFailed desktopShortcutOk
    desktopShortcutFailed:
      Abort "$(installFailed)"
    desktopShortcutOk:
  ${Else}
    ; Deleting an absent shortcut sets the error flag; that
    ; is the desired end state, not a failure.
    Delete "$DESKTOP\${PRODUCTNAME}.lnk"
    ClearErrors
  ${EndIf}

  ClearErrors
  WriteUninstaller "$INSTDIR\uninstall.exe"
  IfErrors uninstallerFailed uninstallerOk
  uninstallerFailed:
    Abort "$(installFailed)"
  uninstallerOk:
  ClearErrors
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
  IfErrors registryFailed registryOk
  registryFailed:
    Abort "$(installFailed)"
  registryOk:
  ; The registered version must read back as this installer's.
  ReadRegStr $R6 HKCU "${UNINSTKEY}" "DisplayVersion"
  StrCmp $R6 "${VERSIONDISPLAY}" registryVersionOk
    Abort "$(installFailed)"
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
  CreateDirectory "$LOCALAPPDATA\${DATADIRNAME}"
  ClearErrors
  FileOpen $0 "$LOCALAPPDATA\${DATADIRNAME}\installed-version.txt" w
  IfErrors versionMarkerFailed versionMarkerOk
  versionMarkerFailed:
    Abort "$(installFailed)"
  versionMarkerOk:
  FileWrite $0 "${VERSIONDISPLAY}"
  FileClose $0
  ; The version marker must read back as this installer's.
  ClearErrors
  FileOpen $0 "$LOCALAPPDATA\${DATADIRNAME}\installed-version.txt" r
  IfErrors versionReadFailed versionReadOk
  versionReadFailed:
    Abort "$(installFailed)"
  versionReadOk:
  FileRead $0 $R6
  FileClose $0
  StrCmp $R6 "${VERSIONDISPLAY}" versionMarkerReadOk
    Abort "$(installFailed)"
  versionMarkerReadOk:
SectionEnd

Function un.onInit
  !insertmacro MUI_UNGETLANGUAGE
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
  RMDir /r "$INSTDIR"
  ; Verify before unregistering: a partial uninstall must not
  ; be reported as success with files left behind.
  IfFileExists "$INSTDIR\*.*" 0 +2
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
