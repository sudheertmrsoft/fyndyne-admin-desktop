; Custom installer flow for FYNDYNE Admin (electron-builder NSIS hooks):
; welcome page listing what gets installed (new install vs update), terms with
; an accept checkbox, a progress page that shows each step as it runs, and a
; finish page with next steps. electron-builder also compiles this file into
; the uninstaller, so everything is installer-only.
!ifndef BUILD_UNINSTALLER

Var existingVersion
Var installSummary
Var finishSummary

!macro customHeader
  ; common.nsh hides the details list; show it so every step is visible.
  ShowInstDetails show
!macroend

!macro customInit
  ReadRegStr $existingVersion HKCU "${UNINSTALL_REGISTRY_KEY}" "DisplayVersion"
  ${if} $existingVersion == ""
    ReadRegStr $existingVersion HKLM "${UNINSTALL_REGISTRY_KEY}" "DisplayVersion"
  ${endif}
  ${if} $existingVersion == ""
    StrCpy $installSummary "This will install ${PRODUCT_NAME} ${VERSION} on this computer."
    StrCpy $finishSummary "${PRODUCT_NAME} ${VERSION} is installed."
  ${else}
    StrCpy $installSummary "${PRODUCT_NAME} $existingVersion is installed. This will update it to version ${VERSION}. Offline orders, saved menu and settings are kept."
    StrCpy $finishSummary "${PRODUCT_NAME} was updated from $existingVersion to ${VERSION}."
  ${endif}
!macroend

!macro customWelcomePage
  !define MUI_WELCOMEPAGE_TITLE "Welcome to ${PRODUCT_NAME} Setup"
  !define MUI_WELCOMEPAGE_TEXT "$installSummary$\r$\n$\r$\nWhat will be installed:$\r$\n  - ${PRODUCT_NAME} desktop app (POS, kitchen, orders, reports)$\r$\n  - Offline takeaway support$\r$\n  - Desktop and Start menu shortcuts$\r$\n  - Uninstall entry in Windows Installed apps$\r$\n$\r$\nClose ${PRODUCT_NAME} if it is open, then click Next."
  !insertmacro MUI_PAGE_WELCOME

  ; Consumed by the license (terms) page that follows.
  !define MUI_PAGE_HEADER_TEXT "Installation terms"
  !define MUI_PAGE_HEADER_SUBTEXT "Please read the terms before installing ${PRODUCT_NAME}."
  !define MUI_LICENSEPAGE_CHECKBOX
  !define MUI_LICENSEPAGE_CHECKBOX_TEXT "I accept the installation terms and authorize these changes."
!macroend

!macro customPageAfterChangeDir
  ; Consumed by the progress (instfiles) page and the finish page.
  !define MUI_PAGE_HEADER_TEXT "Installing ${PRODUCT_NAME}"
  !define MUI_PAGE_HEADER_SUBTEXT "Please keep this window open. Each step is listed below as it happens."
  !define MUI_INSTFILESPAGE_FINISHHEADER_TEXT "Installation complete"
  !define MUI_INSTFILESPAGE_FINISHHEADER_SUBTEXT "${PRODUCT_NAME} ${VERSION} is ready. Click Next."
  !define MUI_INSTFILESPAGE_ABORTHEADER_TEXT "Installation could not complete"
  !define MUI_INSTFILESPAGE_ABORTHEADER_SUBTEXT "Please contact the Fyndyne support team with the details shown below."
  !define MUI_FINISHPAGE_TITLE "${PRODUCT_NAME} is ready"
  ; Without this the "Run" checkbox cuts off the next steps.
  !define MUI_FINISHPAGE_TEXT_LARGE
  !define MUI_FINISHPAGE_TEXT "$finishSummary$\r$\n$\r$\nNext steps:$\r$\n1. Open ${PRODUCT_NAME} from the desktop or Start menu.$\r$\n2. Sign in with your restaurant staff account.$\r$\n3. Open the POS once while online so the menu is saved for offline takeaway.$\r$\n4. Select your receipt printer (it must already work in Windows).$\r$\n$\r$\nNeed help? Contact the Fyndyne support team."
!macroend

; --- Step messages on the progress page (installSection.nsh turns details off; turn them back on) ---

; Defining customCheckAppRunning makes allowOnlyOneInstallerInstance.nsh skip
; what its default check (_CHECK_APP_RUNNING, reused below) needs.
!include "getProcessInfo.nsh"
Var pid

!macro customCheckAppRunning
  SetDetailsPrint both
  DetailPrint "Checking that ${PRODUCT_NAME} is not running..."
  !insertmacro _CHECK_APP_RUNNING
  DetailPrint "OK - ${PRODUCT_NAME} is closed."
  ${if} $existingVersion != ""
    DetailPrint "Removing version $existingVersion (offline orders and settings are kept)..."
  ${endif}
!macroend

; Same result handling as electron-builder's default, plus progress messages.
!macro customUnInstallCheck
  SetDetailsPrint both
  ${if} ${Errors}
    DetailPrint "Could not start the uninstaller of the previous version."
  ${elseif} $R0 != 0
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(uninstallFailed): $R0"
    DetailPrint "Removing the previous version failed (error code $R0). Please contact the Fyndyne support team."
    SetErrorLevel 2
    Quit
  ${elseif} $existingVersion != ""
    DetailPrint "OK - previous version removed."
  ${endif}
  DetailPrint "Copying application files to $INSTDIR (this can take a minute)..."
!macroend

!macro customFiles_x64
  DetailPrint "OK - application files copied."
  DetailPrint "Registering in Windows Installed apps and creating shortcuts..."
!macroend

!macro customInstall
  DetailPrint "OK - registered in Windows Installed apps."
  DetailPrint "OK - desktop and Start menu shortcuts created."
  DetailPrint "Installation complete. Click Next to finish."
!macroend

!endif
