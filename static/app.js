const state = { mode: 'simulation', asset: 'ALL', data: null };
const list = document.querySelector('#market-list');
const refreshButton = document.querySelector('#refresh');
const tapeoutSection = document.querySelector('#tapeout-section');
const modeButtons = [...document.querySelectorAll('.mode')];
const liveButton = document.querySelector('[data-mode="live"]');

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>'"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;'}[c]));
}

function platformLabel(name) {
  return ({polymarket:'Polymarket', predict_fun:'Predict.fun'})[name] || name;
}

function statusLabel(q) {
  if (q.stale) return ['历史旧价', 'warn'];
  const labels = {ok:'可用', missing:'缺失', permission_disabled:'授权关闭', not_configured:'未配置', empty_book:'空盘口', source_error:'来源失败'};
  return [labels[q.status] || q.status, q.status === 'ok' ? 'ok' : 'warn'];
}

function money(q) {
  if (q.yes_ask == null) return '<span class="quote">—</span>';
  const cents = Number(q.yes_ask) * 100;
  return `<span class="quote">${cents.toFixed(Number.isInteger(cents) ? 0 : 1)}<small>¢ YES</small></span>`;
}

function ruleCard(market) {
  const r = market.rule_details;
  const sourceText = market.source_kind === 'synthetic' ? '本地自造规则出处' : '官方规则出处';
  const sourceLink = market.rule_source_url ? `<a class="rule-source" href="${escapeHtml(market.rule_source_url)}" target="_blank" rel="noreferrer">↗ ${sourceText}</a>` : '<span class="rule-source">暂无可用规则出处</span>';
  return `<section class="rule-card">
    <h4>${escapeHtml(platformLabel(market.platform))} · ${escapeHtml(market.reviewed_rule_version)}</h4>
    <dl>
      <dt>标的</dt><dd>${escapeHtml(r.underlying)}</dd>
      <dt>阈值 / 符号</dt><dd>${escapeHtml(r.operator)} ${escapeHtml(r.threshold)}</dd>
      <dt>区间 / 时区</dt><dd>${escapeHtml(r.window)} · ${escapeHtml(r.timezone)}</dd>
      <dt>结算指数</dt><dd>${escapeHtml(r.settlement_index)}</dd>
      <dt>取样方式</dt><dd>${escapeHtml(r.sampling)}</dd>
      <dt>作废 / 平局</dt><dd>${escapeHtml(r.cancellation_void_tie)}</dd>
      <dt>审核状态</dt><dd>${escapeHtml(market.review_status)}</dd>
    </dl>
    ${sourceLink}
  </section>`;
}

function renderEvent(group) {
  const c = group.comparison;
  const verdict = c.comparable
    ? `<div class="spread">${Number(c.spread_cents).toFixed(0)}¢ <small>观察价差</small></div>`
    : `<div class="no-spread">不计算价差</div>`;
  const platforms = group.markets.map(m => {
    const q = m.quote; const [status, klass] = statusLabel(q);
    const quantity = q.quantity == null ? '数量 —' : `数量 ${escapeHtml(q.quantity)} ${escapeHtml(q.unit)}`;
    const fetched = q.fetched_at ? new Date(q.fetched_at).toLocaleTimeString('zh-CN', {hour12:false}) : '—';
    return `<section class="platform">
      <div class="platform-head"><span class="platform-name">${escapeHtml(platformLabel(m.platform))}</span><span class="status-pill ${klass}">${escapeHtml(status)}</span></div>
      <div class="quote-row">${money(q)}<span class="qty">${quantity}<br>${escapeHtml(q.currency || '—')}</span></div>
      <p class="platform-msg">${escapeHtml(q.message || m.title_zh)}</p>
      <div class="time">来源时间 ${q.source_time ? escapeHtml(q.source_time) : '未提供'} · 抓取 ${fetched}</div>
    </section>`;
  }).join('');
  const time = new Date(group.observation_end).toLocaleString('zh-CN', {timeZone:'UTC',hour12:false}) + ' UTC';
  return `<article class="event" data-asset="${escapeHtml(group.asset)}">
    <div class="event-main">
      <div class="asset-badge">${escapeHtml(group.asset)}</div>
      <div class="event-title"><h3>${escapeHtml(group.title_zh)}</h3><div class="meta"><span>${time}</span><span>规则目录 ${escapeHtml(state.data.catalog_version)}</span><span>${escapeHtml(group.comparison_note)}</span></div></div>
      <div class="verdict">${verdict}<p>${escapeHtml(c.disclaimer)}</p></div>
    </div>
    <div class="platforms">${platforms}</div>
    <button class="details-toggle" type="button" aria-expanded="false"><span>规则对比与原始出处</span><span>＋</span></button>
    <div class="details"><p class="reason ${c.comparable ? 'pass' : ''}">${escapeHtml(c.reason)}</p><div class="rules-grid">${group.markets.map(ruleCard).join('')}</div></div>
  </article>`;
}

function render() {
  if (!state.data) return;
  const groups = state.data.groups.filter(g => state.asset === 'ALL' || g.asset === state.asset);
  list.innerHTML = groups.length ? groups.map(renderEvent).join('') : '<div class="empty">当前筛选没有候选事件。</div>';
  list.setAttribute('aria-busy', 'false');
  renderTapeout();
  document.querySelectorAll('.details-toggle').forEach(button => button.addEventListener('click', () => {
    const event = button.closest('.event'); const open = event.classList.toggle('open'); button.setAttribute('aria-expanded', String(open));
  }));
}

function applyLiveAvailability(availability) {
  const available = Boolean(availability?.available);
  const enabled = availability?.enabled_platforms || [];
  liveButton.disabled = !available;
  liveButton.setAttribute('aria-disabled', String(!available));
  liveButton.title = availability?.reason || '实时数据状态未知';
  liveButton.querySelector('[data-live-label]').textContent = !available ? '未获数据授权' : enabled.includes('predict_fun') ? 'Polymarket + Predict.fun' : 'Polymarket 公开只读';
}

function samplingLabel(mode) { return mode === 'close_at_expiry' ? '到期收盘' : mode === 'touch_during_window' ? '期间触及' : mode; }
function renderTapeout() {
  const demo = state.data?.tapeout_demo;
  tapeoutSection.hidden = !demo;
  if (!demo) return;
  document.querySelector('#tapeout-cases').innerHTML = demo.cases.map(item => {
    const verified = item.status !== '未能核验'; const okay = item.comparable;
    const diffs = item.local_differences?.length ? item.local_differences.join('、') : '无差异';
    const result = okay ? `<strong>${Number(item.spread_cents).toFixed(0)}¢<small>允许显示示例价差</small></strong>` : `<strong class="no">${verified ? '不可比 · 不计算价差' : '未能核验 · 不计算价差'}</strong>`;
    return `<article class="tapeout-case">
      <div class="case-top"><div><p class="eyebrow">${escapeHtml(item.case_id)}</p><h3>${escapeHtml(item.title_zh)}</h3></div><span class="verify-badge ${okay ? '' : 'no'}">${escapeHtml(item.status)}</span></div>
      <div class="case-result">${result}<div class="circuit-io">TapeOut XOR<br><b>${escapeHtml(item.tapeout?.input || '—')} → ${escapeHtml(item.tapeout?.output || '—')}</b></div></div>
      <div class="rule-pair"><div class="mini-rule"><b>${escapeHtml(item.left_platform)}</b><span>${escapeHtml(item.left_rule.asset)} ${escapeHtml(item.left_rule.operator)} ${escapeHtml(item.left_rule.threshold)}</span><span>${escapeHtml(samplingLabel(item.left_rule.sampling_mode))} · ${escapeHtml(item.left_rule.settlement_source)}</span></div><div class="mini-rule"><b>${escapeHtml(item.right_platform)}</b><span>${escapeHtml(item.right_rule.asset)} ${escapeHtml(item.right_rule.operator)} ${escapeHtml(item.right_rule.threshold)}</span><span>${escapeHtml(samplingLabel(item.right_rule.sampling_mode))} · ${escapeHtml(item.right_rule.settlement_source)}</span></div></div>
      <p class="local-check"><b>本地逐项核对：</b>${escapeHtml(diffs)}。<br><b>电路范围：</b>${escapeHtml(item.tapeout?.scope || item.tapeout?.reason || '未能核验')}</p>
    </article>`;
  }).join('');
  const e = demo.evidence;
  document.querySelector('#tapeout-evidence').textContent = `X Layer #${e.network.block_number} · ${e.network.block_hash} · Processor ${e.tapeout.processor} · Circuit #${e.tapeout.circuit_id} · ${e.tapeout.abi} · Proof ID: 无（只读 eth_call）`;
}

async function load(refresh = false) {
  refreshButton.classList.add('loading'); list.setAttribute('aria-busy', 'true');
  if (!state.data) list.innerHTML = document.querySelector('#skeleton').innerHTML.repeat(2);
  try {
    const response = await fetch(`/api/snapshot?mode=${state.mode}&refresh=${refresh ? 1 : 0}`);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    state.data = await response.json();
    applyLiveAvailability(state.data.live_availability);
    document.querySelector('#generated-at').textContent = new Date(state.data.generated_at).toLocaleTimeString('zh-CN', {hour12:false});
    document.querySelector('#cache-state').textContent = state.data.cache === 'hit' ? '短缓存' : '新快照';
    document.querySelector('#auth-notice').textContent = state.data.authorization_notice;
    document.querySelector('#mode-label').textContent = state.mode === 'simulation' ? '自造模拟' : '获准实时';
    document.querySelector('#mode-dot').className = `dot ${state.mode === 'simulation' ? 'amber' : 'green'}`;
    render();
  } catch (error) {
    list.innerHTML = `<div class="empty">加载失败：${escapeHtml(error.message)}。请确认本地服务仍在运行。</div>`;
  } finally { refreshButton.classList.remove('loading'); }
}

modeButtons.forEach(button => button.addEventListener('click', () => {
  if (button.disabled) return;
  modeButtons.forEach(b => { b.classList.toggle('active', b === button); b.setAttribute('aria-selected', String(b === button)); });
  state.mode = button.dataset.mode; state.data = null; load(true);
}));
document.querySelectorAll('.filter').forEach(button => button.addEventListener('click', () => {
  document.querySelectorAll('.filter').forEach(b => b.classList.toggle('active', b === button)); state.asset = button.dataset.asset; render();
}));
refreshButton.addEventListener('click', () => load(true));
load();
