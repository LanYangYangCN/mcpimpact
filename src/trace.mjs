/**
 * trace.mjs —— 消费侧调用历史的归一化（纯叶子模块）
 *
 * 只依赖标准库与 json-schema.mjs，不 import 任何其他内部模块。
 *
 * 这是本项目与竞品的分水岭所需要的第二块拼图：
 *   竞品拿到的只有「old schema / new schema」；
 *   本项目还需要「我实际调过什么」——只有把两者做交集，
 *   才能回答"这次 server 升级，到底打不打得着我"。
 *
 * 支持的输入形态：
 *   1. MCP JSON-RPC 消息流：[{jsonrpc, id, method:"tools/call", params:{name, arguments}}]
 *   2. 简化数组：[{tool:"search", args:{...}}]
 *   3. 包装对象：{calls:[...]} / {toolCalls:[...]} / {entries:[...]}
 *   4. 带上下文：{tool, args, agent, at, error}
 */

import { isPlainObject } from './json-schema.mjs';

/**
 * 归一化调用轨迹。
 *
 * @param {*} raw 原始轨迹载荷
 * @returns {{calls: Array<object>, stats: object}}
 */
export function normalizeTrace(raw) {
  const rawCalls = extractCalls(raw);
  const calls = [];
  const seenIds = new Set();

  rawCalls.forEach((entry, index) => {
    const call = normalizeCall(entry, index);
    if (!call) return;
    // id 去重：重复 id 加后缀，保证引用稳定
    let id = call.id;
    let suffix = 2;
    while (seenIds.has(id)) {
      id = `${call.id}#${suffix}`;
      suffix += 1;
    }
    seenIds.add(id);
    calls.push({ ...call, id });
  });

  return { calls, stats: traceStats(calls) };
}

/**
 * 从各种载荷形态里把调用数组抠出来。
 */
export function extractCalls(raw) {
  if (Array.isArray(raw)) return raw;
  if (!isPlainObject(raw)) return [];
  for (const key of ['calls', 'toolCalls', 'entries', 'records', 'invocations', 'items']) {
    if (Array.isArray(raw[key])) return raw[key];
  }
  // JSON-RPC 批量的 result 形态
  if (Array.isArray(raw.log)) return raw.log;
  return [];
}

/**
 * 归一化单条调用记录。无法识别时返回 null。
 */
export function normalizeCall(entry, index) {
  if (!isPlainObject(entry)) return null;

  // JSON-RPC tools/call 形态
  if (entry.method === 'tools/call' && isPlainObject(entry.params)) {
    const params = entry.params;
    const name = typeof params.name === 'string' ? params.name : '';
    if (!name) return null;
    return {
      id: stringId(entry.id, index),
      tool: name,
      args: isPlainObject(params.arguments) ? params.arguments : {},
      agent: pickString(entry.agent, params.agent, params._meta?.agent),
      at: pickString(entry.at, entry.timestamp, entry.time, params.at),
      error: pickBool(entry.error, params.error, entry.isError),
      raw: entry,
    };
  }

  // 简化形态
  const tool = pickString(entry.tool, entry.name, entry.toolName, entry.tool_name);
  if (!tool) return null;
  const args = isPlainObject(entry.args)
    ? entry.args
    : isPlainObject(entry.arguments)
      ? entry.arguments
      : isPlainObject(entry.input)
        ? entry.input
        : isPlainObject(entry.params)
          ? entry.params
          : {};

  return {
    id: stringId(entry.id, index),
    tool,
    args,
    agent: pickString(entry.agent, entry.consumer, entry.caller, entry.client),
    at: pickString(entry.at, entry.timestamp, entry.time),
    error: pickBool(entry.error, entry.isError, entry.failed),
    raw: entry,
  };
}

/**
 * 工具名 → 调用列表 的索引。
 */
export function indexCallsByTool(trace) {
  const map = new Map();
  for (const call of trace.calls || []) {
    if (!map.has(call.tool)) map.set(call.tool, []);
    map.get(call.tool).push(call);
  }
  return map;
}

/**
 * 调用的稳定指纹（用于把重复调用聚合成"一次调用模式 + 次数"）。
 */
export function callFingerprint(call) {
  return `${call.tool}::${stableStringify(call.args)}`;
}

/**
 * 稳定序列化：对象键按字典序，保证同样内容得到同样指纹。
 */
export function stableStringify(value) {
  if (value === undefined) return 'undefined';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((v) => stableStringify(v)).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

/**
 * 聚合同一模式的历史调用。
 *
 * @returns {Map<string, {tool: string, args: object, count: number, callIds: string[], agents: string[], errors: number}>}
 */
export function aggregateCalls(calls) {
  const map = new Map();
  for (const call of calls) {
    const key = callFingerprint(call);
    if (!map.has(key)) {
      map.set(key, {
        tool: call.tool,
        args: call.args,
        count: 0,
        callIds: [],
        agents: [],
        errors: 0,
      });
    }
    const agg = map.get(key);
    agg.count += 1;
    agg.callIds.push(call.id);
    if (call.agent && !agg.agents.includes(call.agent)) agg.agents.push(call.agent);
    if (call.error) agg.errors += 1;
  }
  return map;
}

/**
 * 轨迹统计。
 */
export function traceStats(calls) {
  const byTool = new Map();
  const agents = new Set();
  let errorCount = 0;
  for (const call of calls) {
    byTool.set(call.tool, (byTool.get(call.tool) || 0) + 1);
    if (call.agent) agents.add(call.agent);
    if (call.error) errorCount += 1;
  }
  return {
    callCount: calls.length,
    toolCount: byTool.size,
    agentCount: agents.size,
    errorCount,
    byTool: Object.fromEntries([...byTool.entries()].sort((a, b) => b[1] - a[1])),
  };
}

/**
 * 提取某条调用的参数值（按点分路径）。
 */
export function argValue(args, path) {
  if (!isPlainObject(args)) return undefined;
  const parts = String(path).split('.');
  let cur = args;
  for (const part of parts) {
    if (!isPlainObject(cur) && !Array.isArray(cur)) return undefined;
    cur = cur[part];
    if (cur === undefined) return undefined;
  }
  return cur;
}

/**
 * 设置某条调用的参数值（按点分路径），返回是否成功。
 */
export function setArgValue(args, path, value) {
  if (!isPlainObject(args)) return false;
  const parts = String(path).split('.');
  let cur = args;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const part = parts[i];
    if (!isPlainObject(cur[part])) cur[part] = {};
    cur = cur[part];
  }
  cur[parts[parts.length - 1]] = value;
  return true;
}

function stringId(value, index) {
  if (typeof value === 'string' && value) return value;
  // 数值 id 原样保留，方便回原始日志里按 id 检索
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return `call-${index + 1}`;
}

function pickString(...values) {
  for (const v of values) {
    if (typeof v === 'string' && v) return v;
  }
  return '';
}

function pickBool(...values) {
  for (const v of values) {
    if (typeof v === 'boolean') return v;
    if (v === 'true') return true;
    if (v === 'false') return false;
  }
  return false;
}
