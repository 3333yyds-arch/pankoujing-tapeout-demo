const enabled = name => ['1', 'true', 'yes', 'on'].includes(String(process.env[name] || 'false').toLowerCase());
const nowIso = () => new Date().toISOString();

export function unavailable(platform, marketId, status, message) {
  return {platform, market_id: marketId || '', mode: 'live', yes_ask: null, quantity: null,
    currency: '', unit: '', source_time: null, fetched_at: nowIso(), status,
    display_allowed: false, market_state: 'open', message};
}

async function defaultGet(url, headers, timeoutMs) {
  const response = await fetch(url, {headers, signal: AbortSignal.timeout(timeoutMs)});
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

function timestamp(value) {
  if (value == null || value === '') return null;
  let numeric = Number(value);
  if (!Number.isFinite(numeric)) return null;
  if (numeric < 1e11) numeric *= 1000;
  return new Date(numeric).toISOString();
}

export class BaseAdapter {
  constructor(platform, allowEnv, httpGet = defaultGet, timeoutMs = 2500) {
    this.platform = platform; this.allowEnv = allowEnv; this.httpGet = httpGet; this.timeoutMs = timeoutMs;
  }
  authorizationError() {
    if (!enabled('PRODUCTION_DATA_ALLOWED') || !enabled(this.allowEnv)) return '生产数据展示授权未启用';
    return null;
  }
  async fetch(market) {
    const error = this.authorizationError();
    if (error) return unavailable(this.platform, market.market_id, 'permission_disabled', error);
    try { return await this.fetchAuthorized(market); }
    catch (error) { return unavailable(this.platform, market.market_id, 'source_error', `来源失败：${error.name || 'Error'}`); }
  }
}

export class PolymarketAdapter extends BaseAdapter {
  constructor(httpGet = defaultGet) { super('polymarket', 'POLYMARKET_DATA_ALLOWED', httpGet); }
  authorizationError() {
    if (enabled('POLYMARKET_PUBLIC_DATA_DISABLED')) return 'Polymarket 公开只读数据已由运行环境停用';
    return null;
  }
  async fetchAuthorized(market) {
    if (!market.outcome_token_id) return unavailable(this.platform, market.market_id, 'not_configured', '未配置 YES outcome token');
    const url = `https://clob.polymarket.com/book?token_id=${encodeURIComponent(market.outcome_token_id)}`;
    const data = await this.httpGet(url, {}, this.timeoutMs);
    const asks = data.asks || [];
    if (!asks.length) return unavailable(this.platform, market.market_id, 'empty_book', 'YES 卖盘为空');
    const best = asks.reduce((a, b) => decimalCompare(a.price, b.price) <= 0 ? a : b);
    return quote(this.platform, market.market_id, best.price, best.size, 'USDC', timestamp(data.timestamp));
  }
}

export class PredictFunAdapter extends BaseAdapter {
  constructor(httpGet = defaultGet) { super('predict_fun', 'PREDICT_FUN_DATA_ALLOWED', httpGet); }
  authorizationError() {
    if (enabled('PREDICT_FUN_DATA_DISABLED')) return 'Predict.fun 数据已由运行环境停用';
    return !String(process.env.PREDICT_FUN_API_KEY || '').trim() ? '服务端未配置 Predict.fun API key' : null;
  }
  async fetchAuthorized(market) {
    if (!market.market_id) return unavailable(this.platform, '', 'not_configured', '未配置 market ID');
    const url = `https://api.predict.fun/v1/markets/${encodeURIComponent(market.market_id)}/orderbook`;
    const data = await this.httpGet(url, {'x-api-key': process.env.PREDICT_FUN_API_KEY}, this.timeoutMs);
    const body = data.data || {}; const asks = body.asks || [];
    if (!asks.length) return unavailable(this.platform, market.market_id, 'empty_book', 'YES 卖盘为空');
    const rows = asks.map(row => Array.isArray(row) ? [row[0], row[1] ?? null] : [row.price, row.size ?? null]);
    const best = rows.reduce((a, b) => decimalCompare(a[0], b[0]) <= 0 ? a : b);
    return quote(this.platform, market.market_id, best[0], best[1], 'USDT', timestamp(body.updateTimestampMs));
  }
}

function quote(platform, marketId, price, quantity, currency, sourceTime) {
  return {platform, market_id: marketId, mode: 'live', yes_ask: normalizeDecimal(price),
    quantity: quantity == null ? null : normalizeDecimal(quantity), currency, unit: 'contract', source_time: sourceTime,
    fetched_at: nowIso(), status: 'ok', display_allowed: true, market_state: 'open', message: ''};
}

export function normalizeDecimal(value) {
  const raw = String(value).trim();
  if (!/^-?\d+(\.\d+)?$/.test(raw)) throw new Error('invalid decimal');
  return raw.replace(/^(-?)0+(?=\d)/, '$1').replace(/\.0+$/, '').replace(/(\.\d*?)0+$/, '$1') || '0';
}
function parts(value) { const [whole, fraction = ''] = normalizeDecimal(value).split('.'); return {whole, fraction}; }
function scaled(value, scale) { const p = parts(value); const sign = p.whole.startsWith('-') ? -1n : 1n; const whole = p.whole.replace('-', ''); return sign * BigInt((whole || '0') + p.fraction.padEnd(scale, '0')); }
function decimalCompare(a, b) { const scale = Math.max(parts(a).fraction.length, parts(b).fraction.length); const x = scaled(a, scale), y = scaled(b, scale); return x < y ? -1 : x > y ? 1 : 0; }
export function fixedSub(a, b) {
  const scale = Math.max(parts(a).fraction.length, parts(b).fraction.length); let value = scaled(a, scale) - scaled(b, scale);
  const sign = value < 0n ? '-' : ''; if (value < 0n) value = -value;
  const digits = value.toString().padStart(scale + 1, '0');
  return normalizeDecimal(scale ? `${sign}${digits.slice(0, -scale)}.${digits.slice(-scale)}` : `${sign}${digits}`);
}
