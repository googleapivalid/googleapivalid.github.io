Set-Location -LiteralPath $PSScriptRoot
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    throw '请先安装 Node.js 20 或更新版本：https://nodejs.org'
}
Start-Process 'http://127.0.0.1:8787'
node server.mjs
