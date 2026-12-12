# mcpimpact

**MCP 消费侧影响分析器 —— 算出「server 升版后，我实际用到的哪些调用会坏、坏在哪、怎么改」**

**v0.2.0：新增 CI 门禁 + 多方签名审批账本 —— 能回答「这次变更谁批的？批了还作数吗？」**

零运行时依赖 · MIT · Node ≥ 20.6

---

## 这个工具解决什么问题

MCP server 发新版本，消费侧（也就是接了这些工具的 agent / 客户端）只有两条路：

1. **什么都不做** —— 然后在生产环境里发现某个工具调不通了；
2. **人工读一遍 changelog** —— 然后逐个字段猜「我到底用没用到这个」。

第二条路的致命问题是：**server 的变更清单 ≠ 你的影响清单**。

一个 server 从 5 个工具涨到 20 个工具，改动 30 条 schema 差异。你真正用到的可能只有 3 个工具、6 次调用模式。传统 schema diff 工具会把这 30 条**同等重要地**全部列给你——其中 24 条与你毫无关系。你无法从输出里分辨"这条会打爆我"和"这条跟我没关系"，只能自己再查一遍调用日志。

`mcpimpact` 做的是**交集**：

```
server 变更  ×  你的实际调用历史  =  你的影响清单
```

### 为什么这件事在 2026 年变得紧急

MCP 生态的实测数据（详见 [`research/2026-12-10-day5-mcpimpact.md`](../../research/2026-12-10-day5-mcpimpact.md)）：

| 事实 | 数据来源 |
|---|---|
| **36 小时内 4.4% 的活跃 MCP server 改变了工具契约** | 500 端点随机抽样，475 个可比对，21 个在约 36 小时内变更 |
| 其中 **15 个是"无声的"**：工具名保留、只有 `inputSchema` 变了 | 端点仍返回 200，`initialize` 正常，`tools/list` 正常 |
| **1 个直接删除了工具** | 老 agent 调用时收到 JSON-RPC 错误，而不是启动失败 |
| 存活监控对这类变更**完全无感** | TCP/TLS/HTTP 状态、JSON-RPC envelope、initialize+list 探测全是绿的 |

「无声」是这里最要命的词。server 好好的，工具还在，名字一个字没改，你的 agent 却开始用错误的参数形状调它。传统监控只会告诉你"服务可用"。

### 竞品现状

**第一轮（Day 5）检索：**

| 项目 | ★ | 覆盖的层 | 缺什么 |
|---|---|---|---|
| [`shriramkv/mcp-surface-diff`](https://github.com/shriramkv/mcp-surface-diff) | 25 | schema 表面 diff | 不区分变更是否影响**你**；只做结构层 |
| [`mcp-contracts/mcp-contracts`](https://github.com/mcp-contracts/mcp-contracts) | 8 | schema 契约 + CI 门禁 + 签名基线 | 同上；不消费调用历史 |
| [`td-02/mcp-observer`](https://github.com/td-02/mcp-observer) | 4 | 代理 + trace + schema diff | 有 trace，但 diff 不与 trace 结合 |
| [`tadata-org/mcp-client-compatibility`](https://github.com/tadata-org/mcp-client-compatibility) | 13 | 客户端 × 协议特性矩阵 | 完全不同的问题（协议层，不是 schema 版本） |

**第二轮（Day 9）检索——发现一周内赛道被填了：**

| 项目 | ★ | 覆盖的层 | 缺什么 |
|---|---|---|---|
| [`ajpeng/MCP-Contract-CI`](https://github.com/ajpeng/MCP-Contract-CI) | 1 | released manifest vs candidate + 回放保存的 tool call | 无审批概念 |
| [`gulmezeren2-byte/mcp-contract`](https://github.com/gulmezeren2-byte/mcp-contract) | 0（已上 PyPI） | 快照 surface → 分类 breaking/additive/routing → CI 失败 | 无审批概念；不消费调用历史 |
| [`paulochastinet/mcp-diff`](https://github.com/paulochastinet/mcp-diff) | 0（已上 npm） | 确定性契约快照 + schema-aware diff + tool-poisoning 告警 | 无审批概念 |
| [`pepayaz/agent-contract-guard`](https://github.com/pepayaz/agent-contract-guard) | 0 | agent 契约 CI guard（prompt/schema/tool/model 全维度） | 无审批概念 |
| [`Legion33shadow/legion-lock`](https://github.com/Legion33shadow/legion-lock) | 0 | **消费侧** lockfile + Ed25519 + Merkle 透明日志 | 信任根是**单一观察者**；钉的是工具列表状态 |
| **`mcpimpact`（本项目）** | — | **schema 变更 × 实际调用历史 × 审批账本** | — |

检索证据（GitHub Search API，2026-12-10 与 2026-12-11 两次）：

```
mcp+consumer+impact+analysis   → 2 个仓库，都不是 MCP 消费侧
mcp+tool+schema+semver         → 2 个仓库
mcp+tool+deprecation+warning   → 0 个仓库
llm+tool+call+schema+migration → 0 个仓库

# Day 9 追加：审批流方向全空
mcp+contract+approval+signature+provenance → 0 个仓库
quorum / multi-party / ledger / attest      → 4 个竞品 README 里各命中 0 次
```

**Day 9 的关键发现：Day 5 原定的「快照 + diff + CI 门禁」路线已经作废。** 一周之内冒出 4 个同质项目（其中 2 个已经发布到 PyPI / npm），继续做就是产出第 5 个同质品。所以方向改成审批流——而审批流方向经原文核验（不是看描述猜的）确认是空的：

> `quorum` / `multi-party` / `ledger` / `attest` 四个关键词，在 4 个竞品的 README 原文里**各命中 0 次**；`approv` 的命中全是「运行时批准 / auto-approve」的噪音。

**没有任何一个工具把「MCP schema 演进」和「消费方的实际调用」连起来。** 这个连接是企业侧公开承认的缺口——一篇 MCP 变更治理的文章里写道：「Agent 与工具的允许调用、真实调用关系尚未自动同步到 CMDB」「工具描述和 Schema 差异尚未自动生成变更」「ImpactAnalysisSkill 仍在规划中」。

---

## 核心设计：三类影响，两层证据

### 三类影响（对应企业侧的真实事故分类）

| 层 | 含义 | 典型事故 | 能不能从 schema diff 看出来 |
|---|---|---|---|
| `structural` **结构性破坏** | 调用会直接失败 | 新增必填参数、参数改名、枚举值被移除 | ✅ 能 |
| `semantic` **语义漂移** | 调用**成功**，但结果不是你要的 | `amount` 从「元」变成「分」，schema 一个字节没变 | ❌ **不能** |
| `permission` **权限放大** | 调用行为不变，工具的实际能力变了 | `readOnlyHint: true → false`，工具开始写数据 | ⚠️ 只能看到声明变了，看不到影响面 |

第二类是最贵的。传统 schema diff 看到「schema 没变」会报 `no change`。而：

```jsonc
// 旧版
"amount": { "type": "number", "description": "退款金额（元）" }
// 新版
"amount": { "type": "number", "description": "退款金额（分）" }
```

JSON Schema **完全兼容**。历史调用里的 `amount=120` 现在实际退款 **1.20 元**。server 返回 200，agent 以为退成功了，没有任何一行错误日志。

`mcpimpact` 把这一层叫 **量纲漂移（MC021）**，会明确告诉你「旧值需乘以 0.01」。

### 失败模式：显式 vs 静默

所有影响项都标注 `failureMode`：

- `explicit` **显式失败** —— server 会明确报错，改一下就好
- `silent` **静默错误** —— 调用"成功"但结果错了，**没有任何报错会告诉你**
- `behavior` **行为变化** —— 不报错，但工具选择、副作用、幂等性变了

这两类必须分开看，因为处置方式完全不同：显式失败靠报错堆栈就能定位，静默错误只能靠事前分析。

### 两层独立证据

| 层 | 做法 | 擅长发现 |
|---|---|---|
| **层一** | 变更规则 × 调用历史，逐条规则判定受影响的具体调用 | 语义漂移、权限放大（schema 层看不见的） |
| **层二** | 新 schema 直接校验全部历史调用 | 多条变更叠加的组合性失效、规则没覆盖到的边角 |

两层互为校验。层二查不出量纲漂移（schema 确实兼容）—— 这正是它危险的地方，也正是层一存在的意义。

---

## 第二周迭代（v0.2.0）：从报告工具到 CI 门禁

### 为什么改这个方向

v0.1.0 回答的是「server 变了什么，打得着我吗」。但真实工程里，团队评审 breaking 变更时说的其实是另一句话：

> 「这个变更我知道，评审过了，是我批的，继续。」

这句话在 v0.1.0 里**无法表达**——因为没有「已批准」这个概念。门禁只有红绿两态，红了就是全队一起加班。

于是 v0.2.0 加了**审批账本**（谁批的、批的是哪一次变更、什么时候作废），并把结论从二元红绿升级成**三层**。

### 优化前后对比

| 维度 | v0.1.0（Day 5） | v0.2.0（Day 9） |
|---|---|---|
| 形态 | 报告工具（人看） | **CI 门禁**（机器判） |
| 结论粒度 | 二元红/绿 | **三层**：证据层 / 审批层 / 影响层 |
| 核心问题 | server 变了什么 | **这次变更谁批的、批的还作数吗、影响到我没有** |
| 信任根 | 无（工具自己说了算） | **多方签名**（Ed25519，独立密钥，不依赖单一观察者） |
| 签名的对象 | — | **一次变更事件**（含前后值），不是工具列表状态 |
| 失效判定 | — | **基线绑定**：server 又改了一次 → 旧批准作废 |
| 篡改检测 | — | 哈希链 + **链头外锚**（查尾部截断） |
| 子命令 | 5 个 | **10 个**（+ `gate` / `approve` / `ledger` / `lock` / `registry`） |
| 退出码 | 0 / 1 / 2 | 0 / 1 / 2 / **3**（证据不可信，与「发现破坏性变更」分开） |
| 公开 API | 52 个导出 | **93 个导出** |
| 测试 | 177 个用例 | **280 个用例**（+103） |
| 依赖 | 零运行时依赖 | 零运行时依赖（不变） |

### 三层结论模型

```
证据层  TRUSTED / UNTRUSTED          账本没被改过吗？签名验得过吗？
   ↓ 优先于
审批层  APPROVED / STALE / UNAPPROVED / QUORUM_MISSING
   ↓ 不能替代
影响层  BLOCKING / SILENT / NON_IMPACTING
```

**证据层优先于审批层，审批层不能替代影响层。**

最容易做错的地方是以为「批准了就放行」。但批准只说明「我知道这个变更，要改」，**不说明「改完了」**——agent 该坏还是坏。所以：

| 情况 | 结论 | 理由 |
|---|---|---|
| 审批通过 + 与我无关 | 🟢 放行 | 打不到我的调用 |
| 审批通过 + 影响还在 | 🔴 **仍然阻断**（标注「已批准，待修复」） | 批准 ≠ 修好了 |
| 审批未通过 + 有影响 | 🔴 阻断 | 未批准 / 人数不足 / 批准过期 |
| 证据不可信 | ⚪ **退出码 3** | 红灯的结论本身不值得信，先修账本 |

这条「批准 ≠ 修好了」是本轮迭代改掉的最重要的设计 bug：最初的实现里 `gate` 在「已批准但影响未修复」时返回退出码 0，而当时报告里明确写着有 2 条阻断性影响 —— CI 会放行一个还在坏的契约。可以用 `--block-until-fixed false` 关掉这个行为（默认开启）。

### 五个新子命令

| 命令 | 用途 |
|---|---|
| `mcpimpact lock --old A --server <id> --quorum <n>` | 创建/更新契约锁文件（钉住基线 + 账本 + 链头锚点） |
| `mcpimpact approve --old A --new B --lock L --key <pem>` | 对一次变更签署审批（Ed25519，多方 + 法定人数） |
| `mcpimpact ledger --lock L` | 查看 / 校验审批账本 |
| `mcpimpact gate --old A --new B [--trace T] [--lock L]` | CI 门禁：三层结论 + 退出码 |
| `mcpimpact registry <server-id> [--versions]` | 查官方 MCP registry 的 server 版本（版本解析器，不是信任根） |

### 真实运行输出

以下全部是**实际运行输出**，未做手工修饰。

#### 1）没有审批 → 阻断

```bash
node src/cli.mjs gate \
  --old examples/fixtures/gate-v1.json \
  --new examples/fixtures/gate-v2.json \
  --trace examples/fixtures/gate-trace.json
```

```
════════════════════════════════════════════════════════════
 MCP 契约门禁
════════════════════════════════════════════════════════════

 门禁结论  阻断

── 三层结论 ───────────────────────────────────────────────────
 证据层  可信（哈希链完整、签名可验）
 审批层  已批准 0 · 未批准 4 · 过期 0 · 人数不足 0
 影响层  阻断性 2 · 静默错误 1 · 与我无关 1
 噪声比  25.0%（本次变更中与我无关的占比）

── 阻断项 ─────────────────────────────────────────────────────
   ✗ [MC021] create_refund · args.amount
     工具 create_refund 的参数 amount 量纲漂移：元 → 分（数值缩小 100 倍），schema 类型未变
     影响 静默错误 · 未批准 · 未批准 —— 这次变更还没有任何审批记录
     受影响调用 2 次
     修复 JSON Schema 完全兼容，schema diff 检测不到这一条。历史调用里 amount 的值需乘以 0.01（元 → 分）才能保持语义不变
     指纹 643ccff6181841c3…

   ✗ [MC010] create_refund · args.idempotency_key
     工具 create_refund 新增必填参数 idempotency_key
     影响 阻断性 · 未批准 · 未批准 —— 这次变更还没有任何审批记录
     受影响调用 2 次
     修复 所有对 create_refund 的调用都要补上 idempotency_key 参数
     指纹 b7fb788e939cdf17…

   ✗ [MC030] search_orders · annotations.readOnlyHint
     工具 search_orders 撤销了只读声明（readOnlyHint: true → false）
     影响 阻断性 · 未批准 · 未批准 —— 这次变更还没有任何审批记录
     受影响调用 1 次
     修复 该工具现在可能产生副作用；检查调用它的 agent 是否需要审批或沙箱
     指纹 f440562d6bfb4fac…

════════════════════════════════════════════════════════════
```

退出码 `1`。注意 `legacy_refund` 被删除这条**没有**进阻断项——我的调用历史里根本没有它，这就是「与我无关」。

#### 2）建锁 + 两个人签，法定人数 2

```bash
node src/cli.mjs lock --old examples/fixtures/gate-v1.json \
  --lock ./mcpimpact.lock.json --server io.acme/payments --quorum 2

node src/cli.mjs approve --old examples/fixtures/gate-v1.json \
  --new examples/fixtures/gate-v2.json --trace examples/fixtures/gate-trace.json \
  --lock ./mcpimpact.lock.json --key ./alice.key.pem --label alice
```

```
── 契约锁文件 ───────────────────────────────────────────────────
 文件    /private/tmp/mcpimpact-demo/mcpimpact.lock.json
 server  io.acme/payments
 基线    c10d3aa0e6baba7548c6f79187233b4795801c8cffbd003f0d18af108e8888ad
 法定人数 2
 已有审批 0 条

── 已签署 3 条审批 ─────────────────────────────────────────
   [MC010] create_refund · args.idempotency_key  指纹 b7fb788e939cdf17…
   [MC030] search_orders · annotations.readOnlyHint  指纹 f440562d6bfb4fac…
   [MC021] create_refund · args.amount  指纹 643ccff6181841c3…

 审批人 f53305fc894f2e78（alice） · 法定人数 2
 锁文件 /private/tmp/mcpimpact-demo/mcpimpact.lock.json
```

只签了 **3 条**，不是 4 条 —— `approve` 带 `--trace` 时会自动裁剪到「确实打得到我」的变更。**与我无关的变更不需要任何人签字**，否则审批流会立刻变成负担，大家就会开始批量批准，审批也就失去意义了。

alice 签完只有 1 票，法定人数是 2，门禁结论是「人数不足」：

```
 审批层  已批准 0 · 未批准 1 · 过期 0 · 人数不足 3
```

#### 3）bob 也签完 → 已批准，但**仍然阻断**

```
 门禁结论  阻断

── 三层结论 ───────────────────────────────────────────────────
 证据层  可信（哈希链完整、签名可验）
 审批层  已批准 3 · 未批准 1 · 过期 0 · 人数不足 0
 影响层  阻断性 2 · 静默错误 1 · 与我无关 1
 噪声比  25.0%（本次变更中与我无关的占比）

── 已批准，待修复 ─────────────────────────────────────────────
   ! [MC021] create_refund · args.amount
     工具 create_refund 的参数 amount 量纲漂移：元 → 分（数值缩小 100 倍），schema 类型未变
     已批准，但影响尚未修复 —— 批准不等于修好了
     受影响调用 2 次
     修复 JSON Schema 完全兼容，schema diff 检测不到这一条。历史调用里 amount 的值需乘以 0.01（元 → 分）才能保持语义不变
```

退出码仍然是 `1`。审批层已经全绿，但影响还在，agent 还是会用错误的量退款。

#### 4）server 又改了一次 → 旧批准过期

```bash
node src/cli.mjs gate --old examples/fixtures/gate-v2.json \
  --new examples/fixtures/gate-v3.json --trace examples/fixtures/gate-trace.json \
  --lock ./mcpimpact.lock.json
```

```
 门禁结论  阻断

── 三层结论 ───────────────────────────────────────────────────
 证据层  可信（哈希链完整、签名可验）
 审批层  已批准 0 · 未批准 1 · 过期 0 · 人数不足 0
 影响层  阻断性 1 · 静默错误 0 · 与我无关 0
```

审批是**绑在基线上的**：alice、bob 签的是「从 v1 升到 v2」这一次升级。现在 server 已经变成 v2.5 了，起点从 v1 变成了 v2，旧批准不再适用于当前这次升级 → 必须重新批。报告里会直说「基线不匹配」。

#### 5）账本被篡改 → 退出码 3

```
 门禁结论  证据不可信
          ⚠ 证据不可信 —— 下面的红绿结论不可作为判据，请先修账本

── 证据问题 ───────────────────────────────────────────────────
   ✗ 第 1 条记录的签名验不过（签名被改或公钥被换）
   ✗ 第 2 条记录的 prevHash 与上一条的哈希不匹配（记录被删除、插入或改写）
   ✗ 第 3 条记录的 prevHash 与上一条的哈希不匹配（记录被删除、插入或改写）
   ✗ 第 4 条记录的 prevHash 与上一条的哈希不匹配（记录被删除、插入或改写）
   ✗ 第 5 条记录的 prevHash 与上一条的哈希不匹配（记录被删除、插入或改写）
   ✗ 第 6 条记录的 prevHash 与上一条的哈希不匹配（记录被删除、插入或改写）
```

退出码 **`3`**，不是 `1`。这个区分很重要：证据不可信时「门禁红了」这个结论本身不值得信 —— 可能是账本被人改了，也可能只是签名算法不匹配。混成一个红，开发者会去修一个不存在的问题。

### 审批流的安全模型

| 问题 | 怎么回答的 |
|---|---|
| 谁批的？ | 审批人 = Ed25519 公钥的 sha256 前 16 位 hex（如 `f53305fc894f2e78`） |
| 批的是哪一次变更？ | **change fingerprint** = sha256(规则码 + 工具名 + 参数路径 + 变更前值 + 变更后值 + detail) |
| 什么时候失效？ | **基线绑定**：server 又改了一次 → 旧批准作废（STALE） |
| 一个人能批准两票吗？ | 不能 —— 法定人数按审批人去重，同一把钥匙只算一票 |
| 账本被改了怎么办？ | 哈希链 + 链头外锚；签名验不过 → 退出码 3 |
| 备注能改吗？ | `note` / `at` **不进签名负载**，改备注链不会断；但时间戳不可信，链位置才是权威顺序 |

**为什么签「变更」而不是签「工具列表」**：签工具列表（一个状态快照）能回答「现在和我当初批准的一样吗」，但答不了「server 又改了一次，你上次那个批准还作数吗」。签变更事件带上了前后值，所以「删必填参数 X」和「删必填参数 Y」指纹不同 —— 「批准一次」是批准**这一次**，不是批准**这一类**。

**为什么用多方签名而不是单一透明日志**：最接近的竞品 `legion-lock` 用的是单一观察者（LEGION transparency log）。但真实风险模型是「server 作者恶意改自己的 tool description」—— 恰恰是 server 作者有能力影响的那条链路。所以信任根不能压在单一观察者上，本项目用法定人数（quorum），不依赖任何单点。

### CI 用法

```yaml
# 1) 建锁（一次性，钉住当前基线）
- name: mcpimpact lock
  run: |
    node src/cli.mjs lock --old snapshots/tools-v2.3.0.json \
      --lock mcpimpact.lock.json --server io.acme/payments --quorum 2

# 2) 每次 server 升级后跑门禁
- name: mcpimpact gate
  run: |
    node src/cli.mjs gate \
      --old  snapshots/tools-v2.3.0.json \
      --new  snapshots/tools-v2.4.0.json \
      --trace traces/agent-calls-30d.json \
      --lock  mcpimpact.lock.json \
      --format markdown --out gate-report.md

# 3) 门禁红了、评审通过了 → 签署审批（每人一次）
- name: mcpimpact approve
  run: |
    node src/cli.mjs approve \
      --old snapshots/tools-v2.3.0.json --new snapshots/tools-v2.4.0.json \
      --trace traces/agent-calls-30d.json --lock mcpimpact.lock.json \
      --key "$APPROVER_KEY" --label "$USER"
```

CI 里按退出码分流：

```bash
node src/cli.mjs gate ... --quiet
code=$?
case $code in
  0) echo "放行" ;;
  1) echo "有阻断项 —— 看报告" ; exit 1 ;;
  3) echo "账本坏了 —— 先修账本，别改代码" ; exit 1 ;;
  *) echo "用法错误" ; exit 2 ;;
esac
```

### 边界与已知限制（v0.2.0 新增部分）

1. **账本不防「同一人开两个身份」**。法定人数按公钥指纹去重，但私钥分发不在本工具范围内 —— 组织上要保证不同的人用不同的密钥。
2. **链头锚点存在锁文件里**，也就是说锁文件本身必须进版本控制并被保护。如果攻击者能同时改账本和锁文件，锚点就失效了。这是「信任根在 git」而不是「信任根在密码学」的诚实说法。
3. **官方 registry 只当版本解析器用**。`mcpimpact registry` 查的是 `registry.modelcontextprotocol.io` 的版本列表，**不是信任根** —— 它不验证发布者身份。真正的信任来自你手里那份 `tools/list` 快照。
4. **审批不替代修复**。账本里全是「已批准」但影响还在的时候，门禁仍然红。这是设计，不是 bug。
5. **`approve` 不验证你批准的确实是要改的那条**。它签的是「我确认过这次变更」，签不签由人决定。

---

## 安装与运行

**零依赖。** 不需要 `npm install`，克隆下来直接跑。

```bash
git clone <this-repo> && cd mcpimpact
node examples/demo.mjs       # v0.1.0 离线端到端演示
node examples/demo-gate.mjs  # v0.2.0 门禁流程离线演示（5 个场景，20 条断言）
npm test                     # 280 个测试
npm run check:sync           # README ↔ 代码 自动对账
```

要求：Node ≥ 20.6（用到内置 `node:test`）。除 `mcpimpact registry`（需要访问官方 MCP registry）外，无网络访问也能跑完全部功能。

### 依赖清单

| 类型 | 内容 |
|---|---|
| 运行时依赖 | **无**。只用 Node 内置 `node:test` / `node:assert` / `node:fs` / `node:crypto` |
| 开发依赖 | **无** |
| 外部服务 | **无**。不需要连任何 MCP server，不需要调用任何 LLM |

> 这个特性是有意的：你要把它指向**不完全信任的** MCP server，工具本身不应该有供应链。

---

## 真实输出示例

以下全部是**实际运行输出**，未做任何手工修饰。

> 本节是 **v0.1.0 的影响分析**输出；v0.2.0 的**门禁**输出见[第二周迭代](#第二周迭代v020从报告工具到-ci-门禁)。

### `mcpimpact diff` —— server 表面视角

```bash
node src/cli.mjs diff --old examples/fixtures/old-surface.json --new examples/fixtures/new-surface.json
```

```
── 工具表面差异 ─────────────────────────────────────────────────
 [BREAKING] MC001 工具 legacy_export 已从 server 中移除
 [BREAKING] MC015 工具 list_invoices 的参数 status 移除了枚举值 ["paid"]
 [BREAKING] MC010 工具 search_orders 新增必填参数 limit
 [BREAKING] MC012 工具 search_orders 的参数 scope 被重命名为 channel (推断)
 [BREAKING] MC010 工具 sync_inventory 新增必填参数 warehouse_id
 [SAFE] MC002 新增工具 batch_refund
 [BREAKING] MC030 工具 get_user_profile 撤销了只读声明（readOnlyHint: true → false）
 [BREAKING] MC021 工具 create_refund 的参数 amount 量纲漂移：元 → 分（数值缩小 100 倍），schema 类型未变
 [WARNING] MC022 工具 create_refund 的参数 notify 默认值改变：true → false
 [WARNING] MC020 工具 create_refund 的描述被改写
 [WARNING] MC020 工具 get_user_profile 的描述被改写

 汇总: 7 破坏性, 3 警告, 1 安全

 提示: 以上是 server 表面层面的差异，不区分是否影响你的实际调用。
       用 `mcpimpact impact` 可算出哪些变更真的打到你。
```

注意 `sync_inventory` 那条：`MC010` 是**破坏性**变更，但本消费方从来没调用过这个工具——它对你零影响。传统 diff 不会告诉你这一点。

### `mcpimpact impact` —— 消费侧视角

```bash
node src/cli.mjs impact \
  --old examples/fixtures/old-surface.json \
  --new examples/fixtures/new-surface.json \
  --trace examples/fixtures/trace.json
```

```
════════════════════════════════════════════════════════════
 MCP 消费侧影响分析报告
════════════════════════════════════════════════════════════
 server : acme-pay-mcp v2.3.0 → acme-pay-mcp v2.4.0
 工具数 : 6 → 6
 调用历史: 18 次，覆盖 5 个工具

── 结论 ─────────────────────────────────────────────────────────
 风险等级: 严重（99/100）
 判定    : 6 项破坏性变更会打到你；2 项静默漂移会悄悄改掉调用结果；1 项权限变更需要复核策略；共命中 12/18 次历史调用
   · 6 项破坏性变更
   · 2 项静默语义漂移（调用成功但结果错）
   · 1 项权限变更
   · 单条变更最多命中 4 次历史调用
   · 7 项变更同时影响多个调用方

── 关键信号 ───────────────────────────────────────────────────────
 ✗ 破坏性变更 : 6 项
 ✗ 静默语义漂移: 2 项（调用成功但结果错）
 ✗ 权限变更     : 1 项

── 影响面 ─────────────────────────────────────────────────────────
 变更总数    : 11
 影响到我的  : 9
 与我无关    : 2  （占 18.2%，已被裁剪）
 受影响调用  : 12 / 18  (66.7%)

── 迁移计划 ───────────────────────────────────────────────────────
  1. [破坏性/静默错误] 把 create_refund 调用中 amount 的值乘以 0.01（元 → 分）
      影响 4 次调用，调用方: finance-agent, support-agent
      换算: 元 → 分（× 0.01）
  2. [破坏性/静默错误] 把 search_orders 调用参数里的 scope 改名为 channel
      影响 3 次调用，调用方: support-agent, finance-agent
  3. [破坏性/行为变化] 复核 get_user_profile 的调用方策略：权限/副作用声明已变，需要审批或沙箱
      影响 3 次调用，调用方: support-agent, report-agent
  4. [破坏性/显式失败] 给 search_orders 的每次调用补上必填参数 limit
      影响 2 次调用，调用方: support-agent, finance-agent
  5. [破坏性/显式失败] 停止调用已删除的工具 legacy_export，改用替代工具
      影响 1 次调用，调用方: report-agent
  6. [破坏性/显式失败] 把 list_invoices 的参数 status 改为新枚举允许的值
      影响 1 次调用，调用方: finance-agent
  7. [警告/行为变化] 为 create_refund 的参数 notify 显式传值，消除默认值歧义
      影响 4 次调用，调用方: finance-agent, support-agent
  8. [警告/行为变化] 复核 create_refund 的描述改动是否改变了工具选择行为
      影响 4 次调用，调用方: finance-agent, support-agent
  9. [警告/行为变化] 复核 get_user_profile 的描述改动是否改变了工具选择行为
      影响 3 次调用，调用方: support-agent, report-agent
```

**同一份数据，两个视角。** diff 报了 7 条破坏性变更；impact 告诉你真正影响你的是 6 条，其中 2 条是**静默错误**（`MC021` 量纲漂移 + `MC012` 参数改名被静默忽略），1 条是权限变更。

### `mcpimpact plan` —— 可直接贴进 PR 的迁移计划

```bash
node src/cli.mjs plan --old ... --new ... --trace ...
```

```
════════════════════════════════════════════════════════════
 MCP 消费侧迁移计划
════════════════════════════════════════════════════════════

  1. 把 create_refund 调用中 amount 的值乘以 0.01（元 → 分）
     规则 MC021 · breaking · 影响 4 次调用
     换算 元 → 分（× 0.01）
     调用方 finance-agent, support-agent
     说明 JSON Schema 完全兼容，schema diff 检测不到这一条。历史调用里 amount 的值需乘以 0.01（元 → 分）才能保持语义不变

  2. 把 search_orders 调用参数里的 scope 改名为 channel
     规则 MC012 · breaking · 影响 3 次调用
     调用方 support-agent, finance-agent
     说明 把调用参数里的 scope 改名为 channel

  3. 复核 get_user_profile 的调用方策略：权限/副作用声明已变，需要审批或沙箱
     规则 MC030 · breaking · 影响 3 次调用
     调用方 support-agent, report-agent
     说明 该工具现在可能产生副作用；检查调用它的 agent 是否需要审批或沙箱
```

### `mcpimpact verify` —— 独立校验层

```bash
node src/cli.mjs verify --new examples/fixtures/new-surface.json --trace examples/fixtures/trace.json
```

```
── 调用历史校验（新 schema）─────────────────────────────────────────
 通过 14 / 18，失败 4
   ✗ c05 (search_orders @ support-agent)
       args.limit: 缺少必填参数
   ✗ c08 (search_orders @ finance-agent)
       args.limit: 缺少必填参数
   ✗ c11 (list_invoices @ finance-agent)
       args.status: 值 "paid" 不在允许的枚举 ["draft","issued","void"] 内
   ✗ c16 (legacy_export @ report-agent)
       工具 legacy_export 不在新 surface 中
```

---

## 命令参考

| 命令 | 用途 |
|---|---|
| `mcpimpact diff --old A --new B` | 只做工具表面差异（对标 schema diff 类工具） |
| `mcpimpact impact --old A --new B --trace T` | **消费侧影响分析（核心）** |
| `mcpimpact plan --old A --new B --trace T` | 只输出迁移计划 |
| `mcpimpact verify --new B --trace T` | 用当前 schema 校验历史调用还能不能跑 |
| `mcpimpact rules` | 列出全部规则 |
| `mcpimpact gate --old A --new B [--trace T] [--lock L]` | **CI 门禁：三层结论 + 退出码**（v0.2.0） |
| `mcpimpact approve --old A --new B --lock L --key K` | 对一次变更签署审批（Ed25519）（v0.2.0） |
| `mcpimpact ledger --lock L` | 查看 / 校验审批账本（v0.2.0） |
| `mcpimpact lock --old A --server <id> --quorum <n>` | 创建或更新契约锁文件（v0.2.0） |
| `mcpimpact registry <server-id> [--versions]` | 查官方 MCP registry 的 server 版本（v0.2.0） |

常用选项：

| 选项 | 说明 |
|---|---|
| `--format text\|json\|markdown` | 输出格式，markdown 可直接贴 PR |
| `--out <path>` | 写到文件而不是 stdout |
| `--samples <n>` | 每条影响展示的样例调用数（默认 3） |
| `--fail-on any\|breaking\|silent\|none` | 什么情况算失败，控制 CI 门禁严格度 |
| `--quiet` | 不打印报告，只用退出码 |
| `--lock <path>` | 契约锁文件路径（`gate` / `approve` / `ledger` / `lock`） |
| `--key <path>` | 审批人私钥（Ed25519 PEM，`approve` 用） |
| `--code <MCxxx>` | 只批准这一条规则码的变更（可重复指定） |
| `--quorum <n>` | 法定人数（默认 1） |
| `--without-lock open\|closed` | 没有锁文件时放行（默认）还是一律阻断 |
| `--show-all` | 报告里也列出与本次消费方无关的变更 |

**退出码**：`0` 通过 / `1` 发现问题 / `2` 用法错误 / `3` 证据不可信。可直接用于 CI 门禁。

> `3` 是 v0.2.0 新增的语义：签名验不过、哈希链断裂这类情况，红灯的结论本身不值得信，必须和「确实发现了破坏性变更」分开。

### 典型 CI 用法

```yaml
# 每次 server 升级后，跑一次消费侧影响分析
- name: mcpimpact
  run: |
    node src/cli.mjs impact \
      --old snapshots/tools-v2.3.0.json \
      --new  snapshots/tools-v2.4.0.json \
      --trace traces/agent-calls-30d.json \
      --format markdown --out impact-report.md

# 只在出现静默错误时阻断（静默错误最贵）
- name: mcpimpact impact
  run: node src/cli.mjs impact --old ... --new ... --trace ... --fail-on silent

# v0.2.0：带审批账本的完整门禁
- name: mcpimpact gate
  run: |
    node src/cli.mjs gate \
      --old snapshots/tools-v2.3.0.json \
      --new snapshots/tools-v2.4.0.json \
      --trace traces/agent-calls-30d.json \
      --lock mcpimpact.lock.json
```

---

## 输入格式

### `--old` / `--new`：工具表面快照

三种形态都接受：

```jsonc
// 1. 原始 JSON-RPC 响应
{ "jsonrpc": "2.0", "id": 1, "result": { "tools": [ /* ... */ ] } }
// 2. { tools: [...] }
{ "tools": [ /* ... */ ] }
// 3. 裸数组
[ /* ... */ ]
```

单个工具的形态遵循 MCP tools 规范：

```jsonc
{
  "name": "create_refund",
  "description": "为已支付订单创建退款申请。amount 为退款金额（元）。",
  "inputSchema": {
    "type": "object",
    "properties": {
      "amount": { "type": "number", "description": "退款金额（元）" },
      "reason": { "type": "string", "enum": ["customer", "duplicate"] }
    },
    "required": ["order_id", "amount"]
  },
  "annotations": { "readOnlyHint": false, "destructiveHint": false }
}
```

### `--trace`：调用历史

四种形态都接受：

```jsonc
// 1. MCP JSON-RPC 消息流
[{ "jsonrpc": "2.0", "id": 7, "method": "tools/call",
   "params": { "name": "search", "arguments": { "q": "x" } } }]
// 2. 简化数组
[{ "tool": "search", "args": { "q": "x" } }]
// 3. 包装对象
{ "calls": [ /* ... */ ] }
// 4. 带上下文
[{ "tool": "search", "args": { "q": "x" }, "agent": "support-agent", "at": "2026-12-09T09:00:12Z" }]
```

`agent` 字段是可选的，但**强烈建议提供**：它是「静态依赖 vs 动态依赖」的分析基础。报告中会按调用方拆出各自的影响面。

---

## 规则表

| 规则 | 类型 | 严重度 | 失败模式 | 含义 |
|---|---|---|---|---|
| `MC001` | structural | 破坏性 | 显式失败 | 工具被删除 |
| `MC002` | structural | 安全 | — | 新增工具 |
| `MC003` | structural | 破坏性 | 显式失败 | 工具被重命名 |
| `MC010` | structural | 破坏性 | 显式失败 | 新增必填参数 |
| `MC011` | structural | 安全 | — | 必填参数被移除 |
| `MC012` | structural | 破坏性 | 静默错误 / 显式失败 | 参数被重命名 |
| `MC013` | structural | 破坏性 | 显式失败 | 参数类型收窄 |
| `MC014` | structural | 安全 | — | 参数类型放宽 |
| `MC015` | structural | 破坏性 | 显式失败 | 枚举值被移除 |
| `MC016` | structural | 警告 | 行为变化 | 枚举值被新增 |
| `MC017` | structural | 破坏性 | 显式失败 | 数值下界收紧 |
| `MC018` | structural | 破坏性 | 显式失败 | 数值上界收紧 |
| `MC019` | structural | 安全 | — | 可选参数被移除 |
| `MC01A` | structural | 破坏性 | 显式失败 | 新增 `additionalProperties: false` |
| `MC01B` | structural | 警告 | 行为变化 | `outputSchema` 变更 |
| `MC01C` | structural | 安全 | — | 新增可选参数 |
| `MC020` | semantic | 警告 | 行为变化 | 工具描述被改写 |
| `MC021` | semantic | **破坏性** | **静默错误** | **量纲漂移** |
| `MC022` | semantic | 警告 | 行为变化 | 默认值改变 |
| `MC023` | semantic | 警告 | 行为变化 | 单位声明变化或消失 |
| `MC030` | permission | 破坏性 | 行为变化 | 只读声明被撤销 |
| `MC031` | permission | 破坏性 | 行为变化 | 新增破坏性操作声明 |
| `MC032` | permission | 警告 | 行为变化 | 幂等性声明改变 |

`MC003` / `MC012` 标注为「推断」，因为它们基于相似度启发式（属性集合 Jaccard + 描述 token 相似度），不是确定性的。报告里会明确区分 `certain` 与 `inferred`。

---

## 作为库使用

```js
import { analyzeImpact, normalizeSurface, normalizeTrace, renderText } from 'mcpimpact';

const oldSurface = normalizeSurface(oldToolsListJson);
const newSurface = normalizeSurface(newToolsListJson);
const trace = normalizeTrace(callsJson);

const result = analyzeImpact(oldSurface, newSurface, trace, { maxSamples: 3 });

console.log(result.summary.risk.level);        // 'critical' | 'high' | 'medium' | 'low'
console.log(result.summary.affectedCalls);     // 12
console.log(result.summary.noiseRatio);        // 0.1818 —— 多少变更与你无关
console.log(result.summary.hasSilentCorruption); // true —— 有没有静默错误

for (const imp of result.impacts) {
  console.log(imp.code, imp.tool, imp.failureMode, imp.affectedCount);
}

console.log(renderText(result));
```

v0.2.0 新增的门禁 API（同样可以直接当库用）：

```js
import {
  evaluateGate, gateExitCode, renderGate,
  createLock, withLedger, createApproval, appendApproval, verifyLedger,
} from 'mcpimpact';

const result = evaluateGate({ oldSurface, newSurface, trace, lock });

console.log(result.verdict);          // 'PASS' | 'BLOCKED' | 'EVIDENCE_UNTRUSTED'
console.log(result.evidence.trusted); // 账本本身可不可信
console.log(result.summary.stale);    // 批准过期（server 又改了一次）的条数
console.log(result.summary.noiseRatio); // 与我无关的变更占比
console.log(gateExitCode(result));     // 0 / 1 / 2 / 3

console.log(renderGate(result));
```

完整 API 见 [`src/index.mjs`](src/index.mjs)，共 **93 个导出**（v0.1.0 是 52 个）。

---

## 已知限制

诚实地说清楚边界：

1. **量纲检测依赖文本**。`MC021` 靠解析参数 `description` 里的括号单位（如「退款金额（元）」）或 schema 的 `x-unit` 扩展字段。工具作者不写单位，就检测不到——**工具侧补一句单位声明是最高性价比的配合**。工具级「以 X 为单位」的全局声明会被降级为 `inferred`，因为它可能张冠李戴到别的字段上。

2. **量纲词典是内置的**。目前覆盖人民币金额、时长、数据大小、长度、比率五类。业务专用单位（如「标准工时」「积分」）需要扩展 `src/units.mjs` 的 `UNIT_GROUPS`。

3. **调用历史需要你自己提供**。本工具不代理 MCP 流量——代理是 `mcpscope` 之类工具的职责。本工具只做分析。要拿到调用历史，可以从 agent 平台的日志导出一份 JSON。

4. **重命名是推断的**。工具改名、参数改名都基于相似度启发式。报告会标注 `inferred`，但仍需人工确认。

5. **不做运行时验证**。本工具分析的是「如果 server 升级到新 schema 会怎样」，不是「实际调用会怎样」。真正的端到端验证需要跑一遍回放。

6. **v0.2.0 的门禁与审批流有独立边界**。审批人私钥分发、账本文件本身的访问控制都不在本工具范围内（信任根是 git，不是密码学）。详见 [边界与已知限制（v0.2.0 新增部分）](#边界与已知限制v020-新增部分)。

---

## 项目结构

```
mcpimpact/
├── src/
│   ├── json-schema.mjs   JSON Schema 子集原语（类型兼容、枚举、边界、值校验）
│   ├── surface.mjs       tools/list 归一化
│   ├── units.mjs         量纲词典与单位提取
│   ├── semantic.mjs      描述 diff + 量纲漂移检测
│   ├── changes.mjs       变更检测引擎（23 条规则）
│   ├── trace.mjs         调用历史归一化与聚合
│   ├── impact.mjs        影响分析核心（变更 × 调用 = 影响）
│   ├── report.mjs        text / json / markdown 渲染
│   ├── ledger.mjs        审批账本：指纹 / Ed25519 签名 / 哈希链（纯叶子模块）
│   ├── lockfile.mjs      契约锁文件：基线 + 账本 + 链头外锚（纯叶子模块）
│   ├── gate.mjs          门禁决策引擎：三层结论 + 退出码分级
│   ├── gate-report.mjs   门禁报告渲染（text / markdown）
│   ├── registry.mjs      官方 MCP registry 客户端（版本解析器，非信任根）
│   ├── cli.mjs           命令行入口（10 个子命令）
│   └── index.mjs         公开 API（93 个导出）
├── test/                 13 个测试文件，280 个用例
├── examples/
│   ├── demo.mjs          v0.1.0：7 个场景的离线端到端演示
│   ├── demo-gate.mjs     v0.2.0：门禁流程 5 场景演示（20 条断言）
│   ├── make-fixtures.mjs 生成门禁流程用的 fixture
│   └── fixtures/         old-surface / new-surface / trace / gate-v1~v3
├── scripts/
│   └── check-rules-sync.mjs  README ↔ 代码 自动对账（规则表/命令表/用例数/导出数/退出码）
├── research/             调研原始数据（见上层 research/ 目录）
├── ARCHITECTURE.md       架构与设计决策
└── package.json
```

架构与设计决策详见 [`ARCHITECTURE.md`](ARCHITECTURE.md)。

## License

MIT
