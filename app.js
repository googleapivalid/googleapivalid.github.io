import { INDEX_SYMBOLS, REFRESH_MS, STORAGE_KEY, normalizeSymbol, marketOf, dateKey, quoteHealth, pairValue, checkAlert, comparisonPoints, defaultPair, restoreSettings } from './core.js';
import { fetchQuotes, fetchMinute } from './market-data.js';

const $ = id => document.getElementById(id);
const icon = name => `<svg aria-hidden="true"><use href="#i-${name}"/></svg>`;
const esc = value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const price = (value, symbol) => Number.isFinite(value) ? value.toFixed(marketOf(symbol) === 'HK' ? 3 : 2) : '—';
const signed = (value, digits = 2) => Number.isFinite(value) ? `${value > 0 ? '+' : ''}${Math.abs(value) < .5 * 10 ** -digits ? (0).toFixed(digits) : value.toFixed(digits)}` : '—';
const colorClass = value => value > 0 ? 'up' : value < 0 ? 'down' : 'neutral';
const timeText = timestamp => timestamp ? new Date(timestamp).toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) : '—';
const dateText = day => day && /^\d{8}$/.test(day) ? `${day.slice(0, 4)}.${day.slice(4, 6)}.${day.slice(6, 8)}` : '';
const shortSymbol = symbol => `${marketOf(symbol)} · ${symbol.slice(2)}`;
const stockName = symbol => state.stocks.find(stock => stock.symbol === symbol)?.name || symbol;
const amountText = value => !Number.isFinite(value) ? '—' : value >= 100000000 ? `${(value / 100000000).toFixed(2)} 亿` : value >= 10000 ? `${(value / 10000).toFixed(2)} 万` : value.toLocaleString('zh-CN', { maximumFractionDigits: 0 });
let saved = null;
try { saved = localStorage.getItem(STORAGE_KEY); } catch { /* Settings remain usable in memory. */ }
const state = { ...restoreSettings(saved), quotes: {}, minutes: {}, samples: {}, alerts: [], alertRuntime: {}, filter: 'all', chart: 'price', paused: false, inFlight: false, nextRefresh: Date.now(), failures: 0, editPair: null };
try {
  const logs = JSON.parse(localStorage.getItem(STORAGE_KEY + '-alerts'));
  if (Array.isArray(logs)) state.alerts = logs.filter(log => typeof log?.message === 'string' && Number.isFinite(log.value) && Number.isFinite(log.time)).slice(0, 60);
} catch { /* A corrupt or unavailable log must not stop polling. */ }
const api = document.querySelector('meta[name="market-api"]').content;
let audioContext;
let detailPlot;

function persist() {
  try {
    const { stocks, pairs, selected, sound } = state;
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ stocks, pairs, selected, sound }));
    localStorage.setItem(STORAGE_KEY + '-alerts', JSON.stringify(state.alerts));
  } catch { toast('浏览器禁止保存设置，本次修改仅在当前页面有效。', 'error'); }
}

function toast(message, type = '') {
  const node = document.createElement('div');
  node.className = 'toast ' + type;
  node.textContent = message;
  $('toast-region').append(node);
  while ($('toast-region').children.length > 4) $('toast-region').firstChild.remove();
  setTimeout(() => node.remove(), type === 'alert' ? 15000 : 6000);
}

async function requestJSON(path) {
  const response = await fetch(api + path, { signal: AbortSignal.timeout(4500) });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`);
  return result;
}
const quotesRequest = symbols => api ? requestJSON('/quotes?symbols=' + symbols.join(',')) : fetchQuotes(symbols);
const minuteRequest = symbol => api ? requestJSON('/minute?symbol=' + symbol) : fetchMinute(symbol);

function setConnection(message, type = '') {
  $('connection-status').className = 'status-pill ' + type;
  $('connection-status').innerHTML = `<span class="connection-dot"></span>${esc(message)}`;
  $('connection-status').title = type === 'error' ? '行情获取失败，保留上一快照。不会使用过期数据触发提醒。' : '请求周期 5 秒；数据源时间可能延迟。';
}

async function refresh() {
  if (state.inFlight) return;
  state.inFlight = true;
  $('refresh').disabled = true;
  const now = Date.now();
  const symbols = state.stocks.map(stock => stock.symbol);
  const due = symbols.filter(symbol => {
    if (marketOf(symbol) === 'HK') return true;
    const interval = symbol === state.selected || state.pairs.some(pair => pair.a === symbol || pair.b === symbol) ? 30000 : 60000;
    return !state.minutes[symbol] || dateKey(state.minutes[symbol].fetchedAt) !== dateKey(now) || now - state.minutes[symbol].fetchedAt >= interval;
  });
  try {
    const results = await Promise.allSettled([quotesRequest(symbols), ...due.map(minuteRequest)]);
    const received = results[0].status === 'fulfilled' ? { ...results[0].value.quotes } : {};
    for (let i = 0; i < due.length; i++) {
      const result = results[i + 1];
      if (result.status !== 'fulfilled' || !state.stocks.some(stock => stock.symbol === due[i])) continue;
      const minute = result.value;
      state.minutes[due[i]] = minute;
      if (minute.quote && (!received[due[i]]?.timestamp || minute.quote.timestamp >= received[due[i]].timestamp)) received[due[i]] = minute.quote;
      if (minute.quote?.marketStatus && received[due[i]]) received[due[i]].marketStatus = minute.quote.marketStatus;
    }
    let count = 0;
    for (const symbol of symbols) {
      if (!state.stocks.some(stock => stock.symbol === symbol)) continue;
      let quote = received[symbol];
      if (!quote) continue;
      const old = state.quotes[symbol];
      // Never move the display backwards when one public endpoint lags another.
      if (old?.timestamp && quote.timestamp && quote.timestamp < old.timestamp) quote = { ...old, fetchedAt: quote.fetchedAt };
      else if (!quote.marketStatus && old?.marketStatus) quote.marketStatus = old.marketStatus;
      state.quotes[symbol] = quote;
      state.stocks.find(stock => stock.symbol === symbol).name = quote.name;
      count++;
      if (quote.timestamp && dateKey(quote.timestamp) === dateKey()) {
        let history = state.samples[symbol] || [];
        history = history.filter(point => dateKey(point.time) === dateKey(quote.timestamp));
        const minuteTime = Math.floor(quote.timestamp / 60000) * 60000;
        const point = { time: minuteTime, price: quote.price, volume: null };
        if (history.at(-1)?.time === minuteTime) history[history.length - 1] = point;
        else if (!history.length || history.at(-1).time < minuteTime) history.push(point);
        state.samples[symbol] = history.slice(-400);
      }
    }
    if (!count) throw new Error(results[0].reason?.message || '行情暂不可用');
    state.failures = 0;
    const usable = symbols.filter(symbol => quoteHealth(state.quotes[symbol]).usable).length;
    setConnection(state.paused ? '自动刷新已暂停' : count < symbols.length ? `部分行情可用 ${count}/${symbols.length}` : usable ? `行情已连接 · ${usable} 只在盘` : '已连接 · 保留最近行情', state.paused || count < symbols.length ? 'warning' : '');
    $('watch-update').textContent = timeText(Date.now()) + ' 刷新';
    persist();
    runAlerts();
  } catch (error) {
    state.failures++;
    setConnection('连接中断 · 自动重试', 'error');
    $('watch-update').textContent = '保留上次快照';
    $('connection-status').title = error.message;
  } finally {
    state.inFlight = false;
    $('refresh').disabled = false;
    state.nextRefresh = state.failures ? Date.now() + Math.min(30000, REFRESH_MS * 2 ** Math.min(3, state.failures)) : Math.max(Date.now(), now + REFRESH_MS);
    render();
  }
}

function seriesFor(symbol) {
  const minute = state.minutes[symbol];
  const quote = state.quotes[symbol];
  if (minute?.points.length && (!quote?.timestamp || minute.date === dateKey(quote.timestamp))) return { ...minute, sampled: false };
  return { symbol, date: quote?.timestamp ? dateKey(quote.timestamp) : null, points: state.samples[symbol] || [], sampled: true };
}

function spark(points, value, cssClass = 'stock-spark') {
  if (points.length < 2) return `<svg class="${cssClass}" viewBox="0 0 90 32"><path d="M0 17h90" stroke="#414b3c" stroke-dasharray="3 3"/></svg>`;
  const values = points.map(point => point.price);
  const min = Math.min(...values), max = Math.max(...values), range = max - min || .01;
  const line = values.map((number, i) => `${(i / (values.length - 1) * 90).toFixed(1)},${(27 - (number - min) / range * 23).toFixed(1)}`).join(' ');
  return `<svg class="${cssClass}" viewBox="0 0 90 32" preserveAspectRatio="none" aria-hidden="true"><polyline points="${line}" fill="none" stroke="${value >= 0 ? '#f27d84' : '#5bcdb6'}" stroke-width="1.5"/></svg>`;
}

function renderWatchlist() {
  const query = $('filter').value.trim().toLowerCase();
  const stocks = state.stocks.filter(stock => {
    const index = INDEX_SYMBOLS.includes(stock.symbol);
    return (state.filter === 'all' || state.filter === 'hk' && marketOf(stock.symbol) === 'HK' || state.filter === 'a' && marketOf(stock.symbol) !== 'HK' && !index || state.filter === 'index' && index) && (stock.name.toLowerCase().includes(query) || stock.symbol.includes(query));
  });
  $('stock-count').textContent = state.stocks.length;
  $('watchlist').innerHTML = stocks.map(stock => {
    const quote = state.quotes[stock.symbol], market = marketOf(stock.symbol);
    const label = quoteHealth(quote).label;
    return `<div class="stock-row ${state.selected === stock.symbol ? 'selected' : ''}" role="button" tabindex="0" data-select="${stock.symbol}" aria-pressed="${state.selected === stock.symbol}" aria-label="查看 ${esc(stock.name)} 分时图" title="${esc(label)}"><div><span class="stock-name">${esc(stock.name)}</span><span class="stock-code"><span class="market-tag ${market === 'HK' ? 'hk' : ''}">${INDEX_SYMBOLS.includes(stock.symbol) ? '指数' : market}</span>${stock.symbol.slice(2)}</span></div>${spark(seriesFor(stock.symbol).points, quote?.pct || 0)}<div><span class="stock-price">${price(quote?.price, stock.symbol)}</span><span class="stock-pct ${colorClass(quote?.pct)}">${quote ? signed(quote.pct) + '%' : '等待行情'}</span></div>${!INDEX_SYMBOLS.includes(stock.symbol) ? `<button class="remove-stock" data-remove="${stock.symbol}" aria-label="删除 ${esc(stock.name)}" title="从自选移除">×</button>` : ''}</div>`;
  }).join('') || '<div class="empty-state">没有符合筛选条件的证券。</div>';
  $('stock-options').innerHTML = state.stocks.map(stock => `<option value="${stock.symbol}">${esc(stock.name)}</option>`).join('');
}

function renderOverview() {
  INDEX_SYMBOLS.forEach((symbol, i) => {
    const quote = state.quotes[symbol];
    $(i === 0 ? 'index-sh' : 'index-sz').innerHTML = `<div class="metric-label">${esc(stockName(symbol))}<span>${shortSymbol(symbol)}</span></div><div class="metric-value">${price(quote?.price, symbol)}</div><div class="metric-foot"><span class="${colorClass(quote?.pct)}">${quote ? signed(quote.pct) + '%' : '等待行情'}</span><span>${quote ? signed(quote.change) : ''}</span></div>${spark(seriesFor(symbol).points, quote?.pct || 0, 'metric-spark')}`;
  });
  const quotes = state.stocks.filter(stock => !INDEX_SYMBOLS.includes(stock.symbol)).map(stock => state.quotes[stock.symbol]).filter(Boolean);
  const up = quotes.filter(quote => quote.pct > 0).length, down = quotes.filter(quote => quote.pct < 0).length, flat = quotes.length - up - down;
  $('up-count').textContent = quotes.length ? up : '—';
  $('down-count').textContent = quotes.length ? down : '—';
  $('flat-count').textContent = quotes.length ? flat : '—';
  $('breadth-track').innerHTML = [[up, 'var(--up)'], [down, 'var(--down)'], [flat, 'var(--muted)']].filter(([count]) => count).map(([count, color]) => `<span style="flex:${count};background:${color}"></span>`).join('');
}

function canvasContext(canvas) {
  const box = canvas.getBoundingClientRect();
  const ratio = window.devicePixelRatio || 1;
  canvas.width = Math.round(box.width * ratio);
  canvas.height = Math.round(box.height * ratio);
  const context = canvas.getContext('2d');
  context.scale(ratio, ratio);
  return { ctx: context, width: box.width, height: box.height };
}

function chart(canvas, points, { previous = 0, pct = false, pair = false, threshold = 0, market = 'SH' } = {}) {
  const { ctx, width, height } = canvasContext(canvas);
  if (!width || !height || !points.length) return null;
  const pad = { left: pair ? 1 : 3, right: pair ? 1 : 48, top: pair ? 8 : 17, bottom: pair ? 8 : 25 };
  const volumeHeight = pair ? 0 : 36;
  const plotBottom = height - pad.bottom - volumeHeight;
  const plotHeight = plotBottom - pad.top;
  const values = points.map(point => pair ? point.value : pct ? (point.price / previous - 1) * 100 : point.price);
  const baseline = pair || pct ? 0 : previous;
  let radius = Math.max(...values.map(value => Math.abs(value - baseline)), pair ? threshold * 1.1 : 0);
  radius = (radius || (pct || pair ? .1 : previous * .002 || .01)) * 1.15;
  const high = baseline + radius, low = baseline - radius;
  const y = value => pad.top + (high - value) / (high - low) * plotHeight;
  const dayStart = Date.parse(dateKey(points[0].time).replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3') + 'T09:30:00+08:00');
  const end = dayStart + (market === 'HK' ? 400 : 330) * 60000;
  const x = time => pad.left + (time - dayStart) / (end - dayStart) * (width - pad.left - pad.right);
  ctx.font = '9px "Segoe UI", sans-serif';
  if (!pair) {
    for (let i = 0; i <= 4; i++) {
      const value = high - (high - low) * i / 4;
      const yy = y(value);
      ctx.strokeStyle = '#30382e';ctx.lineWidth = .6;ctx.setLineDash(i === 2 ? [4, 5] : []);
      ctx.beginPath();ctx.moveTo(pad.left, yy);ctx.lineTo(width - pad.right, yy);ctx.stroke();
      ctx.fillStyle = '#798873';ctx.fillText(pct ? signed(value) + '%' : value.toFixed(market === 'HK' ? 3 : 2), width - pad.right + 8, yy + 3);
    }
    ctx.setLineDash([]);
    const hours = market === 'HK' ? ['09:30', '11:00', '12:00', '13:00', '14:30', '16:10'] : ['09:30', '10:30', '11:30', '13:00', '14:00', '15:00'];
    hours.forEach((hour, index) => {
      const [hh, mm] = hour.split(':').map(Number);
      const xx = x(dayStart + ((hh * 60 + mm) - 570) * 60000);
      ctx.fillStyle = '#798873';ctx.textAlign = index === 0 ? 'left' : index === hours.length - 1 ? 'right' : 'center';
      ctx.fillText(hour, xx, height - 6);
    });
    ctx.textAlign = 'left';
    const increments = points.map((point, i) => point.volume === null || !Number.isFinite(point.volume) ? 0 : Math.max(0, point.volume - (i ? points[i - 1].volume || 0 : 0)));
    const maxVolume = Math.max(...increments, 1);
    increments.forEach((volume, i) => {
      ctx.fillStyle = i && values[i] < values[i - 1] ? '#5bcdb64a' : '#f27d844a';
      const barHeight = volume / maxVolume * (volumeHeight - 9);
      ctx.fillRect(x(points[i].time) - .8, height - pad.bottom - barHeight, Math.max(1, (width - pad.right) / (market === 'HK' ? 330 : 240) * .75), barHeight);
    });
  } else {
    ctx.strokeStyle = '#48533f';ctx.setLineDash([3, 5]);ctx.beginPath();ctx.moveTo(0, y(0));ctx.lineTo(width, y(0));ctx.stroke();
    if (threshold > 0) for (const value of [threshold, -threshold]) {ctx.strokeStyle = '#d7f89930';ctx.beginPath();ctx.moveTo(0, y(value));ctx.lineTo(width, y(value));ctx.stroke();}
    ctx.setLineDash([]);
  }
  // Break paths during lunch and missing minutes instead of inventing a connection.
  const segments = [];
  for (let i = 0; i < points.length; i++) {
    if (!i || points[i].time - points[i - 1].time > 120000) segments.push([]);
    segments.at(-1).push({ x: x(points[i].time), y: y(values[i]) });
  }
  const gradient = ctx.createLinearGradient(0, pad.top, 0, plotBottom);
  gradient.addColorStop(0, '#d7f89923');gradient.addColorStop(1, '#d7f89900');
  for (const segment of segments) {
    ctx.beginPath();ctx.moveTo(segment[0].x, plotBottom);segment.forEach(point => ctx.lineTo(point.x, point.y));ctx.lineTo(segment.at(-1).x, plotBottom);ctx.closePath();ctx.fillStyle = gradient;ctx.fill();
    ctx.beginPath();segment.forEach((point, i) => i ? ctx.lineTo(point.x, point.y) : ctx.moveTo(point.x, point.y));ctx.strokeStyle = '#d7f899';ctx.lineWidth = pair ? 1.4 : 1.8;ctx.stroke();
  }
  const last = points.at(-1);
  ctx.beginPath();ctx.arc(x(last.time), y(values.at(-1)), 2.5, 0, Math.PI * 2);ctx.fillStyle = '#d7f899';ctx.fill();
  return { points, values, x, y, width };
}

function renderDetail() {
  const symbol = state.selected, quote = state.quotes[symbol], series = seriesFor(symbol);
  $('detail-symbol').textContent = shortSymbol(symbol);
  $('detail-name').textContent = stockName(symbol);
  $('detail-price').textContent = price(quote?.price, symbol);
  $('detail-currency').textContent = quote?.currency || (marketOf(symbol) === 'HK' ? 'HKD' : 'CNY');
  $('detail-change').textContent = quote ? `${signed(quote.change, marketOf(symbol) === 'HK' ? 3 : 2)}  (${signed(quote.pct)}%)` : '等待行情';
  $('detail-change').className = 'detail-change ' + colorClass(quote?.pct);
  const health = quoteHealth(quote);
  $('detail-session').textContent = health.label;
  $('detail-session').className = 'muted-badge ' + (health.usable ? 'live' : '');
  $('detail-time').textContent = `行情时间 ${quote?.timestamp ? dateText(dateKey(quote.timestamp)) + ' ' + timeText(quote.timestamp) : '—'}`;
  $('chart-date').textContent = dateText(series.date);
  $('chart-caption').textContent = series.points.length ? series.sampled ? '分钟接口不可用 · 页面采样' : `${series.points.length} 个分钟点 · 昨收基准` : '分钟数据暂不可用';
  $('chart-empty').hidden = series.points.length > 0;
  $('chart-empty').textContent = quote ? '暂无分时数据，已保留最新价格' : '正在加载真实行情…';
  $('quote-metrics').innerHTML = [['昨收', price(quote?.prevClose, symbol)], ['今开', price(quote?.open, symbol)], ['最高', price(quote?.high, symbol)], ['最低', price(quote?.low, symbol)], ['成交量', quote ? amountText(quote.volume) + ' 股' : '—'], ['成交额', quote ? amountText(quote.amount) + (marketOf(symbol) === 'HK' ? ' 港元' : ' 元') : '—']].map(([name, value]) => `<div class="quote-metric"><small>${name}</small><strong>${value}</strong></div>`).join('');
  detailPlot = chart($('detail-chart'), series.points, { previous: quote?.prevClose || series.points[0]?.price || 1, pct: state.chart === 'pct', market: marketOf(symbol) });
  $('chart-tooltip').hidden = true;
}

function conditionLabel(pair) {
  return `${pair.mode === 'above' ? 'A 领先 B' : pair.mode === 'below' ? 'B 领先 A' : '|A − B|'} ≥ ${pair.threshold} pp`;
}

function renderPairs() {
  $('pairs').innerHTML = state.pairs.map(pair => {
    const current = pairValue(pair, state.quotes);
    const direction = current.value === null ? '等待行情' : Math.abs(current.value) < .0001 ? '涨跌幅相同' : current.value > 0 ? 'A 相对领先' : 'B 相对领先';
    return `<article class="pair-card"><div class="pair-top"><div class="pair-names"><span class="slot">A</span><span>${esc(stockName(pair.a))}</span><span class="pair-minus">−</span><span class="slot b">B</span><span>${esc(stockName(pair.b))}</span></div><div class="pair-tools"><button class="text-button" data-edit="${esc(pair.id)}" title="修改股票和阈值">设置</button><button class="text-button" data-delete-pair="${esc(pair.id)}" aria-label="删除该对照">×</button></div></div><div class="pair-spread"><span class="spread-value">${signed(current.value)}</span><span class="spread-unit">百分点 <span>/ pp</span></span><span class="pair-direction">${direction}</span></div><div class="pair-status ${current.usable ? 'ready' : ''}" data-pair-status="${esc(pair.id)}">${esc(current.reason)}</div><canvas class="pair-chart" id="pair-chart-${esc(pair.id)}" aria-label="两只证券同一分钟涨跌幅差走势"></canvas><div class="pair-chart-label" id="pair-caption-${esc(pair.id)}">同一分钟对齐 · 不同交易日不计算</div><div class="pair-settings"><span>${conditionLabel(pair)} · 冷却 ${pair.cooldown}s</span><label class="toggle"><span>${pair.enabled ? '监听中' : '开启监听'}</span><input type="checkbox" data-enable="${esc(pair.id)}" ${pair.enabled ? 'checked' : ''} aria-label="开启或关闭该对照监听"></label></div></article>`;
  }).join('') || '<div class="empty-state">创建一组对照，观察两只证券的涨跌幅差。</div>';
  state.pairs.forEach(pair => {
    const points = comparisonPoints(seriesFor(pair.a), seriesFor(pair.b), state.quotes);
    chart($('pair-chart-' + pair.id), points, { pair: true, threshold: pair.threshold, market: marketOf(pair.a) === 'HK' || marketOf(pair.b) === 'HK' ? 'HK' : 'SH' });
    $('pair-caption-' + pair.id).textContent = points.length ? `同一分钟对齐 · ${points.length} 个共同数据点 · 虚线为阈值` : '暂无同日、同一分钟的共同数据点';
  });
}

function renderAlerts() {
  $('alert-count').textContent = state.alerts.length;
  $('alerts').innerHTML = state.alerts.length ? state.alerts.map(log => `<div class="alert-entry"><div class="alert-entry-header"><span>${dateText(dateKey(log.time)).slice(5)} ${timeText(log.time)}</span><strong>${signed(log.value)} pp</strong></div><p>${esc(log.message)}</p></div>`).join('') : `<div class="empty-state">${icon('bell')}<strong>静待你的信号</strong>开启对照监听，满足条件时<br>将在这里留下提醒。</div>`;
}

function render() { renderWatchlist();renderOverview();renderDetail();renderPairs();renderAlerts(); }

function runAlerts() {
  if (state.paused) return;
  for (const pair of state.pairs) {
    const result = checkAlert(pair, state.quotes, state.alertRuntime[pair.id]);
    state.alertRuntime[pair.id] = result.runtime;
    if (!result.trigger) continue;
    const message = `${stockName(pair.a)} − ${stockName(pair.b)}：${signed(result.current.value)} 个百分点，满足 ${conditionLabel(pair)}。`;
    state.alerts.unshift({ time: Date.now(), value: result.current.value, message });
    state.alerts = state.alerts.slice(0, 60);
    toast(message, 'alert');
    if ('Notification' in window && Notification.permission === 'granted') {
      try { new Notification('Market Watch · 涨跌幅差提醒', { body: message, tag: 'market-watch-' + pair.id, icon: new URL('favicon.svg', location.href).href }); } catch { /* In-page reminders still work without desktop support. */ }
    }
    if (state.sound && audioContext?.state === 'running') {
      const oscillator = audioContext.createOscillator(), gain = audioContext.createGain();
      oscillator.connect(gain);gain.connect(audioContext.destination);oscillator.frequency.value = 740;
      gain.gain.setValueAtTime(.1, audioContext.currentTime);gain.gain.exponentialRampToValueAtTime(.001, audioContext.currentTime + .35);
      oscillator.start();oscillator.stop(audioContext.currentTime + .4);
    }
    persist();
  }
}

async function unlockAudio() {
  if (!state.sound) return;
  try {
    audioContext ||= new (window.AudioContext || window.webkitAudioContext)();
    await audioContext.resume();
  } catch { toast('当前浏览器无法播放声音，页面提醒仍可使用。', 'error'); }
}

async function ensureStocks(inputs) {
  const symbols = [...new Set(inputs.map(normalizeSymbol))];
  const missing = symbols.filter(symbol => !state.stocks.some(stock => stock.symbol === symbol));
  if (missing.length + state.stocks.length > 40) throw new Error('最多支持 40 个自选标的，请先移除一些股票');
  if (!missing.length) return { symbols, added: [] };
  const { quotes } = await quotesRequest(missing);
  const absent = missing.filter(symbol => !quotes[symbol]);
  if (absent.length) throw new Error('找不到证券：' + absent.join('、') + '。请检查市场和代码。');
  return { symbols, added: missing.map(symbol => ({ symbol, name: quotes[symbol].name })) };
}

function openStockDialog() { $('stock-error').textContent = ''; $('stock-input').value = ''; $('stock-dialog').showModal();$('stock-input').focus(); }
function openPairDialog(pair = null, selected = null) {
  state.editPair = pair?.id || null;
  const values = pair || { ...defaultPair(), a: selected || state.selected, b: state.stocks.find(stock => stock.symbol !== (selected || state.selected))?.symbol || '' };
  $('pair-dialog-title').textContent = pair ? '设置涨跌幅对照' : '创建涨跌幅对照';
  $('pair-a').value = values.a;$('pair-b').value = values.b;$('pair-mode').value = values.mode;
  $('pair-threshold').value = values.threshold;$('pair-cooldown').value = values.cooldown;$('pair-enabled').checked = values.enabled;
  $('pair-error').textContent = '';$('pair-dialog').showModal();
}

$('add-stock').addEventListener('click', openStockDialog);
$('add-stock-side').addEventListener('click', openStockDialog);
document.querySelectorAll('[data-close]').forEach(button => button.addEventListener('click', () => $(button.dataset.close).close()));
$('stock-form').addEventListener('submit', async event => {
  event.preventDefault();const button = event.submitter;button.disabled = true;$('stock-error').textContent = '';
  try {
    const inputs = $('stock-input').value.trim().split(/[\s,，;；]+/).filter(Boolean);
    if (!inputs.length) throw new Error('请输入至少一个股票代码');
    const { symbols, added } = await ensureStocks(inputs);
    state.stocks.push(...added);state.selected = symbols[0];persist();render();$('stock-dialog').close();
    toast(added.length ? `已添加 ${added.length} 只证券，正在加载行情。` : '该证券已在自选中，已切换到分时图。');
    state.nextRefresh = Date.now();await refresh();
  } catch (error) { $('stock-error').textContent = error.message; }
  finally { button.disabled = false; }
});
$('add-pair').addEventListener('click', () => openPairDialog());
$('choose-pair').addEventListener('click', () => openPairDialog(null, state.selected));
$('pair-form').addEventListener('submit', async event => {
  event.preventDefault();const button = event.submitter;button.disabled = true;$('pair-error').textContent = '';
  try {
    const a = normalizeSymbol($('pair-a').value), b = normalizeSymbol($('pair-b').value);
    if (a === b) throw new Error('对照的两只证券不能相同');
    if (!state.editPair && state.pairs.length >= 12) throw new Error('最多支持 12 组对照');
    const mode = $('pair-mode').value, threshold = Number($('pair-threshold').value), cooldown = Number($('pair-cooldown').value);
    if (!Number.isFinite(threshold) || threshold < .01 || threshold > 1000 || !Number.isInteger(cooldown) || cooldown < 0 || cooldown > 86400) throw new Error('请输入有效的阈值和冷却时间');
    if (state.pairs.some(pair => pair.id !== state.editPair && pair.a === a && pair.b === b)) throw new Error('该方向的对照已存在，请修改已有对照的设置');
    const { added } = await ensureStocks([a, b]);
    const pair = { id: state.editPair || crypto.randomUUID(), a, b, threshold, mode, cooldown, enabled: $('pair-enabled').checked };
    state.stocks.push(...added);
    const index = state.pairs.findIndex(item => item.id === pair.id);
    if (index < 0) state.pairs.push(pair);else state.pairs[index] = pair;
    delete state.alertRuntime[pair.id];persist();$('pair-dialog').close();await unlockAudio();runAlerts();render();
    toast('对照已保存' + (added.length ? `，并自动加入 ${added.length} 只股票。` : '。'));
    state.nextRefresh = Date.now();await refresh();
  } catch (error) { $('pair-error').textContent = error.message; }
  finally { button.disabled = false; }
});
$('watchlist').addEventListener('click', event => {
  const remove = event.target.closest('[data-remove]');
  if (remove) {
    const symbol = remove.dataset.remove;
    const references = state.pairs.filter(pair => pair.a === symbol || pair.b === symbol);
    if (references.length) { toast('该股票正在用于对照，请先删除或修改相关对照。', 'error');return; }
    state.stocks = state.stocks.filter(stock => stock.symbol !== symbol);delete state.quotes[symbol];delete state.minutes[symbol];delete state.samples[symbol];
    if (state.selected === symbol) state.selected = state.stocks[0].symbol;
    persist();render();return;
  }
  const row = event.target.closest('[data-select]');
  if (row) { state.selected = row.dataset.select;persist();render(); }
});
$('watchlist').addEventListener('keydown', event => { if (event.target.matches('[data-select]') && ['Enter', ' '].includes(event.key)) { event.preventDefault();event.target.click(); } });
$('filter').addEventListener('input', renderWatchlist);
document.querySelectorAll('[data-market]').forEach(button => button.addEventListener('click', () => { state.filter = button.dataset.market;document.querySelectorAll('[data-market]').forEach(item => item.classList.toggle('active', item === button));renderWatchlist(); }));
document.querySelectorAll('[data-chart]').forEach(button => button.addEventListener('click', () => { state.chart = button.dataset.chart;document.querySelectorAll('[data-chart]').forEach(item => item.classList.toggle('active', item === button));renderDetail(); }));
$('pairs').addEventListener('click', event => {
  const edit = event.target.closest('[data-edit]'), remove = event.target.closest('[data-delete-pair]');
  if (edit) openPairDialog(state.pairs.find(pair => pair.id === edit.dataset.edit));
  if (remove) { state.pairs = state.pairs.filter(pair => pair.id !== remove.dataset.deletePair);delete state.alertRuntime[remove.dataset.deletePair];persist();renderPairs(); }
});
$('pairs').addEventListener('change', async event => {
  if (!event.target.matches('[data-enable]')) return;
  const pair = state.pairs.find(pair => pair.id === event.target.dataset.enable);pair.enabled = event.target.checked;
  delete state.alertRuntime[pair.id];persist();await unlockAudio();runAlerts();renderPairs();renderAlerts();
});
$('clear-alerts').addEventListener('click', () => { state.alerts = [];persist();renderAlerts(); });
$('sound').checked = state.sound;
$('sound').addEventListener('change', async event => { state.sound = event.target.checked;persist();await unlockAudio(); });
$('notifications').addEventListener('click', async () => {
  if (!('Notification' in window)) { toast('当前浏览器不支持桌面通知，可使用页面提醒。', 'error');return; }
  try {
    const permission = await Notification.requestPermission();
    toast(permission === 'granted' ? '桌面通知已开启，请在对照卡片开启监听。' : '通知未获授权，可继续使用页面提醒。');
    $('notifications').title = permission === 'granted' ? '桌面通知已开启' : '开启桌面通知';
  } catch { toast('桌面通知不可用，可使用页面提醒。', 'error'); }
});
$('refresh').addEventListener('click', () => { state.nextRefresh = Date.now();refresh(); });
$('pause').addEventListener('click', () => {
  state.paused = !state.paused;
  $('pause').innerHTML = icon(state.paused ? 'play' : 'pause');
  $('pause').title = state.paused ? '恢复自动刷新' : '暂停自动刷新';$('pause').setAttribute('aria-label', $('pause').title);
  if (state.paused) setConnection('自动刷新已暂停', 'warning');else {state.nextRefresh = Date.now();refresh();}
});
$('detail-chart').addEventListener('pointermove', event => {
  if (!detailPlot) return;
  const box = $('detail-chart').getBoundingClientRect(), cursor = event.clientX - box.left;
  const index = detailPlot.points.reduce((closest, point, i) => Math.abs(detailPlot.x(point.time) - cursor) < Math.abs(detailPlot.x(detailPlot.points[closest].time) - cursor) ? i : closest, 0);
  const point = detailPlot.points[index], quote = state.quotes[state.selected];
  const tooltip = $('chart-tooltip');
  tooltip.innerHTML = `${timeText(point.time).slice(0, 5)}<br><strong>${price(point.price, state.selected)} ${quote?.currency || ''}</strong><br>${quote ? signed((point.price / quote.prevClose - 1) * 100) + '%' : ''}`;
  tooltip.hidden = false;tooltip.style.left = Math.min(Math.max(0, detailPlot.x(point.time) + 10), box.width - 120) + 'px';tooltip.style.top = '18px';
});
$('detail-chart').addEventListener('pointerleave', () => { $('chart-tooltip').hidden = true; });
let resizeTimer;
new ResizeObserver(() => { clearTimeout(resizeTimer);resizeTimer = setTimeout(() => { renderDetail();renderPairs(); }, 100); }).observe(document.querySelector('.desk'));
document.addEventListener('visibilitychange', () => { if (!document.hidden && !state.paused) { state.nextRefresh = Date.now();refresh(); } });
window.addEventListener('online', () => { if (!state.paused) refresh(); });
window.addEventListener('offline', () => setConnection('网络已断开', 'error'));
setInterval(() => {
  const now = Date.now();
  $('clock').textContent = `${new Date(now).toLocaleDateString('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', weekday: 'short' })} · ${timeText(now)}`;
  $('countdown').textContent = state.paused ? '暂停' : state.inFlight ? '更新' : `${Math.max(0, Math.ceil((state.nextRefresh - now) / 1000))}s`;
  if (!state.paused && !state.inFlight && now >= state.nextRefresh) refresh();
  const health = quoteHealth(state.quotes[state.selected]);
  $('detail-session').textContent = health.label;$('detail-session').className = 'muted-badge ' + (health.usable ? 'live' : '');
  for (const pair of state.pairs) {
    const node = document.querySelector(`[data-pair-status="${CSS.escape(pair.id)}"]`), current = pairValue(pair, state.quotes, now);
    if (node) {node.textContent = state.paused ? '自动刷新已暂停 · 暂不触发提醒' : current.reason;node.classList.toggle('ready', current.usable && !state.paused);}
  }
}, 1000);
render();refresh();
