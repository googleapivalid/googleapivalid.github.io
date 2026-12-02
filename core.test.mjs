import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSymbol, parseQuoteFields, parseQuotes, parseMinute, parseQuoteTime, sessionOf, quoteHealth, pairValue, checkAlert, comparisonPoints, defaultPair, restoreSettings, dateKey } from './core.js';
import { server } from './server.mjs';

const now = Date.parse('2026-11-26T10:00:00+08:00');
function quote(symbol, pct = 0, timestamp = now) {
  return { symbol, name: symbol, price: 100 + pct, prevClose: 100, pct, timestamp, fetchedAt: now };
}
function fields(symbol) {
  const values = Array(80).fill('');
  Object.assign(values, { 1: '测试证券', 2: symbol.slice(2), 3: '10.5', 4: '10', 5: '10.1', 6: '1234', 30: symbol.startsWith('hk') ? '2026/11/26 10:00:00' : '20261126100000', 33: '10.6', 34: '10', 37: '200' });
  return values;
}

test('A/HK codes, suffixes and ambiguous index codes have distinct identities', () => {
  for (const input of ['600900', 'SH600900', '600900.SH']) assert.equal(normalizeSymbol(input), 'sh600900');
  for (const input of ['01164hk', '01164.HK', 'HK1164', '1164', '01164']) assert.equal(normalizeSymbol(input), 'hk01164');
  assert.equal(normalizeSymbol('000001'), 'sz000001');
  assert.equal(normalizeSymbol('上证指数'), 'sh000001');
  assert.equal(normalizeSymbol('399001'), 'sz399001');
  assert.equal(normalizeSymbol('000792'), 'sz000792');
  for (const input of ['abcdef', '123456789', '600900?x=1', 'hk000001', '../core.js']) assert.throws(() => normalizeSymbol(input));
});
test('GBK-decoded A and five-digit HK quote records calculate returns from previous close', () => {
  const text = ['sh600900', 'hk01164'].map(symbol => `v_${symbol}="${fields(symbol).join('~')}";`).join('\n');
  const parsed = parseQuotes(text, now);
  assert.equal(Object.keys(parsed).length, 2);
  assert.ok(Math.abs(parsed.hk01164.pct - 5) < 1e-10);
  assert.equal(parsed.hk01164.currency, 'HKD');
  assert.equal(parsed.sh600900.timestamp, now);
  assert.equal(parsed.hk01164.timestamp, now);
  assert.equal(parsed.sh600900.volume, 123400);
  assert.equal(parsed.hk01164.volume, 1234);
  assert.equal(parsed.sh600900.amount, 2000000);
  assert.equal(parsed.hk01164.amount, 200);
});
test('invalid and suspended prices or missing previous close are excluded', () => {
  for (const value of ['0', '', 'NaN']) { const data = fields('sh600900');data[3] = value;assert.equal(parseQuoteFields('sh600900', data), null); }
  const data = fields('sh600900');data[4] = '0';assert.equal(parseQuoteFields('sh600900', data), null);
  assert.equal(parseQuoteTime('2026/11/26 10:00:00'), now);
  assert.equal(parseQuoteTime('not a time'), null);
  assert.equal(parseQuoteTime('20260230100000'), null);
});
test('minute data preserves date and status, removes duplicates and invalid values', () => {
  const data = { code: 0, data: { hk01164: { data: { date: '20261126', data: ['1001 10.5 100', '1000 10 80', '1001 10.6 101', '1002 0 110', 'bad 12 0'] }, qt: { hk01164: fields('hk01164'), market: ['2026-11-26 10:00:00|HK_open_交易中|SH_open_交易中'] } } } };
  const minute = parseMinute(data, 'hk01164', now);
  assert.equal(minute.points.length, 2);assert.equal(minute.points[1].price, 10.6);
  assert.equal(minute.quote.marketStatus, 'HK_open_交易中');
  assert.throws(() => parseMinute({ code: -1 }, 'hk01164'));
});
test('A and HK lunch, closing auction, weekend, source holiday and half-day status', () => {
  const at = clock => Date.parse('2026-11-26T' + clock + '+08:00');
  assert.equal(sessionOf('sh600900', at('11:45:00')).active, false);
  assert.equal(sessionOf('hk01164', at('11:45:00')).active, true);
  assert.equal(sessionOf('hk01164', at('12:30:00')).active, false);
  assert.equal(sessionOf('sh600900', at('14:58:00')).label, '收盘竞价');
  assert.equal(sessionOf('sh600900', at('15:00:00')).active, false);
  assert.equal(sessionOf('hk01164', at('16:05:00')).active, true);
  assert.equal(sessionOf('hk01164', at('16:10:00')).active, false);
  assert.equal(sessionOf('hk01164', at('13:30:00'), 'HK_close_已收盘').active, false);
  assert.equal(sessionOf('sh600900', Date.parse('2026-11-28T10:00:00+08:00')).active, false);
  assert.equal(dateKey(Date.parse('2026-11-25T16:01:00Z')), '20261126');
});
test('delayed, stale connection and previous-day quotes cannot trigger monitoring', () => {
  assert.equal(quoteHealth(quote('hk01164', 2, now - 900000), now).usable, false);
  assert.equal(quoteHealth(quote('sh600900', 2, now - 86400000), now).label, '上一交易日');
  assert.equal(quoteHealth({ ...quote('sh600900'), fetchedAt: now - 21000 }, now).usable, false);
  assert.equal(quoteHealth(quote('sh600900'), now).usable, true);
});
test('signed spread is in percentage points, and cross-date/time mismatch is gated', () => {
  const pair = defaultPair();
  const quotes = { sh600900: quote('sh600900', 2), sz002039: quote('sz002039', -.5) };
  assert.equal(pairValue(pair, quotes, now).value, 2.5);
  assert.equal(pairValue(pair, quotes, now).usable, true);
  quotes.sz002039.timestamp -= 70000;
  assert.equal(pairValue(pair, quotes, now).usable, false);
  quotes.sz002039.timestamp -= 86400000;
  assert.equal(pairValue(pair, quotes, now).value, null);
});
test('alerts fire at threshold, never repeat while inside, rearm after exit and respect cooldown', () => {
  const pair = { ...defaultPair(), enabled: true };
  const quotes = { sh600900: quote('sh600900', 1), sz002039: quote('sz002039') };
  const first = checkAlert(pair, quotes, {}, now);
  assert.equal(first.trigger, true);
  assert.equal(checkAlert(pair, quotes, first.runtime, now).trigger, false);
  quotes.sh600900.pct = .5;
  const outside = checkAlert(pair, quotes, first.runtime, now + 1000);
  quotes.sh600900.pct = 1.2;
  assert.equal(checkAlert(pair, quotes, outside.runtime, now + 2000).trigger, false);
  for (const item of Object.values(quotes)) { item.timestamp = now + 301000;item.fetchedAt = now + 301000; }
  assert.equal(checkAlert(pair, quotes, outside.runtime, now + 301000).trigger, true);
  assert.equal(checkAlert({ ...pair, enabled: false }, quotes, {}, now + 301000).trigger, false);
});
test('directional thresholds and invalid quotes cannot issue alerts', () => {
  const quotes = { sh600900: quote('sh600900', -2), sz002039: quote('sz002039') };
  assert.equal(checkAlert({ ...defaultPair(), enabled: true, mode: 'above' }, quotes, {}, now).trigger, false);
  assert.equal(checkAlert({ ...defaultPair(), enabled: true, mode: 'below' }, quotes, {}, now).trigger, true);
  quotes.sh600900.timestamp -= 900000;
  assert.equal(checkAlert({ ...defaultPair(), enabled: true }, quotes, {}, now).trigger, false);
});
test('comparison only joins exact common minutes and same-day previous close', () => {
  const quotes = { sh600900: quote('sh600900'), sz002039: quote('sz002039') };
  const a = { symbol: 'sh600900', date: '20261126', points: [{ time: now, price: 102 }, { time: now + 60000, price: 104 }] };
  const b = { symbol: 'sz002039', date: '20261126', points: [{ time: now, price: 99 }] };
  const result = comparisonPoints(a, b, quotes);
  assert.equal(result.length, 1);assert.ok(Math.abs(result[0].value - 3) < 1e-10);
  assert.deepEqual(comparisonPoints(a, { ...b, date: '20261125' }, quotes), []);
});
test('corrupt persistence safely restores defaults and rejects orphan/self pairs', () => {
  assert.equal(restoreSettings('broken').stocks.length, 8);
  const saved = restoreSettings(JSON.stringify({ stocks: [{ symbol: 'hk01164', name: '中广核矿业' }, { symbol: 'hk01164' }, { symbol: '../bad' }], pairs: [{ ...defaultPair(), a: 'hk01164', b: 'hk01164' }], selected: 'bad' }));
  assert.equal(saved.stocks.length, 3);assert.equal(saved.pairs.length, 0);assert.equal(saved.selected, 'hk01164');
});
test('a full 40-symbol watchlist survives reload while both indices stay pinned', () => {
  const stocks = Array.from({ length: 38 }, (_, i) => ({ symbol: 'hk' + String(i + 1).padStart(5, '0'), name: '港股' }));
  const restored = restoreSettings(JSON.stringify({ stocks: [...stocks, { symbol: 'sh000001' }, { symbol: 'sz399001' }], pairs: [], selected: 'hk00038' }));
  assert.equal(restored.stocks.length, 40);
  assert.equal(restored.selected, 'hk00038');
  assert.equal(restored.stocks.filter(stock => stock.symbol === 'sh000001').length, 1);
});
test('local server serves static app, injects same-origin API and blocks other files', async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const base = 'http://127.0.0.1:' + server.address().port;
    const page = await fetch(base);assert.equal(page.status, 200);
    assert.match(await page.text(), /name="market-api" content="\/api"/);
    assert.equal((await fetch(base + '/README.md')).status, 404);
    assert.equal((await fetch(base + '/core.js')).headers.get('content-type'), 'text/javascript; charset=utf-8');
    assert.equal((await fetch(base, { method: 'POST' })).status, 405);
    assert.equal((await fetch(base + '/api/minute?symbol=bad')).status, 502);
  } finally { await new Promise(resolve => server.close(resolve)); }
});
