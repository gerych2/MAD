@echo off
chcp 65001 >nul
title MAD demo
cd /d "%~dp0"
node --disable-warning=ExperimentalWarning scripts\demo.js %*
pause
