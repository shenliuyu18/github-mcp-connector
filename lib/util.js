'use strict';

/**
 * 面向 MCP 工具调用的参数读取与结果序列化工具。
 * 参数错误抛 UserError，由 index.js 转成可读的 isError 结果。
 */
class UserError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UserError';
  }
}

function has(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined && obj[key] !== null;
}

function str(args, key, { required = false, def, allowEmpty = false } = {}) {
  const v = args ? args[key] : undefined;
  if (v === undefined || v === null || (v === '' && !allowEmpty)) {
    if (required) throw new UserError(`缺少必填参数 "${key}"`);
    return def;
  }
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (typeof v !== 'string') throw new UserError(`参数 "${key}" 必须是字符串`);
  return v;
}

function num(args, key, { required = false, def, min, max } = {}) {
  const v = args ? args[key] : undefined;
  if (v === undefined || v === null || v === '') {
    if (required) throw new UserError(`缺少必填参数 "${key}"`);
    return def;
  }
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n)) throw new UserError(`参数 "${key}" 必须是数字`);
  if (min !== undefined && n < min) throw new UserError(`参数 "${key}" 不能小于 ${min}`);
  if (max !== undefined && n > max) throw new UserError(`参数 "${key}" 不能大于 ${max}`);
  return n;
}

function bool(args, key, def) {
  const v = args ? args[key] : undefined;
  if (v === undefined || v === null || v === '') return def;
  if (typeof v === 'boolean') return v;
  if (v === 'true' || v === '1' || v === 1) return true;
  if (v === 'false' || v === '0' || v === 0) return false;
  throw new UserError(`参数 "${key}" 必须是布尔值`);
}

function arr(args, key) {
  const v = args ? args[key] : undefined;
  if (v === undefined || v === null) return undefined;
  if (Array.isArray(v)) return v;
  if (typeof v === 'string') {
    return v.split(',').map((s) => s.trim()).filter(Boolean);
  }
  throw new UserError(`参数 "${key}" 必须是数组或逗号分隔字符串`);
}

function obj(args, key) {
  const v = args ? args[key] : undefined;
  if (v === undefined || v === null) return undefined;
  if (typeof v === 'object' && !Array.isArray(v)) return v;
  if (typeof v === 'string') {
    try {
      const parsed = JSON.parse(v);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      /* fallthrough */
    }
  }
  throw new UserError(`参数 "${key}" 必须是 JSON 对象`);
}

/** 从对象中挑选字段，未命中的字段忽略；支持 "a.b" 形式的点路径。 */
function pick(source, keys) {
  const out = {};
  for (const key of keys) {
    if (source && source[key] !== undefined) {
      out[key] = source[key];
    } else if (key.includes('.')) {
      const value = get(source, key);
      if (value !== undefined) out[key.split('.').pop()] = value;
    }
  }
  return out;
}

/** 安全取值 a.b.c，缺失返回 undefined。 */
function get(obj, dottedPath, def) {
  let cur = obj;
  for (const part of dottedPath.split('.')) {
    if (cur === null || cur === undefined) return def;
    cur = cur[part];
  }
  return cur === undefined ? def : cur;
}

const MAX_OUTPUT_CHARS = 60000;

/** 将任意结果转成 MCP 文本内容，超长自动截断。 */
function toText(value) {
  let text;
  if (typeof value === 'string') text = value;
  else {
    try {
      text = JSON.stringify(value, null, 2);
    } catch {
      text = String(value);
    }
  }
  if (text === undefined) text = 'null';
  if (text.length > MAX_OUTPUT_CHARS) {
    const kept = text.slice(0, MAX_OUTPUT_CHARS);
    text = `${kept}\n\n...（输出已截断：完整内容 ${text.length} 字符。请缩小 per_page、增加 page 分页，或改用更精确的查询）`;
  }
  return text;
}

/** 精简列表项，避免把 GitHub 的超大对象全部塞进上下文。 */
function slim(list, mapper) {
  if (!Array.isArray(list)) return list;
  return list.map(mapper);
}

module.exports = {
  UserError,
  has,
  str,
  num,
  bool,
  arr,
  obj,
  pick,
  get,
  toText,
  slim,
};
