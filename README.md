# 盘口镜 V0.3 — 评委复现 README

一个本地、只读的预测市场规则与报价比较器。它把 Polymarket 与 Predict.fun 的二元市场统一成“YES 卖一”，并用 X Layer 上真实 TapeOut 电路局部核验“结算取样模式是否相同”。只有链上局部核验通过、本地全字段一致、单位/模式/时效/展示授权均合格时才显示示例价差。

> 这不是交易工具。项目不连接钱包、不下单、不推荐下注，也不把盘口价差描述成可成交收益。价差未计手续费、汇率与滑点。

## 现在能看到什么

- 两个与真实 TapeOut `eth_call` 证据绑定的自造案例：
  - 到期收盘 vs 到期收盘：XOR 输出 0，本地全字段一致，42¢/46¢ 显示 4¢。
  - 到期收盘 vs 期间触及：XOR 输出 1，明确不可比，不计算价差。
- 默认打开“自造模拟”，包含 BTC 42¢ / 46¢ = 4¢、规则不一致、缺数和过期行情等演示。
- “实时”与模拟严格分开。实时页现在通过 Polymarket 官方公开搜索接口自动发现 BTC、ETH、SOL 开放市场，再从官方 CLOB 读取 YES 卖一和对应数量，不要求手填市场 ID。
- Polymarket 两个公开只读端点不需要登录、钱包或 API key；本地预览默认启用，可用 `POLYMARKET_PUBLIC_DATA_DISABLED=true` 显式关闭。此结论只覆盖本地只读预览，不等于完成公网再分发授权审查。
- Predict.fun 在服务端配置 API Key 后，会搜索 BTC、ETH、SOL 市场，并用 `polymarketConditionIds` 与 Polymarket 的 `conditionId` 精确绑定同一结算市场，再读取 YES 订单簿。Key 不进入前端、源码或交付包。
- 手机端使用逐平台卡片，不使用拥挤的大横表。

## 启动

需要 Node.js 20+，无第三方依赖。首次复现页面不需要 RPC，也不会发生产行情请求；页面读取仓库内已保存的固定区块证据。

```powershell
npm start
```

浏览器打开 <http://127.0.0.1:5057>。

运行测试：

```powershell
npm test
```

预期：21 个测试全部通过。

## 复验真实 TapeOut 调用

这一步只访问 X Layer 公共 RPC，不需要钱包、私钥或 API key，不会发送交易：

```powershell
$env:XLAYER_BLOCK_TAG='0x4a4c882'
npm run verify:tapeout
```

输出应确认：

- Chain ID：196
- 固定区块：77,908,098
- 工厂：`0x1f09daefa827f02cbb40967cc91b259763760761`
- 处理器：`0x839bdD6fa7A66416A609A735e11DE5411B98574e`（`OnlyTestXLayer`）
- Circuit ID：1
- ABI：`eval(uint256,bytes) view returns (bytes)`，selector `0x934d06ea`
- Circuit info：2 inputs / 1 output / 0 state / 4 gates
- 真值表：`00→0, 01→1, 10→1, 11→0`（XOR）

保存证据见 `data/tapeout_evidence.v1.json`。它包含网络、固定区块、处理器、Circuit ID、原始 ABI 返回值、代码/网表摘要与复验命令。

## TapeOut 到底证明什么

只证明一件事：两条规范化规则的 `sampling_mode` 编码是否相同。

- `close_at_expiry = 0`
- `touch_during_window = 1`
- 两位送入 Circuit #1；XOR 输出 0 表示相同，1 表示不同。

标的、阈值、比较符、时间窗口、时区、结算来源、具体取样、作废与平局口径由本地确定性规范化器逐项核对。电路不证明平台规则、结算指数或自造报价真实。只读 `eth_call` 不产生 Proof ID。

## 配置

复制 `.env.example` 的变量到你的运行环境。示例不含密钥。当前版本不会自动读取 `.env` 文件，避免意外把本地秘密加载进错误进程；请通过系统环境变量显式注入。

Polymarket 官方公开市场搜索与订单簿在本地只读预览中默认启用。Predict.fun 只在服务端环境存在 `PREDICT_FUN_API_KEY` 时启用，并可用 `PREDICT_FUN_DATA_DISABLED=true` 显式关闭。

## 项目结构

- `server.js`：本地 HTTP 服务与只读 JSON API
- `src/adapters.js`：两个服务端只读适配器及授权闸门
- `src/polymarket-live.js`：公开市场自动发现、规则字段提取与 YES token 绑定
- `src/predict-live.js`：Predict.fun 搜索及跨平台 conditionId 精确绑定
- `src/service.js`：短缓存、并发隔离、规则/报价验证、价差计算
- `src/tapeout.js`：确定性规则规范化与 TapeOut 证据判定
- `data/rules.v1.json`：版本化规则清单（本轮均为自造演示候选）
- `data/simulation_quotes.json`：明确标注的自造行情
- `data/tapeout_cases.v1.json`：同题/不同题的两组自造演示输入
- `data/tapeout_evidence.v1.json`：固定区块真实 `eth_call` 证据
- `data/source_policy.v1.json`：逐来源的本地展示边界与复核记录
- `scripts/verify-tapeout.mjs`：只读 RPC 复验脚本
- `static/`：中文响应式界面
- `tests/`：验收测试
- `DEVELOPMENT.md`：完整任务书、设计决定与验证边界

## 数据边界

本仓库没有硬编码生产市场 ID，没有 API key，也没有任何交易认证。Polymarket 市场 ID 和 YES token 由官方公开搜索接口动态发现：

- [Polymarket order book](https://docs.polymarket.com/api-reference/market-data/get-order-book)
- [Polymarket public search](https://docs.polymarket.com/api-reference/search/search-markets-events-and-profiles)
- [Predict.fun market orderbook](https://dev.predict.fun/api/markets/get-market-orderbook)

能调通 API 不自动等于拥有公网再分发权。本轮把 Polymarket 官方公开端点与用户提供的 Predict.fun 服务端 Key 用于本机只读预览；公网部署前仍须完成两平台的采集、缓存、聚合与展示审查。

TapeOut/X Layer 对照来源：

- [TapeOut TAP-02：电路 ABI 与 bit packing](https://github.com/TapeOutProtocol/TAPs/blob/main/TAPs/TAP-02.md)
- [X Layer TapeOut Accelerate 活动页](https://web3.okx.com/xlayer/build-x-series)

活动页当前列出的暂定截止时间是 2026-12-07 23:59 UTC，即北京时间 2026-12-08 07:59；最终时间以官方活动页为准。

部署方法见 `DEPLOYMENT.md`，中英简介见 `PITCH_ZH_EN.md`，录屏流程见 `DEMO_SCRIPT_3MIN.md`。
