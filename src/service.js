import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {PolymarketAdapter, PredictFunAdapter, fixedSub, unavailable} from './adapters.js';
import {ASSETS, PolymarketLiveDiscovery} from './polymarket-live.js';
import {PredictFunLiveDiscovery} from './predict-live.js';
import {evaluateTapeoutCases} from './tapeout.js';

const ROOT = join(fileURLToPath(new URL('..', import.meta.url)));
const readJson = path => JSON.parse(readFileSync(path, 'utf8'));

export class SnapshotService {
  constructor(root = ROOT, adapters = null, discovery = null, predictDiscovery = null) {
    this.root = root; this.catalog = readJson(join(root, 'data', 'rules.v1.json'));
    this.simulation = readJson(join(root, 'data', 'simulation_quotes.json'));
    this.tapeoutEvidence = readJson(join(root, 'data', 'tapeout_evidence.v1.json'));
    this.tapeoutCases = readJson(join(root, 'data', 'tapeout_cases.v1.json'));
    this.adapters = adapters || {polymarket:new PolymarketAdapter(), predict_fun:new PredictFunAdapter()};
    this.discovery = discovery || new PolymarketLiveDiscovery();
    this.predictDiscovery = predictDiscovery || new PredictFunLiveDiscovery();
    this.maxAge = Number(process.env.QUOTE_MAX_AGE_SECONDS || 45); this.ttl = Number(process.env.CACHE_TTL_SECONDS || 10) * 1000;
    this.cache = new Map();
  }
  async snapshot(mode, refresh = false, now = new Date()) {
    if (!['simulation','live'].includes(mode)) throw new Error('mode must be simulation or live');
    const cached = this.cache.get(mode);
    if (cached && !refresh && Date.now() - cached.savedAt < this.ttl) return {...cached.value, cache:'hit'};
    let groups;
    if (mode === 'simulation') {
      const quoteMap = this.simulationQuotes(now);
      groups = this.catalog.groups.map(g => this.buildGroup(g, quoteMap, mode, now));
    } else groups = await this.liveGroups(now);
    groups.sort((a,b) => a.observation_end.localeCompare(b.observation_end));
    const liveStatus=this.liveAvailability();
    const value = {mode, generated_at:now.toISOString(), catalog_version:mode === 'live' ? (liveStatus.platforms.predict_fun.available ? 'polymarket-predict-linked-live-v1' : 'polymarket-public-live-v1') : this.catalog.catalog_version,
      live_availability:liveStatus,
      authorization_notice: mode === 'simulation' ? '自造模拟，不含生产行情' : liveStatus.platforms.predict_fun.available ? 'Polymarket 公开只读 + Predict.fun 服务端 Key' : 'Polymarket 官方公开接口实时只读；Predict.fun 未配置 Key', groups};
    if (mode === 'simulation') value.tapeout_demo = {notice:this.tapeoutCases.notice,evidence:this.tapeoutEvidence,cases:evaluateTapeoutCases(this.tapeoutCases,this.tapeoutEvidence)};
    this.cache.set(mode, {savedAt:Date.now(), value}); return {...value, cache:'miss'};
  }
  liveAvailability() {
    const configured = {polymarket:true,predict_fun:Boolean(String(process.env.PREDICT_FUN_API_KEY || '').trim())};
    const platforms = Object.fromEntries(Object.entries(this.adapters).map(([name,adapter]) => {
      const authorizationError = adapter.authorizationError();
      const reason = authorizationError || (!configured[name] ? '未配置已复核的真实市场 ID' : name === 'polymarket' ? '官方公开市场搜索与订单簿接口（本地只读）' : '可用');
      return [name,{available:!authorizationError && configured[name],authorized:!authorizationError,configured:configured[name],reason}];
    }));
    const enabled = Object.entries(platforms).filter(([,status]) => status.available).map(([name]) => name);
    return {available:enabled.length > 0,enabled_platforms:enabled,reason:enabled.length ? `已开放公开只读源：${enabled.join('、')}` : '暂无可用的获准实时源',platforms};
  }
  simulationQuotes(now) {
    const map = new Map();
    for (const row of this.simulation.quotes) {
      const q = {...row, mode:'simulation', source_time:row.source_time || null,
        fetched_at:new Date(now.getTime() - Number(row.age_seconds || 0) * 1000).toISOString()};
      delete q.age_seconds; map.set(`${q.platform}|${q.market_id}`, q);
    }
    return map;
  }
  async liveQuotes() {
    const entries = this.catalog.groups.flatMap(g => g.markets.map(m => [m, this.adapters[m.platform]]));
    const values = await Promise.all(entries.map(async ([market, adapter]) => {
      try { return [market, await adapter.fetch(market)]; }
      catch (error) { return [market, unavailable(market.platform, market.market_id, 'source_error', `来源隔离失败：${error.name}`)]; }
    }));
    return new Map(values.map(([m,q]) => [`${m.platform}|${m.market_id}`, q]));
  }
  async liveGroups(now) {
    const base = await this.discovery.discover(now);
    const paired = this.liveAvailability().platforms.predict_fun.available ? await this.predictDiscovery.discover(now) : [];
    const pairedByAsset = new Map(paired.filter(item => item.group).map(item => [item.asset,item]));
    const discovered = base.map(item => pairedByAsset.get(item.asset) || item);
    const groups = [];
    for (const item of discovered) {
      if (!item.group) { groups.push(this.liveFailureGroup(item.asset,item.error,now)); continue; }
      const quoteMap = new Map(await Promise.all(item.group.markets.map(async market => {
        const adapter=this.adapters[market.platform]; let result;
        try { result = await adapter.fetch(market); }
        catch (error) { result=unavailable(market.platform,market.market_id,'source_error',`来源隔离失败：${error.name}`); }
        return [`${market.platform}|${market.market_id}`,result];
      })));
      groups.push(this.buildGroup(item.group,quoteMap,'live',now));
    }
    return groups;
  }
  liveFailureGroup(asset,message,now) {
    const unavailableMarket = platform => ({platform,market_id:'',title_zh:'实时数据暂不可用',rule_source_url:'',source_kind:'unavailable',review_status:'not_available',reviewed_rule_version:'未取得',rule_fingerprint:'',rule_details:{underlying:'—',operator:'—',threshold:'—',window:'—',timezone:'—',settlement_index:'—',sampling:'—',cancellation_void_tie:message}});
    const group = {group_id:`live-${asset.toLowerCase()}-error`,asset,title_zh:`${asset} 实时候选获取失败`,observation_end:new Date(now.getTime()+86400000).toISOString(),rules_valid_until:null,comparison_note:message,markets:ASSETS.length ? [unavailableMarket('polymarket'),unavailableMarket('predict_fun')] : []};
    const quoteMap = new Map(group.markets.map(m => [`${m.platform}|`,unavailable(m.platform,'','source_error',m.platform === 'polymarket' ? message : '该平台未接入生产数据')]));
    return this.buildGroup(group,quoteMap,'live',now);
  }
  buildGroup(group, quoteMap, mode, now) {
    const markets = group.markets.map(market => {
      const raw = quoteMap.get(`${market.platform}|${market.market_id}`) || {...unavailable(market.platform, market.market_id, 'missing', '当前没有报价'),mode};
      const quote = {...raw, stale:Math.max(0, now - new Date(raw.fetched_at)) / 1000 > this.maxAge,
        age_seconds:Math.round(Math.max(0, now - new Date(raw.fetched_at)) / 100) / 10};
      return {...market, quote};
    });
    return {...group, markets, comparison:compareGroup(group, markets, mode, now)};
  }
}

export function compareGroup(group, markets, mode, now) {
  const reasons = []; const eligible = []; const rules = new Set(); const currencies = new Set(); const units = new Set();
  if (group.rules_valid_until && now > new Date(group.rules_valid_until)) reasons.push('规则复核有效期已过');
  for (const market of markets) {
    const q = market.quote;
    if (q.mode !== mode) { reasons.push(`${market.platform} 行情模式混合`); continue; }
    if (q.status !== 'ok' || q.yes_ask == null) continue;
    if (!['synthetic_verified','approved','linked_condition_verified'].includes(market.review_status)) { reasons.push(`${market.platform} 规则未复核`); continue; }
    if (!q.display_allowed) { reasons.push(`${market.platform} 行情无展示权限`); continue; }
    if (q.stale) { reasons.push(`${market.platform} 报价已过期，仅作历史展示`); continue; }
    if (q.market_state !== 'open') { reasons.push(`${market.platform} 市场不是开放状态`); continue; }
    eligible.push(market); rules.add(market.rule_fingerprint); currencies.add(q.currency); units.add(q.unit);
  }
  if (rules.size > 1) reasons.push('结算规则指纹不同，不能视为同题');
  if (currencies.size > 1 || units.size > 1) reasons.push('报价币种或单位不兼容');
  if (eligible.length < 2) reasons.push('合规有效报价少于两家');
  const comparable = eligible.length >= 2 && rules.size === 1 && currencies.size === 1 && units.size === 1 && !reasons.some(r => r.includes('有效期'));
  if (!comparable) return {comparable:false, spread:null, spread_cents:null, participants:eligible.map(m=>m.platform), reason:[...new Set(reasons)].join('；') || '没有可比较报价', disclaimer:'不满足比较条件，不计算价差'};
  const prices = eligible.map(m => m.quote.yes_ask).sort((a,b) => Number(a)-Number(b));
  const spread = fixedSub(prices.at(-1), prices[0]); const cents = (Number(spread) * 100).toFixed(2);
  return {comparable:true, spread, spread_cents:cents, participants:eligible.map(m=>m.platform), reason:'规则、模式、时效、币种与单位均兼容', disclaimer:'最高卖一减最低卖一；未计手续费、汇率与滑点，不代表可成交收益'};
}
