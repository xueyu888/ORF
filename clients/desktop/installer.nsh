!ifndef BUILD_UNINSTALLER
  Var /GLOBAL orfCreateDesktopShortcut
  Var /GLOBAL orfHadDesktopShortcutBeforeInstall
  Var /GLOBAL orfDesktopShortcutDialog
  Var /GLOBAL orfDesktopShortcutCheckbox

  ; Override electron-builder's CLI-only desktop shortcut gate so manual
  ; installs only create a desktop shortcut when explicitly opted in, while
  ; in-app updates preserve the pre-update desktop shortcut state across both
  ; keepShortcuts=true (native preserve/rename) and keepShortcuts=false
  ; (restore only if an icon existed before uninstallOldVersion ran).
  !undef isNoDesktopShortcut
  !macro _orfShouldSkipDesktopShortcut _a _b _t _f
    !define _orfSkipLabel _orfDesktopShortcutSkip_${__LINE__}
    !define _orfAllowLabel _orfDesktopShortcutAllow_${__LINE__}
    !define _orfManualLabel _orfDesktopShortcutManual_${__LINE__}
    !define _orfDoneLabel _orfDesktopShortcutDone_${__LINE__}
    ${StdUtils.TestParameter} $R9 "no-desktop-shortcut"
    StrCmp "$R9" "true" ${_orfSkipLabel} 0
    ${StdUtils.TestParameter} $R9 "updated"
    StrCmp "$R9" "true" 0 ${_orfManualLabel}
    StrCmp "$keepShortcuts" "true" ${_orfAllowLabel} 0
    StrCmp "$orfHadDesktopShortcutBeforeInstall" "1" ${_orfAllowLabel} ${_orfSkipLabel}
    ${_orfManualLabel}:
    StrCmp "$orfCreateDesktopShortcut" "1" ${_orfAllowLabel} ${_orfSkipLabel}
    ${_orfAllowLabel}:
    !if "${_f}" != ""
      Goto ${_f}
    !else
      Goto ${_orfDoneLabel}
    !endif
    ${_orfSkipLabel}:
    !if "${_t}" != ""
      Goto ${_t}
    !endif
    !if "${_f}" == ""
      ${_orfDoneLabel}:
    !endif
    !undef _orfSkipLabel
    !undef _orfAllowLabel
    !undef _orfManualLabel
    !undef _orfDoneLabel
  !macroend
  !define isNoDesktopShortcut `"" orfShouldSkipDesktopShortcut ""`
!endif

!macro customInit
  ; 0.0.92 and older clients pass /S before handing off an in-app update.
  ; Keep the emergency upgrade visible so NSIS owns truthful install progress
  ; and can surface any failure instead of leaving ORF closed without feedback.
  SetSilent normal
  StrCpy $orfCreateDesktopShortcut "0"
  StrCpy $orfHadDesktopShortcutBeforeInstall "0"
!macroend

!ifndef BUILD_UNINSTALLER
  !macro customPageAfterChangeDir
    !include nsDialogs.nsh

    Page custom orfDesktopShortcutPageCreate orfDesktopShortcutPageLeave

    Function orfDesktopShortcutPageCreate
      ${If} ${isUpdated}
        ; Capture whether this install scope already has a desktop shortcut
        ; after install-mode selection/elevation and before uninstallOldVersion
        ; runs, so in-app updates still preserve an existing icon even when
        ; $keepShortcuts falls back to "false".
        !insertmacro setLinkVars
        ${If} ${FileExists} "$oldDesktopLink"
        ${OrIf} ${FileExists} "$newDesktopLink"
          StrCpy $orfHadDesktopShortcutBeforeInstall "1"
        ${Else}
          StrCpy $orfHadDesktopShortcutBeforeInstall "0"
        ${EndIf}
        Abort
      ${EndIf}

      ${If} ${Silent}
        Abort
      ${EndIf}

      ${StdUtils.TestParameter} $R9 "no-desktop-shortcut"
      ${If} $R9 == "true"
        StrCpy $orfCreateDesktopShortcut "0"
        Abort
      ${EndIf}

      !insertmacro MUI_HEADER_TEXT "快捷方式选项" "选择安装 ${PRODUCT_NAME} 时是否创建桌面快捷方式。"

      nsDialogs::Create 1018
      Pop $orfDesktopShortcutDialog
      ${If} $orfDesktopShortcutDialog == error
        Abort
      ${EndIf}

      ${NSD_CreateLabel} 0u 0u 100% 30u "开始菜单快捷方式会自动创建。应用内更新会自动保留你当前的桌面快捷方式状态，不会重复创建。"
      Pop $0

      ${NSD_CreateCheckbox} 0u 36u 100% 16u "在桌面创建 ${SHORTCUT_NAME} 快捷方式"
      Pop $orfDesktopShortcutCheckbox
      ${If} $orfCreateDesktopShortcut == "1"
        ${NSD_Check} $orfDesktopShortcutCheckbox
      ${Else}
        ${NSD_Uncheck} $orfDesktopShortcutCheckbox
      ${EndIf}
      ${NSD_OnClick} $orfDesktopShortcutCheckbox orfDesktopShortcutChanged

      nsDialogs::Show
    FunctionEnd

    Function orfDesktopShortcutChanged
      Pop $0
      Call orfDesktopShortcutPageLeave
    FunctionEnd

    Function orfDesktopShortcutPageLeave
      ${NSD_GetState} $orfDesktopShortcutCheckbox $0
      ${If} $0 == ${BST_CHECKED}
        StrCpy $orfCreateDesktopShortcut "1"
      ${Else}
        StrCpy $orfCreateDesktopShortcut "0"
      ${EndIf}
    FunctionEnd
  !macroend
!endif

!macro customInstallMode
  ; An in-app update must preserve the one existing installation scope instead
  ; of stopping at the assisted install-mode page. If both scopes exist, keep
  ; the page visible because choosing which installation to update is ambiguous.
  ${If} ${isUpdated}
    ${If} $hasPerUserInstallation == "1"
    ${AndIf} $hasPerMachineInstallation == "0"
      StrCpy $isForceCurrentInstall "1"
    ${ElseIf} $hasPerMachineInstallation == "1"
    ${AndIf} $hasPerUserInstallation == "0"
      StrCpy $isForceMachineInstall "1"
    ${EndIf}
  ${EndIf}
!macroend

!macro customCheckAppRunning
  ; Avoid electron-builder's PowerShell process probe. On affected Windows
  ; machines that probe can remain alive forever and block the installer.
  ${nsProcess::FindProcess} "${APP_EXECUTABLE_FILENAME}" $R0
  ${If} $R0 == 0
    DetailPrint "$(appClosing)"
    ${nsProcess::CloseProcess} "${APP_EXECUTABLE_FILENAME}" $R0
    Sleep 1200
    ${nsProcess::FindProcess} "${APP_EXECUTABLE_FILENAME}" $R0
    ${If} $R0 == 0
      ${nsProcess::KillProcess} "${APP_EXECUTABLE_FILENAME}" $R0
      Sleep 500
      ${nsProcess::FindProcess} "${APP_EXECUTABLE_FILENAME}" $R0
      ${If} $R0 == 0
        MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDCANCEL IDRETRY customCheckAppRunningRetry
        Quit
        customCheckAppRunningRetry:
        ${nsProcess::KillProcess} "${APP_EXECUTABLE_FILENAME}" $R0
        Sleep 500
      ${EndIf}
    ${EndIf}
  ${EndIf}
!macroend

!macro customInstall
  ; In-app update mode is the source of truth for restart behavior. The updater
  ; is intentionally visible, so restart only after files, shortcuts and
  ; uninstall metadata are committed by the install section.
  ${If} ${isUpdated}
  ${AndIfNot} ${Silent}
    HideWindow
    ; StartApp cannot be expanded here because electron-builder also expands
    ; it for the assisted installer's finish page and its global variable is
    ; only legal once. Use the same launch contract directly for this early,
    ; completed-update exit path.
    ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "--updated"
    !insertmacro quitSuccess
  ${EndIf}
!macroend
