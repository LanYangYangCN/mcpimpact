/**
 * surface.mjs —— MCP 工具表面（tools/list）的归一化（纯叶子模块）
 *
 * 只依赖标准库与 json-schema.mjs，不 import 任何其他内部模块。
 *
 * 输入有两种常见形态：
 *   1. 原始 JSON-RPC 响应：{ jsonrpc, id, result: { tools: [...] } }
 *   2. 直接的 tools 数组，或 { tools: [...] }
 * 统一归一化成 Surface，便于做稳定的 diff。
 */

import { isPlainObject } from './json-schema.mjs';

/**
 * 归一化工具表面。
 *
 * @param {*} raw 原始 tools/list 载荷
 * @param {{server?: {name?: string, version?: string}}} [meta] server 元信息
 * @returns {{server: {name: string, version: string}, tools: Array}}
 */
export function normalizeSurface(raw, meta = {}) {
  const tools = extractTools(raw);
  const serverMeta = normalizeServerMeta(raw, meta);
  return {
    server: serverMeta,
    tools: tools.map((t) => normalizeTool(t)).filter(Boolean),
  };
}

/**
 * 从各种载荷形态里把 tools 数组抠出来。
 */
export function extractTools(raw) {
  if (Array.isArray(raw)) return raw.filter(isPlainObject);
  if (!isPlainObject(raw)) return [];
  if (Array.isArray(raw.tools)) return raw.tools.filter(isPlainObject);
  if (isPlainObject(raw.result) && Array.isArray(raw.result.tools)) {
    return raw.result.tools.filter(isPlainObject);
  }
  // MCP server 的 capabilities 也可能挂在这里
  if (isPlainObject(raw.capabilities) && isPlainObject(raw.capabilities.tools)) {
    return [];
  }
  return [];
}

/**
 * 提取 server 元信息。优先取载荷里的，其次取调用方传入的。
 */
function normalizeServerMeta(raw, meta) {
  const out = { name: '', version: '' };
  if (isPlainObject(raw)) {
    if (isPlainObject(raw.serverInfo)) {
      out.name = typeof raw.serverInfo.name === 'string' ? raw.serverInfo.name : '';
      out.version = typeof raw.serverInfo.version === 'string' ? raw.serverInfo.version : '';
    }
    if (isPlainObject(raw.result) && isPlainObject(raw.result.serverInfo)) {
      if (!out.name) out.name = typeof raw.result.serverInfo.name === 'string' ? raw.result.serverInfo.name : '';
      if (!out.version) out.version = typeof raw.result.serverInfo.version === 'string' ? raw.result.serverInfo.version : '';
    }
  }
  if (!out.name && meta && typeof meta.server?.name === 'string') out.name = meta.server.name;
  if (!out.version && meta && typeof meta.server?.version === 'string') out.version = meta.server.version;
  return out;
}

/**
 * 归一化单个工具定义。
 *
 * 保留的字段：
 *   name / description / inputSchema / outputSchema / annotations
 *   extra —— 未识别的顶层字段（保留原始键名，用于"新 schema 加了什么"的提示）
 */
export function normalizeTool(tool) {
  if (!isPlainObject(tool)) return null;
  const name = typeof tool.name === 'string' ? tool.name : '';
  if (!name) return null;

  const inputSchema = isPlainObject(tool.inputSchema)
    ? tool.inputSchema
    : { type: 'object', properties: {} };

  const known = new Set(['name', 'description', 'inputSchema', 'outputSchema', 'annotations', 'title']);
  const extra = {};
  for (const [k, v] of Object.entries(tool)) {
    if (!known.has(k)) extra[k] = v;
  }

  return {
    name,
    description: typeof tool.description === 'string' ? tool.description : '',
    inputSchema,
    outputSchema: isPlainObject(tool.outputSchema) ? tool.outputSchema : null,
    annotations: normalizeAnnotations(tool.annotations),
    extra,
  };
}

/**
 * 归一化 MCP annotations。缺失的 hint 一律为 null（而不是 false），
 * 因为 false 与"未声明"在语义上不同：未声明意味着没有承诺只读。
 */
export function normalizeAnnotations(annotations) {
  if (!isPlainObject(annotations)) {
    return { readOnlyHint: null, destructiveHint: null, idempotentHint: null, openWorldHint: null };
  }
  const pick = (key) => (typeof annotations[key] === 'boolean' ? annotations[key] : null);
  return {
    readOnlyHint: pick('readOnlyHint'),
    destructiveHint: pick('destructiveHint'),
    idempotentHint: pick('idempotentHint'),
    openWorldHint: pick('openWorldHint'),
  };
}

/**
 * 建立工具名 → 工具 的索引。
 */
export function indexTools(surface) {
  const map = new Map();
  for (const tool of surface.tools || []) {
    map.set(tool.name, tool);
  }
  return map;
}

/**
 * 判断两个表面是否"同一个 server"。
 */
export function sameServer(a, b) {
  if (!a?.server || !b?.server) return true; // 信息不足时不阻断
  return a.server.name === b.server.name;
}

/**
 * 统计表面规模，用于报告头。
 */
export function surfaceStats(surface) {
  const tools = surface?.tools || [];
  let requiredTotal = 0;
  let propTotal = 0;
  for (const tool of tools) {
    const props = tool.inputSchema?.properties || {};
    propTotal += Object.keys(props).length;
    const req = Array.isArray(tool.inputSchema?.required) ? tool.inputSchema.required : [];
    requiredTotal += req.length;
  }
  return {
    toolCount: tools.length,
    propertyCount: propTotal,
    requiredCount: requiredTotal,
    server: surface?.server?.name || '(未命名 server)',
    serverVersion: surface?.server?.version || '',
  };
}
