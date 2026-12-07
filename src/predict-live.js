import {ASSETS, liveGroupFromCandidate} from './polymarket-live.js';

async function defaultGet(url, headers, timeoutMs) {
  const response = await fetch(url, {headers, signal:AbortSignal.timeout(timeoutMs)});
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

function arrayField(value) {
  if (Array.isArray(value)) return value;
  try { return JSON.parse(value || '[]'); } catch { return []; }
}

function normalizeRule(asset, market) {
  const question = String(market.question || '');
  const description = String(market.description || '');
  const reach = question.match(/reach\s+\$([\d,.]+)/i);
  const dip = question.match(/dip\s+to\s+\$([\d,.]+)/i);
  const above = question.match(/above\s+\$([\d,.]+)/i);
  const match = reach || dip || above;
  if (!match) return null;
  const pair = description.match(/\b(BTC|ETH|SOL)\/USDT\b/i)?.[0]?.toUpperCase() || `${asset}/USDT`;
  const operator = dip ? '<=' : reach ? '>=' : '>';
  const sampling = /final\s+"High"/i.test(description) ? '观察期内任一 Binance 1 分钟 K 线最终 High'
    : /final\s+"Low"/i.test(description) ? '观察期内任一 Binance 1 分钟 K 线最终 Low'
    : /final\s+"Close"/i.test(description) ? '指定时点 Binance 1 分钟 K 线最终 Close'
    : '以官方规则页为准（未完全结构化）';
  return {underlying:pair,operator,threshold:match[1].replace(/,/g,''),
    window:`截至 ${market.endDate} 的官方观察区间`,timezone:'ET（官方规则）',settlement_index:`Binance ${pair}`,
    sampling,cancellation_void_tie:'Predict.fun 通过相同 Polymarket conditionId 绑定结算；未单列作废条款',
    source:market.resolutionSource || 'Polymarket 官方规则'};
}

function yesOutcome(market) {
  return (market.outcomes || []).find(outcome => String(outcome.name).toLowerCase() === 'yes');
}

function conditionIds(market) {
  return arrayField(market.polymarketConditionIds).filter(Boolean).map(String);
}

function chineseTitle(asset, question) {
  const months={January:'1 月',February:'2 月',March:'3 月',April:'4 月',May:'5 月',June:'6 月',July:'7 月',August:'8 月',September:'9 月',October:'10 月',November:'11 月',December:'12 月'};
  const reach = String(question).match(/reach\s+\$([\d,.]+)\s+(by|in)\s+(.+)\?/i);
  const dip = String(question).match(/dip\s+to\s+\$([\d,.]+)\s+(by|in)\s+(.+)\?/i);
  const label = match => (months[match[3]] || match[3]) + (match[2].toLowerCase() === 'in' ? '内' : '前');
  if (reach) return `${asset} 是否在 ${label(reach)}触及 ${reach[1]} 美元？`;
  if (dip) return `${asset} 是否在 ${label(dip)}跌至 ${dip[1]} 美元？`;
  return `${asset} · ${question}`;
}

export class PredictFunLiveDiscovery {
  constructor(apiKey = String(process.env.PREDICT_FUN_API_KEY || '').trim(), httpGet = defaultGet, timeoutMs = 5000) {
    this.apiKey=apiKey; this.httpGet=httpGet; this.timeoutMs=timeoutMs;
  }
  async discover(now = new Date()) {
    if (!this.apiKey) return ASSETS.map(item => ({asset:item.asset,group:null,error:'服务端未配置 Predict.fun API key'}));
    const settled = await Promise.allSettled(ASSETS.map(item => this.discoverAsset(item,now)));
    return settled.map((result,index) => result.status === 'fulfilled'
      ? {asset:ASSETS[index].asset,group:result.value,error:null}
      : {asset:ASSETS[index].asset,group:null,error:result.reason?.message || 'Predict.fun 发现失败'});
  }
  async discoverAsset(assetInfo, now) {
    const params = new URLSearchParams({query:assetInfo.name,includeResolved:'false',limit:'50',includeStats:'true'});
    const search = await this.httpGet(`https://api.predict.fun/v1/search?${params}`, {'x-api-key':this.apiKey}, this.timeoutMs);
    const candidates = (search?.data?.markets || []).filter(market => {
      const text = `${market.title || ''} ${market.question || ''}`.toLowerCase();
      return market.tradingStatus === 'OPEN' && market.status === 'REGISTERED' && market.isVisible !== false
        && text.includes(assetInfo.name.toLowerCase()) && conditionIds(market).length && yesOutcome(market)?.bestAsk?.price != null;
    }).sort((a,b) => Math.abs(Number(yesOutcome(a).bestAsk.price)-0.5) - Math.abs(Number(yesOutcome(b).bestAsk.price)-0.5));
    for (const predictMarket of candidates.slice(0,12)) {
      for (const conditionId of conditionIds(predictMarket)) {
        const gamma = await this.httpGet(`https://gamma-api.polymarket.com/markets?condition_ids=${encodeURIComponent(conditionId)}`, {}, this.timeoutMs);
        const poly = (gamma || []).find(market => market.active && !market.closed && market.acceptingOrders && market.enableOrderBook && new Date(market.endDate) > now);
        if (!poly) continue;
        const outcomes = arrayField(poly.outcomes); const tokens = arrayField(poly.clobTokenIds);
        const yesIndex = outcomes.findIndex(value => String(value).toLowerCase() === 'yes');
        const event = poly.events?.[0] || {slug:poly.slug,endDate:poly.endDate,active:true,closed:false};
        const rule = normalizeRule(assetInfo.asset, poly);
        if (yesIndex < 0 || !tokens[yesIndex] || !rule) continue;
        const selected = {event,market:poly,end:new Date(poly.endDate),yesToken:String(tokens[yesIndex]),rule,askDistance:0,liquidity:Number(poly.liquidity || 0)};
        const group = liveGroupFromCandidate(assetInfo,selected);
        group.title_zh = chineseTitle(assetInfo.asset,poly.question);
        group.comparison_note = 'Polymarket 与 Predict.fun 通过相同 conditionId 绑定；仍需币种、时效和规则字段全部兼容才计算价差';
        const fingerprint = `condition:${conditionId.toLowerCase()}`;
        group.markets[0].title_zh=group.title_zh; group.markets[0].condition_id=conditionId;
        group.markets[0].rule_fingerprint=fingerprint; group.markets[0].review_status='linked_condition_verified';
        group.markets[1]={platform:'predict_fun',market_id:String(predictMarket.id),condition_id:conditionId,
          title_zh:chineseTitle(assetInfo.asset,predictMarket.question),rule_source_url:group.markets[0].rule_source_url,
          source_kind:'official',review_status:'linked_condition_verified',reviewed_rule_version:`predict-${predictMarket.id}`,
          rule_fingerprint:fingerprint,rule_details:{...rule,cancellation_void_tie:'与 Polymarket 相同 conditionId；结算条件继承该市场规则'}};
        group.markets.length=2;
        return group;
      }
    }
    throw new Error('没有找到与开放 Polymarket conditionId 精确绑定的 YES/NO 市场');
  }
}
