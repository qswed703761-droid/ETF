@echo off
rem 每天 19:00（工作排程器「ETF雷達每日計算」）：
rem   1. 算全部 ETF 的罕見度並上傳到 Worker（隔天 08:00 推播）
rem   2. 更新篩選器資料快照 data/etfs.json
rem   3. 把篩選器網頁（家人用）重新部署到 Cloudflare
cd /d D:\ETF
"C:\Program Files\nodejs\node.exe" radar\local\run.mjs --max-minutes 90 >> radar\cache\run.log 2>&1
"C:\Users\Ethan\AppData\Local\Microsoft\WindowsApps\python.exe" scripts\update_data.py >> radar\cache\run.log 2>&1
if %errorlevel%==0 call web\deploy.bat >> radar\cache\run.log 2>&1
