Unicode True
!include "MUI2.nsh"
!include "x64.nsh"
!include "FileFunc.nsh"
!define NH_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\NovelHarness"
Name "NovelHarness"
OutFile "NovelHarness-Setup-x64.exe"
RequestExecutionLevel user
InstallDir "$LOCALAPPDATA\NovelHarness"
InstallDirRegKey HKCU "${NH_KEY}" "InstallLocation"
SetCompressor zlib
!define MUI_ICON "bin\NovelHarness.ico"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN "$INSTDIR\bin\NovelHarness.exe"
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"
!macro check
 System::Call 'kernel32::OpenMutexW(i 0x100000,i 0,w "Local\NovelHarness.Workbench")p.r1'
 StrCmp $1 0 +3
 MessageBox MB_OK "请退出正在运行的 NovelHarness 后重试。" /SD IDOK
 Abort
!macroend
Function .onInit
 ${IfNot} ${RunningX64}
 Abort
 ${EndIf}
 !insertmacro check
FunctionEnd
Function un.onInit
 !insertmacro check
FunctionEnd
Section
 SetOutPath "$INSTDIR"
 InitPluginsDir
 File /oname=$PLUGINSDIR\bootstrap.exe "sdk\MicrosoftEdgeWebview2Setup.exe"
 SetCompress off
 File /oname=$PLUGINSDIR\runtime.tar.gz "runtime.tar.gz"
 SetCompress auto
 IfFileExists "$PROGRAMFILES32\Microsoft\EdgeWebView\Application\*.*" ready 0
 IfFileExists "$LOCALAPPDATA\Microsoft\EdgeWebView\Application\*.*" ready 0
 ExecWait '"$PLUGINSDIR\bootstrap.exe" /silent /install' $0
 StrCmp $0 0 ready
 MessageBox MB_OK "请先安装 Microsoft Edge WebView2 运行时。" /SD IDOK
 Abort
 ready:
 IfFileExists "$INSTDIR\previous\*.*" failed 0
 IfFileExists "$INSTDIR\candidate\*.*" failed 0
 CreateDirectory "$INSTDIR\candidate"
 SetOutPath "$INSTDIR\candidate"
 File /r "bin\*.*"
 nsExec::ExecToLog '"$SYSDIR\tar.exe" -xf "$PLUGINSDIR\runtime.tar.gz" -C "$INSTDIR\candidate"'
 Pop $0
 SetOutPath "$INSTDIR"
 StrCmp $0 0 activate 0
 RMDir /r "$INSTDIR\candidate"
 Goto failed
 activate:
 IfFileExists "$INSTDIR\bin\*.*" 0 move
 IfFileExists "$INSTDIR\bin\NovelHarness.exe" 0 failed
 ClearErrors
 Rename "$INSTDIR\bin" "$INSTDIR\previous"
 IfErrors failed
 move:
 ClearErrors
 Rename "$INSTDIR\candidate" "$INSTDIR\bin"
 IfErrors 0 installed
 Rename "$INSTDIR\previous" "$INSTDIR\bin"
 failed:
 MessageBox MB_OK "安装未完成。请检查磁盘空间、系统 tar.exe 和工作台运行状态。书库未更改。" /SD IDOK
 Abort
 installed:
 WriteUninstaller "$INSTDIR\Uninstall.exe"
 ReadRegStr $3 HKCU "${NH_KEY}" "InstallLocation"
 StrCmp $3 $INSTDIR register
 StrCmp $INSTDIR "$LOCALAPPDATA\NovelHarness" register
 ${GetParameters} $0
 ClearErrors
 ${GetOptions} $0 "/REGISTER" $1
 IfErrors skip
 register:
 WriteRegStr HKCU "${NH_KEY}" "InstallLocation" "$INSTDIR"
 CreateShortcut "$SMPROGRAMS\NovelHarness.lnk" "$INSTDIR\bin\NovelHarness.exe"
 WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\NovelHarness" "DisplayName" "NovelHarness"
 WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\NovelHarness" "UninstallString" '"$INSTDIR\Uninstall.exe"'
 WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\NovelHarness" "DisplayIcon" "$INSTDIR\bin\NovelHarness.exe"
 skip:
 IfFileExists "$INSTDIR\previous\NovelHarness.exe" 0 done
 RMDir /r "$INSTDIR\previous"
 done:
SectionEnd
Section "Uninstall"
 IfFileExists "$INSTDIR\bin\NovelHarness.exe" 0 +2
 RMDir /r "$INSTDIR\bin"
 ReadRegStr $3 HKCU "${NH_KEY}" "InstallLocation"
 StrCmp $3 $INSTDIR 0 +3
 Delete "$SMPROGRAMS\NovelHarness.lnk"
 DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\NovelHarness"
 Delete "$INSTDIR\Uninstall.exe"
 RMDir "$INSTDIR"
SectionEnd
