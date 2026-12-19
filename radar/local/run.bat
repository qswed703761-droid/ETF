@echo off
rem ETF 回檔雷達：在這台電腦算全部 ETF 的罕見度並上傳到 Cloudflare Worker（每天 19:00 由工作排程器執行）
cd /d D:\ETF
"C:\Program Files\nodejs\node.exe" radar\local\run.mjs --max-minutes 90 >> radar\cache\run.log 2>&1
