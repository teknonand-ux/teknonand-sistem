@echo off
REM Teknonand Cihaz Analiz programini baslatir
cd /d "%~dp0"
REM Servis programi kuruluysa onun Electron kopyasini kullan (ayri indirme gerekmez)
if exist "..\masaustu\node_modules\electron\dist\electron.exe" (
  start "" "..\masaustu\node_modules\electron\dist\electron.exe" .
  exit /b
)
if not exist node_modules (
  echo Ilk kurulum: npm install calistiriliyor...
  call npm install
)
call npx electron .
