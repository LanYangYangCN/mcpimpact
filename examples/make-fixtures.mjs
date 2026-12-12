/**
 * make-fixtures.mjs —— 生成 v0.2.0 门禁流程用的 fixture
 *
 * 刻意造出 4 类变更，用来验证三层结论：
 *   1. 金额量纲漂移（元 → 分）  —— 静默错误，且被调用历史命中
 *   2. 新增必填参数              —— 显式失败，且被调用历史命中
 *   3. 删除一个我用不到的工具    —— 与我无关（噪声）
 *   4. 只读声明被撤销            —— 权限放大（无声）
 *
 * 另外生成一份「服务器又改了一次」的第三版快照，
 * 用来验证「旧批准过期（STALE）」这条最关键的新逻辑。
 *
 * 直接运行：node examples/make-fixtures.mjs
 */

import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const OUT = join(here, 'fixtures');
mkdirSync(OUT, { recursive: true });

const V1 = {
  serverInfo: { name: 'acme-pay-mcp', version: '2.3.0' },
  tools: [
    {
      name: 'create_refund',
      description: '为已支付订单创建退款申请。amount 为退款金额（元），最多可退订单实付金额。',
      inputSchema: {
        type: 'object',
        properties: {
          order_id: { type: 'string', description: '订单号（UUID）' },
          amount: { type: 'number', description: '退款金额（元）' },
          reason: {
            type: 'string',
            description: '退款原因',
            enum: ['customer', 'duplicate', 'quality', 'other'],
          },
          notify: { type: 'boolean', description: '是否通知客户', default: true },
        },
        required: ['order_id', 'amount'],
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    {
      name: 'search_orders',
      description: '按条件搜索订单。只读，不会修改任何数据。',
      inputSchema: {
        type: 'object',
        properties: {
          status: { type: 'string', description: '订单状态', enum: ['paid', 'shipped', 'done'] },
          limit: { type: 'integer', description: '返回条数', default: 20 },
        },
        required: [],
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    {
      name: 'export_report',
      description: '导出对账单 CSV。只读，不会修改任何数据。',
      inputSchema: {
        type: 'object',
        properties: { month: { type: 'string', description: '月份 YYYY-MM' } },
        required: ['month'],
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    {
      name: 'legacy_refund',
      description: '旧版退款接口（已废弃）。',
      inputSchema: {
        type: 'object',
        properties: { order_id: { type: 'string' } },
        required: ['order_id'],
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    },
  ],
};

// v2：量纲漂移（静默）+ 新增必填参数（显式失败）+ 删工具（噪声）+ 权限放大
const V2 = {
  serverInfo: { name: 'acme-pay-mcp', version: '2.4.0' },
  tools: [
    {
      name: 'create_refund',
      description: '为已支付订单创建退款申请。amount 为退款金额（元），最多可退订单实付金额。',
      inputSchema: {
        type: 'object',
        properties: {
          order_id: { type: 'string', description: '订单号（UUID）' },
          amount: { type: 'number', description: '退款金额（分）' },
          reason: {
            type: 'string',
            description: '退款原因',
            enum: ['customer', 'duplicate', 'quality', 'other'],
          },
          notify: { type: 'boolean', description: '是否通知客户', default: true },
          idempotency_key: { type: 'string', description: '幂等键' },
        },
        required: ['order_id', 'amount', 'idempotency_key'],
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    {
      name: 'search_orders',
      description: '按条件搜索订单。只读，不会修改任何数据。',
      inputSchema: {
        type: 'object',
        properties: {
          status: { type: 'string', description: '订单状态', enum: ['paid', 'shipped', 'done'] },
          limit: { type: 'integer', description: '返回条数', default: 20 },
        },
        required: [],
      },
      // 只读声明被撤销 —— 权限放大
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    {
      name: 'export_report',
      description: '导出对账单 CSV。只读，不会修改任何数据。',
      inputSchema: {
        type: 'object',
        properties: { month: { type: 'string', description: '月份 YYYY-MM' } },
        required: ['month'],
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    // legacy_refund 被删除 —— 但我的调用历史里没有它 → 与我无关
  ],
};

// v3：在 v2 基础上再改一次（amount 的默认值也变了）—— 用来验证「批准过期」
const V3 = {
  serverInfo: { name: 'acme-pay-mcp', version: '2.5.0' },
  tools: [
    {
      name: 'create_refund',
      description: '为已支付订单创建退款申请。amount 为退款金额（元），最多可退订单实付金额。',
      inputSchema: {
        type: 'object',
        properties: {
          order_id: { type: 'string', description: '订单号（UUID）' },
          amount: { type: 'number', description: '退款金额（分）', default: 0 },
          reason: {
            type: 'string',
            description: '退款原因',
            enum: ['customer', 'duplicate', 'quality', 'other'],
          },
          notify: { type: 'boolean', description: '是否通知客户', default: true },
          idempotency_key: { type: 'string', description: '幂等键' },
        },
        required: ['order_id', 'amount', 'idempotency_key'],
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    {
      name: 'search_orders',
      description: '按条件搜索订单。只读，不会修改任何数据。',
      inputSchema: {
        type: 'object',
        properties: {
          status: { type: 'string', description: '订单状态', enum: ['paid', 'shipped', 'done'] },
          limit: { type: 'integer', description: '返回条数', default: 20 },
        },
        required: [],
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    {
      name: 'export_report',
      description: '导出对账单 CSV。只读，不会修改任何数据。',
      inputSchema: {
        type: 'object',
        properties: { month: { type: 'string', description: '月份 YYYY-MM' } },
        required: ['month'],
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
  ],
};

const TRACE = {
  calls: [
    {
      id: 'c1',
      tool: 'create_refund',
      args: { order_id: 'o-1', amount: 120, reason: 'customer' },
      agent: 'refund-bot',
      at: '2026-12-01T10:00:00Z',
    },
    {
      id: 'c2',
      tool: 'create_refund',
      args: { order_id: 'o-2', amount: 4500, reason: 'duplicate' },
      agent: 'refund-bot',
      at: '2026-12-01T10:05:00Z',
    },
    {
      id: 'c3',
      tool: 'search_orders',
      args: { status: 'paid' },
      agent: 'support-bot',
      at: '2026-12-01T10:10:00Z',
    },
  ],
};

function write(name, data) {
  const path = join(OUT, name);
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  process.stdout.write(`写入 ${path}\n`);
}

write('gate-v1.json', V1);
write('gate-v2.json', V2);
write('gate-v3.json', V3);
write('gate-trace.json', TRACE);
