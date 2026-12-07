const ASSETS = [
  {asset:'BTC', term:'bitcoin', name:'Bitcoin'},
  {asset:'ETH', term:'ethereum', name:'Ethereum'},
  {asset:'SOL', term:'solana', name:'Solana'}
];

async function defaultGet(url, headers, timeoutMs) {
  const response = await fetch(url, {headers, signal:AbortSignal.timeout(timeoutMs)});
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

function arrayField(value) {
  if (Array.isArray(value)) return value;
  try { return JSON.parse(value || '[]'); } catch { return []; }
}

function ruleFromMarket(asset, market, event) {
  const question = String(market.question || '');
  const thresholdMatch = question.match(/above\s+\$([\d,.]+)/i);
  if (!thresholdMatch) return null;
  const threshold = thresholdMatch[1].replace(/,/g, '');
  const description = String(market.description || event.description || '');
  const pairMatch = description.match(/\b(BTC|ETH|SOL)\/USDT\b/i);
  const source = market.resolutionSource || event.resolutionSource || '官方规则页';
  return {
    underlying:pairMatch ? pairMatch[0].toUpperCase() : `${asset}/USDT`,
    operator:'>', threshold,
    window:`${market.endDate || event.endDate} 对应的官方结算时点`, timezone:'ET（官方规则）',
    settlement_index:`Binance ${pairMatch ? pairMatch[0].toUpperCase() : `${asset}/USDT`}`,
    sampling:/1 minute candle/i.test(description) ? '指定时点的 Binance 1 分钟 K 线最终 Close' : '以官方规则页为准（未完全结构化）',
    cancellation_void_tie:'官方字段未单列取消/作废/平局口径；因此只展示单源盘口，不参与跨平台价差',
    source
  };
}

function chineseTitle(asset, question) {
  const match = String(question).match(/above\s+\$([\d,.]+)\s+on\s+(.+)\?/i);
  const months = {January:'1 月',February:'2 月',March:'3 月',April:'4 月',May:'5 月',June:'6 月',July:'7 月',August:'8 月',September:'9 月',October:'10 月',November:'11 月',December:'12 月'};
  const date = match?.[2].replace(/^(\w+)\s+(\d+)$/,(_,month,day) => `${months[month] || month} ${day} 日`);
  return match ? `${asset} 在 ${date}的价格是否高于 ${match[1]} 美元？` : `${asset} · ${question}`;
}

function marketCandidate(assetInfo, event, market, now) {
  if (!event?.active || event.closed || !market?.active || market.closed || !market.acceptingOrders || !market.enableOrderBook) return null;
  const end = new Date(market.endDate || event.endDate);
  if (!Number.isFinite(end.getTime()) || end <= now) return null;
  if (!String(market.question || '').toLowerCase().includes(assetInfo.name.toLowerCase())) return null;
  const outcomes = arrayField(market.outcomes);
  const tokens = arrayField(market.clobTokenIds);
  const yesIndex = outcomes.findIndex(value => String(value).toLowerCase() === 'yes');
  if (yesIndex < 0 || !tokens[yesIndex]) return null;
  const rule = ruleFromMarket(assetInfo.asset, market, event);
  if (!rule) return null;
  const bestAsk = Number(market.bestAsk);
  return {event, market, end, yesToken:String(tokens[yesIndex]), rule,
    askDistance:Number.isFinite(bestAsk) ? Math.abs(bestAsk - 0.5) : 10,
    liquidity:Number(market.liquidity || 0)};
}

function chooseCandidate(assetInfo, data, now) {
  const rows = [];
  for (const event of data?.events || []) for (const market of event.markets || []) {
    const row = marketCandidate(assetInfo, event, market, now);
    if (row) rows.push(row);
  }
  rows.sort((a,b) => a.end - b.end || a.askDistance - b.askDistance || b.liquidity - a.liquidity);
  return rows[0] || null;
}

export function liveGroupFromCandidate(assetInfo, selected) {
  const {event,market,yesToken,rule,end} = selected;
  const sourceUrl = `https://polymarket.com/event/${encodeURIComponent(event.slug)}`;
  const fingerprint = [rule.underlying,rule.operator,rule.threshold,rule.window,rule.timezone,rule.settlement_index,rule.sampling,rule.cancellation_void_tie].join('|');
  const polymarket = {
    platform:'polymarket', market_id:String(market.id), outcome_token_id:yesToken,
    title_zh:chineseTitle(assetInfo.asset, market.question), rule_source_url:sourceUrl,
    source_kind:'official', review_status:'official_source_partial_review',
    reviewed_rule_version:`gamma-${market.updatedAt || market.id}`, rule_fingerprint:fingerprint, rule_details:rule
  };
  const placeholder = (platform, message) => ({
    platform, market_id:'', title_zh:message, rule_source_url:'', source_kind:'unavailable',
    review_status:'not_available', reviewed_rule_version:'未接入', rule_fingerprint:'',
    rule_details:{underlying:'—',operator:'—',threshold:'—',window:'—',timezone:'—',settlement_index:'—',sampling:'—',cancellation_void_tie:message}
  });
  return {
    group_id:`live-${assetInfo.asset.toLowerCase()}-${market.id}`, asset:assetInfo.asset,
    title_zh:polymarket.title_zh, observation_end:end.toISOString(), rules_valid_until:end.toISOString(),
    comparison_note:'Polymarket 公开只读实时盘口；Predict.fun 未配置时只展示单源，不做跨平台价差',
    markets:[polymarket, placeholder('predict_fun','服务端未配置 Predict.fun API key')]
  };
}

export class PolymarketLiveDiscovery {
  constructor(httpGet = defaultGet, timeoutMs = 5000) { this.httpGet=httpGet; this.timeoutMs=timeoutMs; }
  async discover(now = new Date()) {
    const settled = await Promise.allSettled(ASSETS.map(async assetInfo => {
      const params = new URLSearchParams({q:assetInfo.term,events_status:'active',limit_per_type:'20',keep_closed_markets:'0',search_profiles:'false'});
      const data = await this.httpGet(`https://gamma-api.polymarket.com/public-search?${params}`, {}, this.timeoutMs);
      const selected = chooseCandidate(assetInfo, data, now);
      if (!selected) throw new Error('没有找到开放且可结构化的 YES/NO 价格阈值市场');
      return liveGroupFromCandidate(assetInfo, selected);
    }));
    return settled.map((result,index) => result.status === 'fulfilled'
      ? {asset:ASSETS[index].asset,group:result.value,error:null}
      : {asset:ASSETS[index].asset,group:null,error:`${result.reason?.message || '发现失败'}`});
  }
}

export {ASSETS};
