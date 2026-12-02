import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve, extname } from 'node:path';
import { fetchQuotes, fetchMinute } from './market-data.js';

const root = fileURLToPath(new URL('.', import.meta.url));
const port = Number(process.env.PORT || 8787);
const files = new Set(['index.html', 'style.css', 'app.js', 'core.js', 'market-data.js', 'favicon.svg']);
const types = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml' };
const cache = new Map();

async function cached(key, loader) {
  const item = cache.get(key);
  if (item && Date.now() - item.time < 4000) return item.promise;
  const promise = loader();
  cache.set(key, { time: Date.now(), promise });
  if (cache.size > 100) cache.delete(cache.keys().next().value);
  try { return await promise; } catch (error) { cache.delete(key); throw error; }
}

export const server = http.createServer(async (request, response) => {
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('Cache-Control', 'no-store');
  if (request.method !== 'GET') { response.writeHead(405).end(); return; }
  try {
    const url = new URL(request.url, 'http://localhost');
    let data;
    if (url.pathname === '/api/quotes') {
      const symbols = (url.searchParams.get('symbols') || '').split(',');
      data = await cached('quotes:' + symbols.join(','), () => fetchQuotes(symbols));
    } else if (url.pathname === '/api/minute') {
      const symbol = url.searchParams.get('symbol') || '';
      data = await cached('minute:' + symbol, () => fetchMinute(symbol));
    } else {
      const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      if (!files.has(file)) { response.writeHead(404).end('Not found'); return; }
      let body = await readFile(resolve(root, file));
      if (file === 'index.html') body = body.toString().replace('name="market-api" content=""', 'name="market-api" content="/api"');
      response.writeHead(200, { 'Content-Type': `${types[extname(file)]}; charset=utf-8` }).end(body);
      return;
    }
    response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(data));
  } catch (error) {
    response.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify({ error: error.message }));
  }
});

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  server.listen(port, '127.0.0.1', () => console.log(`Market Watch: http://127.0.0.1:${port}`));
  server.on('error', error => { console.error(error.code === 'EADDRINUSE' ? `端口 ${port} 已占用，请打开现有页面或设置 PORT。` : error.message); process.exitCode = 1; });
}
