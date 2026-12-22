# A missing directory after uninstall is not evidence of a new installation.
!macro reserveFreshInstall
  Var /GLOBAL freshInstallDir
  ${if} $installMode == "CurrentUser"
  ${andIfNot} ${UAC_IsAdmin}
  ${andIfNot} ${isUpdated}
  ${andIf} $INSTDIR == "$LOCALAPPDATA\Programs\${APP_FILENAME}"
  ${andIf} $perUserInstallationFolder == ""
  ${andIf} $perMachineInstallationFolder == ""
    ReadRegStr $R0 HKCU "${UNINSTALL_REGISTRY_KEY}" UninstallString
    ReadRegStr $R1 HKLM "${UNINSTALL_REGISTRY_KEY}" UninstallString
    ${if} $R0 == ""
    ${andIf} $R1 == ""
      # CreateDirectoryW, unlike SetOutPath, rejects even an existing empty folder.
      System::Call 'kernel32::CreateDirectoryW(w "$INSTDIR", p 0)i.r0'
      ${if} $0 == 1
        StrCpy $freshInstallDir "$INSTDIR"
      ${endif}
    ${endif}
  ${endif}
!macroend

!macroundef decompress
!macro decompress
  StrCmp $freshInstallDir "" standardExtract
  StrCmp $freshInstallDir $INSTDIR 0 standardExtract
  StrCmp $OUTDIR $INSTDIR 0 standardExtract
  StrCmp $uninstallString "" 0 standardExtract

  # A same-volume rename keeps the source ACL. Create a sibling of the target
  # first, then stage it under NSIS's cleanup root, never the other way round.
  ${StdUtils.Rand} $R2
  StrCpy $R2 "$INSTDIR.tmp-$R2"
  System::Call 'kernel32::CreateDirectoryW(w R2, p 0)i.r0'
  StrCmp $0 1 0 standardExtract
  System::Call 'kernel32::MoveFileExW(w R2, w "$PLUGINSDIR\7z-out", i 0)i.r0'
  ${if} $0 != 1
    System::Call 'kernel32::RemoveDirectoryW(w R2)i.r0'
    ${if} $0 != 1
      System::Call 'kernel32::OutputDebugStringW(w "[Halo installer] Could not remove unused staging directory")'
    ${endif}
    Goto standardExtract
  ${endif}

  ClearErrors
  SetOutPath "$PLUGINSDIR\7z-out"
  IfErrors extractionFailed
  Nsis7z::Extract "$PLUGINSDIR\app-$packageArch.7z"
  IfErrors extractionFailed
  IfFileExists "$OUTDIR\${APP_EXECUTABLE_FILENAME}" 0 extractionFailed
  IfFileExists "$OUTDIR\resources\app.asar" 0 extractionFailed
  SetOutPath "$PLUGINSDIR"
  IfErrors extractionFailed

  # Never follow a replacement junction or overwrite a concurrent arrival.
  System::Call 'kernel32::GetFileAttributesW(w "$INSTDIR")i.r0'
  IntOp $0 $0 & 0x410 ; DIRECTORY | REPARSE_POINT
  StrCmp $0 16 0 extractionFailed
  System::Call 'kernel32::RemoveDirectoryW(w "$INSTDIR")i.r0'
  StrCmp $0 1 0 copyExtracted
  System::Call 'kernel32::MoveFileExW(w "$PLUGINSDIR\7z-out", w "$INSTDIR", i 0)i.r0'
  ${if} $0 == 1
    SetOutPath "$INSTDIR"
    IfErrors extractionFailed
    System::Call 'kernel32::OutputDebugStringW(w "[Halo installer] Fresh install: moved extracted directory")'
    Goto extractionComplete
  ${endif}
  System::Call 'kernel32::CreateDirectoryW(w "$INSTDIR", p 0)i.r0'
  StrCmp $0 1 0 extractionFailed

  copyExtracted:
    System::Call 'shlwapi::PathIsDirectoryEmptyW(w "$INSTDIR")i.r0'
    StrCmp $0 1 0 extractionFailed
    System::Call 'kernel32::OutputDebugStringW(w "[Halo installer] Directory move unavailable; copying extracted files")'
    ClearErrors
    SetOutPath "$INSTDIR"
    IfErrors extractionFailed
    # Resume electron-builder's existing copy/retry loop without extracting twice.
    StrCpy $R1 0
    Goto LoopExtract7za

  extractionFailed:
    System::Call 'kernel32::OutputDebugStringW(w "[Halo installer] Cannot safely install extracted files")'
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(decompressionFailed)" /SD IDOK
    SetErrorLevel 2
    Quit

  standardExtract:
    System::Call 'kernel32::OutputDebugStringW(w "[Halo installer] Standard extraction: not a fresh local install")'
    !insertmacro extractUsing7za "$PLUGINSDIR\app-$packageArch.7z"
  extractionComplete:
!macroend
