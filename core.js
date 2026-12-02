export const DEFAULT_STOCKS = [
  { symbol: 'sh600900', name: '长江电力' },
  { symbol: 'sz002039', name: '黔源电力' },
  { symbol: 'sh601139', name: '深圳燃气' },
  { symbol: 'hk01164', name: '中广核矿业' },
  { symbol: 'hk01114', name: '华晨中国' },
  { symbol: 'sz000792', name: '盐湖股份' },
  { symbol: 'sh000001', name: '上证指数' },
  { symbol: 'sz399001', name: '深证成指' },
];
export const INDEX_SYMBOLS = ['sh000001', 'sz399001'];
export const REFRESH_MS = 5000;
export const STORAGE_KEY = 'market-watch-v1';

export function normalizeSymbol(input) {
  const text = String(input).trim().toLowerCase().replace(/\s+/g, '');
  const named = DEFAULT_STOCKS.find(stock => stock.name === text);
  if (named) return named.symbol;
  if (['上证', '上证综指'].includes(text)) return 'sh000001';
  if (['深证', '深证指数', '深成指'].includes(text)) return 'sz399001';
  let match = text.match(/^(?:hk(\d{1,5})|(\d{1,5})(?:hk|\.hk))$/);
  if (match) return 'hk' + (match[1] || match[2]).padStart(5, '0');
  if (/^\d{1,5}$/.test(text)) return 'hk' + text.padStart(5, '0');
  match = text.match(/^(sh|sz)(\d{6})$/);
  if (match) return match[1] + match[2];
  match = text.match(/^(\d{6})\.(sh|sz)$/);
  if (match) return match[2] + match[1];
  if (/^[69]\d{5}$/.test(text)) return 'sh' + text;
  if (/^[023]\d{5}$/.test(text)) return 'sz' + text;
  throw new Error('请输入有效代码，例如 600900、002039、01164HK 或 sh000001');
}

export function isSymbol(symbol) {
  return /^(?:sh|sz)\d{6}$|^hk\d{5}$/.test(symbol);
}

export function marketOf(symbol) {
  return symbol.startsWith('hk') ? 'HK' : symbol.startsWith('sh') ? 'SH' : 'SZ';
}

export function dateKey(time = Date.now()) {
  return new Date(time + 8 * 3600000).toISOString().slice(0, 10).replaceAll('-', '');
}

export function parseQuoteTime(value) {
  const digits = String(value).replace(/\D/g, '');
  if (digits.length !== 14) return null;
  const iso = `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6, 8)}T${digits.slice(8, 10)}:${digits.slice(10, 12)}:${digits.slice(12, 14)}+08:00`;
  const timestamp = Date.parse(iso);
  return Number.isFinite(timestamp) && dateKey(timestamp) === digits.slice(0, 8) ? timestamp : null;
}

export function parseQuoteFields(symbol, fields, fetchedAt = Date.now()) {
  if (!isSymbol(symbol) || !fields?.[1] || fields[2] !== symbol.slice(2)) return null;
  const price = Number(fields[3]);
  const prevClose = Number(fields[4]);
  if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(prevClose) || prevClose <= 0) return null;
  const hk = marketOf(symbol) === 'HK';
  const number = index => fields[index] !== '' && Number.isFinite(Number(fields[index])) ? Number(fields[index]) : null;
  return {
    symbol, name: fields[1], price, prevClose,
    pct: (price / prevClose - 1) * 100, change: price - prevClose,
    open: number(5), high: number(33), low: number(34),
    volume: number(6) === null ? null : number(6) * (hk ? 1 : 100),
    amount: number(37) === null ? null : number(37) * (hk ? 1 : 10000),
    currency: INDEX_SYMBOLS.includes(symbol) ? '点' : hk ? 'HKD' : 'CNY',
    timestamp: parseQuoteTime(fields[30]), fetchedAt,
  };
}

export function parseQuotes(text, fetchedAt = Date.now()) {
  const result = {};
  for (const match of text.matchAll(/v_((?:sh|sz)\d{6}|hk\d{5})\s*=\s*"([^"]*)"/g)) {
    const quote = parseQuoteFields(match[1], match[2].split('~'), fetchedAt);
    if (quote) result[quote.symbol] = quote;
  }
  return result;
}

export function parseMinute(payload, symbol, fetchedAt = Date.now()) {
  const entry = payload?.data?.[symbol];
  if (payload?.code !== 0 || !entry) throw new Error('分时接口没有返回该证券');
  const day = entry.data?.date;
  const points = [];
  if (/^\d{8}$/.test(day)) {
    for (const line of entry.data?.data || []) {
      const [clock, rawPrice, rawVolume] = String(line).split(/\s+/);
      const price = Number(rawPrice);
      const timestamp = parseQuoteTime(day + clock + '00');
      if (!/^\d{4}$/.test(clock) || !timestamp || !Number.isFinite(price) || price <= 0) continue;
      points.push({ time: timestamp, price, volume: Number(rawVolume) || 0 });
    }
  }
  const unique = [...new Map(points.map(point => [point.time, point])).values()].sort((a, b) => a.time - b.time);
  const quote = parseQuoteFields(symbol, entry.qt?.[symbol], fetchedAt);
  const status = String(entry.qt?.market?.[0] || '').split('|').find(part => part.startsWith(marketOf(symbol) + '_'));
  if (quote && status) quote.marketStatus = status;
  return { symbol, date: day || null, points: unique, quote, fetchedAt };
}

// Hours are an estimate. Provider status and timestamps handle holidays, halts and half days.
export function sessionOf(symbol, now = Date.now(), providerStatus = '') {
  const local = new Date(now + 8 * 3600000);
  const weekday = local.getUTCDay();
  const minute = local.getUTCHours() * 60 + local.getUTCMinutes();
  if (weekday === 0 || weekday === 6) return { label: '周末休市', active: false };
  if (providerStatus.includes('_close_')) return { label: '行情源显示休市', active: false };
  const hk = marketOf(symbol) === 'HK';
  if (minute < (hk ? 540 : 555)) return { label: '未开盘', active: false };
  if (minute < 570) return { label: '开盘竞价', active: false };
  if (minute < (hk ? 720 : 690)) return { label: '交易中', active: true };
  if (minute < 780) return { label: '午间休市', active: false };
  if (minute < (hk ? 960 : 897)) return { label: '交易中', active: true };
  if (minute < (hk ? 970 : 900)) return { label: '收盘竞价', active: true };
  return { label: '已收盘', active: false };
}

export function quoteHealth(quote, now = Date.now()) {
  if (!quote) return { usable: false, label: '等待行情' };
  const session = sessionOf(quote.symbol, now, quote.marketStatus);
  if (!quote.timestamp) return { usable: false, label: '行情时间未知' };
  if (dateKey(quote.timestamp) !== dateKey(now)) return { usable: false, label: '上一交易日' };
  const age = Math.max(0, now - quote.timestamp);
  if (!session.active) return { usable: false, label: session.label };
  if (quote.timestamp - now > 60000) return { usable: false, label: '行情时钟异常' };
  if (age > 90000) return { usable: false, label: age >= 10 * 60000 ? `延迟 ${Math.floor(age / 60000)} 分钟` : '行情暂未更新' };
  if (now - quote.fetchedAt > 20000) return { usable: false, label: '连接中断' };
  return { usable: true, label: session.label };
}

export function pairValue(pair, quotes, now = Date.now()) {
  const a = quotes[pair.a], b = quotes[pair.b];
  if (!a || !b) return { value: null, usable: false, reason: '等待两只股票行情' };
  const value = a.pct - b.pct;
  if (!Number.isFinite(value)) return { value: null, usable: false, reason: '涨跌幅无效' };
  if (dateKey(a.timestamp || 0) !== dateKey(b.timestamp || 0)) return { value: null, usable: false, reason: '行情日期不同' };
  const healthA = quoteHealth(a, now), healthB = quoteHealth(b, now);
  if (!healthA.usable || !healthB.usable) return { value, usable: false, reason: `A ${healthA.label} · B ${healthB.label}` };
  if (Math.abs(a.timestamp - b.timestamp) > 60000) return { value, usable: false, reason: '行情时间差超过 60 秒' };
  return { value, usable: true, reason: '行情同步 · 监听可用' };
}

export function conditionMet(value, mode, threshold) {
  if (!Number.isFinite(value) || !Number.isFinite(threshold) || threshold <= 0) return false;
  return mode === 'above' ? value >= threshold : mode === 'below' ? value <= -threshold : Math.abs(value) >= threshold;
}

export function checkAlert(pair, quotes, runtime = {}, now = Date.now()) {
  const current = pairValue(pair, quotes, now);
  if (!pair.enabled || !current.usable) return { trigger: false, runtime, current };
  const matches = conditionMet(current.value, pair.mode, pair.threshold);
  const next = { ...runtime, inside: matches };
  const trigger = matches && !runtime.inside && (!runtime.lastAlert || now - runtime.lastAlert >= pair.cooldown * 1000);
  if (trigger) next.lastAlert = now;
  return { trigger, runtime: next, current };
}

export function comparisonPoints(a, b, quotes) {
  const qa = quotes[a?.symbol], qb = quotes[b?.symbol];
  if (!qa || !qb || !a?.date || a.date !== b?.date || a.date !== dateKey(qa.timestamp || 0) || b.date !== dateKey(qb.timestamp || 0)) return [];
  const right = new Map(b.points.map(point => [point.time, point]));
  return a.points.flatMap(left => {
    const other = right.get(left.time);
    return other ? [{ time: left.time, value: (left.price / qa.prevClose - other.price / qb.prevClose) * 100 }] : [];
  });
}

export function defaultPair(id = 'power') {
  return { id, a: 'sh600900', b: 'sz002039', threshold: 1, mode: 'absolute', cooldown: 300, enabled: false };
}

export function restoreSettings(raw) {
  const defaults = () => ({ stocks: DEFAULT_STOCKS.map(stock => ({ ...stock })), pairs: [defaultPair()], selected: 'sh600900', sound: false });
  try {
    const saved = JSON.parse(raw);
    if (!saved || !Array.isArray(saved.stocks)) return defaults();
    const stocks = [...new Map(saved.stocks.filter(stock => isSymbol(stock?.symbol) && !INDEX_SYMBOLS.includes(stock.symbol)).map(stock => [stock.symbol, { symbol: stock.symbol, name: String(stock.name || stock.symbol).slice(0, 40) }])).values()].slice(0, 38);
    for (const symbol of INDEX_SYMBOLS) if (!stocks.some(stock => stock.symbol === symbol)) stocks.push({ ...DEFAULT_STOCKS.find(stock => stock.symbol === symbol) });
    const symbols = new Set(stocks.map(stock => stock.symbol));
    const pairIds = new Set();
    const pairs = (Array.isArray(saved.pairs) ? saved.pairs : []).filter(pair => pair && typeof pair.id === 'string' && pair.id.length <= 60 && !pairIds.has(pair.id) && pairIds.add(pair.id) && pair.a !== pair.b && symbols.has(pair.a) && symbols.has(pair.b) && ['absolute', 'above', 'below'].includes(pair.mode) && Number.isFinite(pair.threshold) && pair.threshold >= .01 && pair.threshold <= 1000 && Number.isInteger(pair.cooldown) && pair.cooldown >= 0 && pair.cooldown <= 86400).slice(0, 12).map(pair => ({ ...pair, enabled: !!pair.enabled }));
    return { stocks, pairs, selected: symbols.has(saved.selected) ? saved.selected : stocks[0].symbol, sound: !!saved.sound };
  } catch { return defaults(); }
}
