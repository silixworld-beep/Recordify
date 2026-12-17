@echo off
setlocal EnableExtensions EnableDelayedExpansion

:: ============================================================================
:: Hindi Call Summarizer - 1-Click Windows Excel Add-in Installer
:: Installs manifest.xml into %LOCALAPPDATA%\HindiCallSummarizer and registers
:: it with Microsoft Excel (Developer Add-ins + Shared Folder when elevated).
:: ============================================================================

set "ADDIN_ID=8d7a9c4e-2b61-4f3d-9a18-6c5e1b0f4a22"
set "CATALOG_GUID={8d7a9c4e-2b61-4f3d-9a18-6c5e1b0f4a22}"
set "ADDIN_DIR=%LOCALAPPDATA%\HindiCallSummarizer"
set "MANIFEST_DEST=%ADDIN_DIR%\manifest.xml"
set "SHARE_NAME=ExcelCallAddin"
set "SHARE_DIR=%PUBLIC%\ExcelCallAddin"
set "DEFAULT_SERVER_URL=__DEFAULT_SERVER_URL__"

if /i "%~1"=="--uninstall" goto :uninstall

echo.
echo ========================================================
echo   Hindi Call Summarizer - Excel Add-in Setup
echo ========================================================
echo.

if not exist "%ADDIN_DIR%" (
  mkdir "%ADDIN_DIR%" || (
    echo [ERROR] Could not create folder: %ADDIN_DIR%
    pause
    exit /b 1
  )
)

set "MANIFEST_SOURCE="
if exist "%~dp0manifest.xml" (
  set "MANIFEST_SOURCE=%~dp0manifest.xml"
) else if exist "%~dp0..\manifest.xml" (
  set "MANIFEST_SOURCE=%~dp0..\manifest.xml"
)

set "SERVER_URL=%~1"
if "%SERVER_URL%"=="" (
  if not "%DEFAULT_SERVER_URL%"=="__DEFAULT_SERVER_URL__" (
    set "SERVER_URL=%DEFAULT_SERVER_URL%"
  )
)

if not "%SERVER_URL%"=="" (
  goto :download_manifest
)

if defined MANIFEST_SOURCE (
  echo [1/3] Using local manifest: "%MANIFEST_SOURCE%"
  copy /y "%MANIFEST_SOURCE%" "%MANIFEST_DEST%" >nul
  goto :validate_manifest
)

set /p "SERVER_URL=Enter your Render app URL (e.g. https://your-app.onrender.com): "
if "%SERVER_URL%"=="" (
  echo [ERROR] No URL or manifest.xml provided.
  pause
  exit /b 1
)

:download_manifest
if "%SERVER_URL:~-1%"=="/" set "SERVER_URL=%SERVER_URL:~0,-1%"
set "MANIFEST_URL=%SERVER_URL%/manifest.xml"
echo [1/3] Downloading manifest from %MANIFEST_URL% ...
echo       (If your free Render server was asleep, this can take up to 50s...)

powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12; Invoke-WebRequest -UseBasicParsing -Uri '%MANIFEST_URL%' -OutFile '%MANIFEST_DEST%' -TimeoutSec 90 } catch { Write-Host $_.Exception.Message; exit 1 }"

if errorlevel 1 (
  echo [ERROR] Failed to download manifest.xml from %MANIFEST_URL%.
  echo         Check your internet connection and verify the Render app URL.
  pause
  exit /b 1
)

:validate_manifest
findstr /i "<OfficeApp" "%MANIFEST_DEST%" >nul 2>&1
if errorlevel 1 (
  echo [ERROR] Downloaded manifest.xml does not look like a valid Office Add-in manifest.
  del /f /q "%MANIFEST_DEST%" >nul 2>&1
  pause
  exit /b 1
)
echo       Saved manifest to "%MANIFEST_DEST%".

echo [2/3] Registering add-in for Microsoft Excel (current user)...
reg add "HKCU\SOFTWARE\Microsoft\Office\16.0\Wef\Developer" /v "%ADDIN_ID%" /t REG_SZ /d "%MANIFEST_DEST%" /f >nul
if errorlevel 1 (
  echo [ERROR] Could not write Office developer registry entry.
  pause
  exit /b 1
)

echo [3/3] Setting up Trusted Shared Folder catalog (optional)...
set "SHARED_OK=0"
if not exist "%SHARE_DIR%" mkdir "%SHARE_DIR%" >nul 2>&1
copy /y "%MANIFEST_DEST%" "%SHARE_DIR%\manifest.xml" >nul 2>&1

net share "%SHARE_NAME%" >nul 2>&1
if not errorlevel 1 set "SHARED_OK=1"
if "%SHARED_OK%"=="0" (
  powershell -NoProfile -ExecutionPolicy Bypass -Command "try { New-SmbShare -Name '%SHARE_NAME%' -Path '%SHARE_DIR%' -ReadAccess $env:USERNAME -ErrorAction Stop | Out-Null; exit 0 } catch { exit 1 }" >nul 2>&1
  if not errorlevel 1 set "SHARED_OK=1"
)

if "%SHARED_OK%"=="1" (
  reg add "HKCU\Software\Microsoft\Office\16.0\WEF\TrustedCatalogs\%CATALOG_GUID%" /v "Id" /t REG_SZ /d "%CATALOG_GUID%" /f >nul
  reg add "HKCU\Software\Microsoft\Office\16.0\WEF\TrustedCatalogs\%CATALOG_GUID%" /v "Url" /t REG_SZ /d "\\%COMPUTERNAME%\%SHARE_NAME%" /f >nul
  reg add "HKCU\Software\Microsoft\Office\16.0\WEF\TrustedCatalogs\%CATALOG_GUID%" /v "Flags" /t REG_DWORD /d 1 /f >nul
  echo       Shared Folder catalog registered: \\%COMPUTERNAME%\%SHARE_NAME%
) else (
  echo       Skipped SMB Shared Folder ^(requires Administrator rights^).
  echo       Developer Add-ins registration succeeded without Administrator rights!
)

echo.
echo ========================================================
echo   Setup Complete! Next Steps in Microsoft Excel:
echo ========================================================
echo   1. Close Excel completely if it is open, then reopen Excel.
echo   2. Open any workbook and click:
echo      Home -^> Add-ins -^> More Add-ins
if "%SHARED_OK%"=="1" (
  echo   3. Open "Shared Folder" ^(or "Developer Add-ins"^) and select:
) else (
  echo   3. Open "Developer Add-ins" and select:
)
echo      "Hindi Call Summarizer"
echo.
echo   Tip: To uninstall later, run: "%~nx0" --uninstall
echo ========================================================
echo.
pause
exit /b 0

:uninstall
echo.
echo Removing Hindi Call Summarizer add-in registration...
reg delete "HKCU\SOFTWARE\Microsoft\Office\16.0\Wef\Developer" /v "%ADDIN_ID%" /f >nul 2>&1
reg delete "HKCU\Software\Microsoft\Office\16.0\WEF\TrustedCatalogs\%CATALOG_GUID%" /f >nul 2>&1
net share "%SHARE_NAME%" /delete >nul 2>&1
if exist "%ADDIN_DIR%" rmdir /s /q "%ADDIN_DIR%" >nul 2>&1
if exist "%SHARE_DIR%" rmdir /s /q "%SHARE_DIR%" >nul 2>&1
echo Uninstall complete. Restart Excel for changes to take effect.
echo.
pause
exit /b 0
