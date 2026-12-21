@echo off
REM Teknonand Servis masaustu uygulamasini baslatir
cd /d "%~dp0"
if not exist node_modules (
  echo Ilk kurulum: npm install calistiriliyor...
  call npm install
)
call npx electron .
