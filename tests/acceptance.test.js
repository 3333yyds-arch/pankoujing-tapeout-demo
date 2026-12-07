import test from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {PolymarketAdapter, PredictFunAdapter} from '../src/adapters.js';
import {SnapshotService, compareGroup} from '../src/service.js';
import {PolymarketLiveDiscovery} from '../src/polymarket-live.js';
import {PredictFunLiveDiscovery} from '../src/predict-live.js';
import {evaluateTapeoutCase, normalizeRule, ruleSha256} from '../src/tapeout.js';

const NOW = new Date('2026-12-08T08:00:00Z');
const group = (valid = '2027-01-01T00:00:00Z') => ({rules_valid_until:valid});
function market(platform, price, options = {}) {
  const q = {platform, market_id:`m-${platform}`, mode:options.mode || 'simulation', yes_ask:price,
    quantity:price == null ? null : '10', currency:options.currency || 'USD', unit:options.unit || 'contract',
    source_time:null, fetched_at:new Date(NOW - (options.age || 0) * 1000).toISOString(), status:options.status || 'ok',
    display_allowed:options.allowed ?? true, market_state:options.state || 'open', stale:(options.age || 0) > 45, message:''};
  return {platform, market_id:q.market_id, review_status:options.review || 'synthetic_verified', rule_fingerprint:options.fingerprint || 'same', quote:q};
}
function withEnv(values, fn) {
  const before = Object.fromEntries(Object.keys(values).map(k => [k, process.env[k]]));
  Object.assign(process.env, values);
  return Promise.resolve(fn()).finally(() => { for (const [k,v] of Object.entries(before)) v === undefined ? delete process.env[k] : process.env[k] = v; });
}

test('42¢ 与 46¢ 显示 4¢', () => {
  const result = compareGroup(group(), [market('polymarket','0.42'), market('predict_fun','0.46')], 'simulation', NOW);
  assert.equal(result.comparable, true); assert.equal(result.spread_cents, '4.00');
});

test('不同结算规则不计算', () => {
  const result = compareGroup(group(), [market('polymarket','0.42',{fingerprint:'A'}), market('predict_fun','0.46',{fingerprint:'B'})], 'simulation', NOW);
  assert.equal(result.comparable, false); assert.match(result.reason, /规则指纹不同/);
});

test('双平台报价均有效时计算价差', () => {
  const result = compareGroup(group(), [market('polymarket','0.42'),market('predict_fun','0.46')], 'simulation', NOW);
  assert.equal(result.comparable, true); assert.equal(result.participants.length, 2);
});

for (const [name, rows, pattern] of [
  ['只剩一家',[market('polymarket','0.42'),market('predict_fun',null,{status:'missing'})],/少于两家/],
  ['规则过期',[market('polymarket','0.42'),market('predict_fun','0.46')],/有效期/],
  ['币种不兼容',[market('polymarket','0.42',{currency:'USDC'}),market('predict_fun','0.46',{currency:'USDT'})],/币种/],
  ['报价过期',[market('polymarket','0.42',{age:90}),market('predict_fun','0.46')],/过期/],
  ['市场关闭',[market('polymarket','0.42',{state:'closed'}),market('predict_fun','0.46')],/开放/],
  ['混合实时与模拟',[market('polymarket','0.42'),market('predict_fun','0.46',{mode:'live'})],/模式混合/]
]) test(`${name}不计算`, () => {
  const result = compareGroup(name === '规则过期' ? group('2026-01-01T00:00:00Z') : group(), rows, 'simulation', NOW);
  assert.equal(result.comparable, false); assert.match(result.reason, pattern);
});

test('Polymarket 公开数据被显式停用时不触发采集', async () => {
  let calls = 0;
  await withEnv({POLYMARKET_PUBLIC_DATA_DISABLED:'true'}, async () => {
    const result = await new PolymarketAdapter(async () => { calls++; return {}; }).fetch({market_id:'x',outcome_token_id:'y'});
    assert.equal(result.status, 'permission_disabled');
  });
  assert.equal(calls, 0);
});

test('Predict.fun 缺服务端 key 时不采集', async () => {
  let calls = 0;
  await withEnv({PRODUCTION_DATA_ALLOWED:'true',PREDICT_FUN_DATA_ALLOWED:'true',PREDICT_FUN_API_KEY:''}, async () => {
    const result = await new PredictFunAdapter(async () => { calls++; return {}; }).fetch({market_id:'1'});
    assert.equal(result.status, 'permission_disabled'); assert.match(result.message,/API key/);
  });
  assert.equal(calls, 0);
});

test('Predict.fun 用服务端 key 读取 YES asks 最低价与数量', async () => {
  await withEnv({PREDICT_FUN_API_KEY:'test-only-key',PREDICT_FUN_DATA_DISABLED:'false'}, async () => {
    let seenHeaders;
    const adapter = new PredictFunAdapter(async (_url,headers) => { seenHeaders=headers; return {data:{asks:[[0.46,5],[0.42,12]],updateTimestampMs:1796716800000}}; });
    const result = await adapter.fetch({market_id:'123'});
    assert.equal(result.yes_ask,'0.42'); assert.equal(result.quantity,'12');
    assert.equal(seenHeaders['x-api-key'],'test-only-key');
  });
});

test('相同 conditionId 的两源规则通过后仍因 USDC/USDT 不兼容而不算价差', () => {
  const rows=[market('polymarket','0.42',{review:'linked_condition_verified',fingerprint:'condition:x',currency:'USDC'}),market('predict_fun','0.46',{review:'linked_condition_verified',fingerprint:'condition:x',currency:'USDT'})];
  const result=compareGroup(group(),rows,'simulation',NOW);
  assert.equal(result.comparable,false); assert.match(result.reason,/币种/); assert.deepEqual(result.participants,['polymarket','predict_fun']);
});

test('Polymarket 取 YES asks 的最低价与对应数量', async () => {
  await withEnv({PRODUCTION_DATA_ALLOWED:'true',POLYMARKET_DATA_ALLOWED:'true'}, async () => {
    const adapter = new PolymarketAdapter(async () => ({asks:[{price:'0.46',size:'5'},{price:'0.42',size:'12'}],timestamp:'1796716800'}));
    const result = await adapter.fetch({market_id:'m',outcome_token_id:'yes'});
    assert.equal(result.yes_ask,'0.42'); assert.equal(result.quantity,'12');
  });
});

test('交付的模拟快照满足主验收', async () => {
  const root = join(fileURLToPath(new URL('..', import.meta.url)));
  const snapshot = await new SnapshotService(root).snapshot('simulation', true, NOW);
  const btc = snapshot.groups.find(x => x.group_id === 'sim-btc-100k-close');
  const eth = snapshot.groups.find(x => x.group_id === 'sim-eth-rule-mismatch');
  assert.equal(btc.comparison.comparable, true); assert.equal(btc.comparison.spread_cents,'4.00');
  assert.equal(eth.comparison.comparable, false);
  const sol = snapshot.groups.find(x => x.group_id === 'sim-sol-one-source');
  assert.doesNotMatch(sol.comparison.reason,/行情模式混合/);
  assert.equal(snapshot.live_availability.available,true);
  assert.match(snapshot.live_availability.reason,/polymarket/);
  assert.deepEqual(snapshot.live_availability.enabled_platforms,['polymarket']);
});

test('Polymarket 公开搜索会发现开放市场并绑定 YES token', async () => {
  const calls = [];
  const discovery = new PolymarketLiveDiscovery(async url => {
    calls.push(url);
    const term = new URL(url).searchParams.get('q');
    const names = {bitcoin:['BTC','Bitcoin','50000'],ethereum:['ETH','Ethereum','1500'],solana:['SOL','Solana','60']};
    const [symbol,name,threshold] = names[term];
    return {events:[{id:`e-${symbol}`,slug:`event-${symbol}`,title:`${name} above`,active:true,closed:false,endDate:'2026-12-09T17:00:00Z',markets:[{
      id:`m-${symbol}`,question:`Will the price of ${name} be above $${threshold} on December 9?`,active:true,closed:false,acceptingOrders:true,enableOrderBook:true,endDate:'2026-12-09T17:00:00Z',
      outcomes:'["Yes","No"]',clobTokenIds:`["yes-${symbol}","no-${symbol}"]`,bestAsk:0.45,liquidity:'1000',description:`Binance 1 minute candle for ${symbol}/USDT final Close`,resolutionSource:`https://example.test/${symbol}`
    }]}]};
  });
  const result = await discovery.discover(NOW);
  assert.equal(calls.length,3);
  assert.deepEqual(result.map(x => x.group.markets[0].outcome_token_id),['yes-BTC','yes-ETH','yes-SOL']);
  assert.ok(calls.every(url => url.includes('events_status=active')));
});

test('Predict.fun conditionId 配对后严格只保留两个平台卡片', async () => {
  const discovery = new PredictFunLiveDiscovery('test-key', async url => {
    if (url.includes('/v1/search?')) return {data:{markets:[{
      id:'predict-btc',title:'Bitcoin dip market',question:'Will Bitcoin dip to $40,000 in December?',
      tradingStatus:'OPEN',status:'REGISTERED',isVisible:true,polymarketConditionIds:['condition-btc'],
      outcomes:[{name:'Yes',bestAsk:{price:'0.41'}},{name:'No',bestAsk:{price:'0.59'}}]
    }]}};
    if (url.includes('condition_ids=condition-btc')) return [{
      id:'poly-btc',slug:'poly-btc',question:'Will Bitcoin dip to $40,000 in December?',description:'BTC/USDT final "Low"',
      active:true,closed:false,acceptingOrders:true,enableOrderBook:true,endDate:'2027-01-01T05:00:00Z',
      outcomes:'["Yes","No"]',clobTokenIds:'["yes-btc","no-btc"]',liquidity:'1000',events:[{slug:'poly-btc'}]
    }];
    return {data:{markets:[]}};
  });
  const result = await discovery.discover(NOW);
  const btc = result.find(row => row.asset === 'BTC').group;
  assert.equal(btc.markets.length,2);
  assert.deepEqual(btc.markets.map(market => market.platform),['polymarket','predict_fun']);
});

const fullRule = sampling_mode => ({asset:'btc/usd',threshold:'100000',operator:'>',window_start:'2026-12-01T00:00:00Z',window_end:'2026-12-31T16:00:00Z',timezone:'utc',settlement_source:'SIM-BRTI',sampling_mode,sampling_method:sampling_mode === 'close_at_expiry'?'window_end_exact':'any_tick_in_window',void_policy:'missing_index_refund',tie_policy:'equal_is_no'});
const evidence = {network:{block_number:77908098,block_hash:'0xabc'},tapeout:{processor:'0xprocessor',circuit_id:1},verification:{xor_verified:true,encoding:{close_at_expiry:0,touch_during_window:1},truth_table:[{input:'0x00',output:'0x00',raw_return:'0xraw0'},{input:'0x01',output:'0x01',raw_return:'0xraw1'},{input:'0x02',output:'0x01',raw_return:'0xraw1'},{input:'0x03',output:'0x00',raw_return:'0xraw0'}]}};

test('规则规范化是确定性的并覆盖全部结算字段', () => {
  const a = normalizeRule(fullRule('close_at_expiry'));
  const b = normalizeRule({...fullRule('close_at_expiry'),asset:' BTC/USD ',threshold:'100000.00',timezone:'UTC'});
  assert.equal(ruleSha256(a),ruleSha256(b));
  assert.deepEqual(Object.keys(a),['asset','threshold','operator','window_start','window_end','timezone','settlement_source','sampling_mode','sampling_method','void_policy','tie_policy']);
});

test('同题需本地全字段一致且 TapeOut XOR 输出 0 才允许价差', () => {
  const rule = fullRule('close_at_expiry');
  const result = evaluateTapeoutCase({case_id:'same',left_rule:rule,right_rule:{...rule},left_quote:'0.42',right_quote:'0.46'},evidence);
  assert.equal(result.status,'已核验可比'); assert.equal(result.tapeout.input,'0x00'); assert.equal(result.tapeout.output,'0x00'); assert.equal(result.spread_cents,'4.00');
});

test('到期收盘 vs 期间触及由 TapeOut XOR 输出 1 且不算价差', () => {
  const result = evaluateTapeoutCase({case_id:'different',left_rule:fullRule('close_at_expiry'),right_rule:fullRule('touch_during_window'),left_quote:'0.38',right_quote:'0.51'},evidence);
  assert.equal(result.status,'已核验不可比'); assert.equal(result.tapeout.input,'0x02'); assert.equal(result.tapeout.output,'0x01'); assert.equal(result.spread_cents,null);
});

test('电路证据缺失或不可解码时显示未能核验，不使用本地 fallback', () => {
  const rule = fullRule('close_at_expiry');
  const missing = evaluateTapeoutCase({left_rule:rule,right_rule:{...rule},left_quote:'0.42',right_quote:'0.46'},{verification:{}});
  assert.equal(missing.status,'未能核验'); assert.equal(missing.comparable,false); assert.equal(missing.spread_cents,null);
  const broken = evaluateTapeoutCase({left_rule:rule,right_rule:{...rule},left_quote:'0.42',right_quote:'0.46'},{...evidence,verification:{...evidence.verification,truth_table:[{input:'0x00',output:'0xdead'}]}});
  assert.equal(broken.status,'未能核验'); assert.equal(broken.spread_cents,null);
});
