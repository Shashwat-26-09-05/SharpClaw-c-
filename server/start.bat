@echo off
title Aifredo Backend Server
echo.
echo =============================================
echo   Aifredo AI Chat Platform - Backend Server
echo =============================================
echo.

set ROOT_DIR=%~dp0..

:: Check if root .env exists
if not exist "%ROOT_DIR%\.env" (
  echo [SETUP] First run detected - creating root .env from template...
  copy "%ROOT_DIR%\.env.example" "%ROOT_DIR%\.env" >nul
  echo [SETUP] .env created at project root. Please edit it to add your API keys.
  echo.
  echo   Open .env at project root and add at least ONE API key:
  echo   - GROQ_API_KEY  (free: console.groq.com)
  echo   - GOOGLE_API_KEY (free: aistudio.google.com)
  echo   - OPENAI_API_KEY
  echo   - ANTHROPIC_API_KEY
  echo.
  pause
)

:: Check if root node_modules exists
if not exist "%ROOT_DIR%\node_modules\" (
  echo [SETUP] Installing dependencies...
  cd /d "%ROOT_DIR%"
  npm install
  echo.
)

:: Start server
echo [START] Launching backend on http://localhost:3001
echo [INFO]  Keep this window open while using the chat app.
echo.
cd /d "%ROOT_DIR%"
node server\server.js
pause
