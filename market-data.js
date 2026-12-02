import { isSymbol, parseQuotes, parseMinute } from './core.js';

export async function fetchQuotes(symbols) {
  if (!symbols.length || symbols.length > 40 || symbols.some(symbol => !isSymbol(symbol))) throw new Error('证券列表无效（最多 40 只）');
  const response = await fetch(`https://qt.gtimg.cn/q=${symbols.join(',')}&_=${Date.now()}`, { signal: AbortSignal.timeout(4000) });
  if (!response.ok) throw new Error(`行情服务 HTTP ${response.status}`);
  const text = new TextDecoder('gbk').decode(await response.arrayBuffer());
  const quotes = parseQuotes(text);
  if (!Object.keys(quotes).length) throw new Error('行情源未返回有效证券，请检查代码');
  return { quotes, fetchedAt: Date.now() };
}

export async function fetchMinute(symbol) {
  if (!isSymbol(symbol)) throw new Error('证券代码无效');
  const response = await fetch(`https://proxy.finance.qq.com/ifzqgtimg/appstock/app/minute/query?code=${symbol}&_=${Date.now()}`, { signal: AbortSignal.timeout(4000) });
  if (!response.ok) throw new Error(`分时服务 HTTP ${response.status}`);
  return parseMinute(await response.json(), symbol);
}
