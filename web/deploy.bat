@echo off
rem 重新打包並部署家人用的篩選器網頁到 Cloudflare
cd /d D:\ETF
"C:\Program Files\nodejs\node.exe" web\build.mjs || exit /b 1
cd /d D:\ETF\cloudflare
set WRANGLER_HIDE_BANNER=true
call npx wrangler deploy --config ../web/wrangler.toml
