// Read the Host's Cordis graph, not a separately installed SDK. Only walk
// provider-owned paths; e.g. a model's compat fields need not match the route.
export function providerFields(schema, path) {
  const refs = schema?.refs;
  let node = refs?.[schema?.uid];
  for (const key of path) node = refs?.[node?.type === 'dict' || node?.type === 'array' ? node.inner : node?.dict?.[key]];
  if (!node?.dict) return null;
  const fields = new Map();
  function collect(parent, prefix = '') {
    for (const [name, id] of Object.entries(parent?.dict ?? {})) {
      const key = prefix + name;
      const field = refs[id] ?? {};
      const variants = field.type === 'union' ? field.list.map(ref => refs[ref]) : [field];
      const values = variants.filter(v => v?.type === 'const' && typeof v.value === 'string').map(v => v.value);
      const previous = fields.get(key)?.values ?? [];
      fields.set(key, { ...field, values: [...new Set([...previous, ...values])] });
      if (['compat', 'retryPolicy', 'retryPolicy.backoff'].includes(key)) {
        for (const variant of variants) collect(variant, `${key}.`);
      }
    }
  }
  collect(node);
  return fields;
}

export const ADVANCED_FIELDS = [
  ['transport', '传输方式', '仅对支持指定传输方式的端点生效'],
  ['timeoutMs', '请求超时 (ms)'],
  ['websocketConnectTimeoutMs', 'WebSocket 连接超时 (ms)'],
  ['streamIdleTimeoutMs', '流式空闲超时 (ms)'],
  ['retryPolicy.mode', '重试模式', 'normal 限次 · always 持续重试'],
  ['retryPolicy.maxRetries', '最大重试次数', '0 不重试'],
  ['retryPolicy.backoff.initialDelayMs', '重试初始等待 (ms)', '不得超过最大等待'],
  ['retryPolicy.backoff.maxDelayMs', '重试最大等待 (ms)'],
  ['retryPolicy.backoff.jitterRatio', '重试抖动比例', '0–1'],
  ['maxRequestImageBytes', '图片总预算 (字节)', '按 Base64 编码后计'],
  ['maxRequestImages', '图片数量上限'],
  ['imageOffloadCountQuantum', '每次卸载图片数', '不得大于图片数量上限'],
  ['requestImageBudgetCount', '单图预算分母', '总预算按此数量均分'],
  ['requestImagePixelBudget', '单图像素预算'],
  ['requestImageMaxDimension', '图片最长边 (像素)'],
  ['requestImageMaxBytes', '单图大小上限 (字节)'],
];

export function advancedOptions(fields, profile) {
  return ADVANCED_FIELDS.flatMap(([key, label, hint]) => {
    const node = fields?.get(key);
    if (!node) return [];
    if (key.startsWith('retryPolicy.') && !fields.get('retryPolicy.mode')?.values.length) return [];
    if (key === 'retryPolicy.maxRetries' && profile.retryPolicy?.mode === 'always') return [];
    if (node.type === 'number') return [{ key, label, hint: hint ?? '留空继承', numeric: node.meta ?? {} }];
    if (node.values.length) return [{ key, label, hint, values: node.values }];
    return [];
  });
}

export function optionNumber(text, { key, numeric: { min = 0, max = Number.MAX_SAFE_INTEGER } }) {
  if (!text.trim()) return undefined;
  const n = Number(text);
  const fractional = key === 'retryPolicy.backoff.jitterRatio';
  if (!/^\d+(?:\.\d+)?$/.test(text.trim()) || !Number.isFinite(n) || n < min || n > max || (!fractional && !Number.isSafeInteger(n))) {
    throw new Error(fractional ? '请输入 0–1 的小数' : `请输入 ${Math.ceil(min)}–${Math.floor(max)} 范围内的整数`);
  }
  return n;
}

export function providerIssue(profile, fields) {
  const fallback = key => fields?.get(key)?.meta?.default;
  const backoff = profile.retryPolicy?.backoff;
  if ((backoff?.initialDelayMs ?? fallback('retryPolicy.backoff.initialDelayMs')) > (backoff?.maxDelayMs ?? fallback('retryPolicy.backoff.maxDelayMs'))) return '重试初始等待不能超过最大等待';
  if (profile.imageOffloadCountQuantum > (profile.maxRequestImages ?? fallback('maxRequestImages'))) return '每次卸载图片数不能超过图片数量上限';
  if ((profile.requestImageBudgetCount ?? fallback('requestImageBudgetCount')) * 4 > (profile.maxRequestImageBytes ?? fallback('maxRequestImageBytes'))) return '图片总预算至少应为单图预算分母的 4 倍';
  const ids = new Set();
  for (const model of profile.models ?? []) {
    if (ids.has(model.id)) return '模型 id 重复';
    ids.add(model.id);
  }
  return null;
}

// Settings are NOT a credential store. Restrict edits to a short list of
// public metadata, never echo any value or raw parsing/Host exceptions.
const PUBLIC_HEADERS = new Set(['http-referer', 'x-title', 'x-openrouter-title', 'openai-organization', 'openai-project', 'anthropic-beta', 'openai-beta']);
export function publicHeaders(headers) {
  return Object.keys(headers ?? {}).filter(key => PUBLIC_HEADERS.has(key.toLowerCase()));
}

export function parseHeader(text) {
  const input = text.match(/^([A-Za-z-]+): *([ -~]{0,512})$/);
  const key = input?.[1].toLowerCase();
  if (!PUBLIC_HEADERS.has(key)) throw new Error('仅允许列出的公开请求头，禁止认证信息、换行或超长值');
  const value = input[2].trim();
  if (value && key === 'http-referer') {
    if (!safeEndpoint(value)) throw new Error('HTTP-Referer 仅允许不带凭据、参数或片段的公开 HTTP(S) 地址');
  }
  if (/\b(?:bearer|basic|token|api[-_]?key|secret|password)\b|(?:sk|ghp|gho)[-_]|eyJ\w+\.|\$\{/i.test(value)) throw new Error('请勿在请求头中填写凭据或变量');
  return { key, value };
}

export function safeEndpoint(value) {
  if (!/^https?:\/\//i.test(value) || /[\s?#\\]/.test(value)) return false;
  try {
    const u = new URL(value);
    return !u.username && !u.password;
  } catch { return false; }
}

export function discoveryMessage(error) {
  const detail = `${error?.code} ${error?.message}`;
  if (/401|403|CREDENTIAL|UNAUTHORIZED|FORBIDDEN/i.test(detail)) return '认证失败，请检查密钥或访问权限';
  if (/DISCOVERY_UNSUPPORTED|404|405/.test(detail)) return '端点不支持列出模型，请检查协议与地址或手动添加';
  if (/429|RATE_LIMIT/.test(detail)) return '请求受限，请稍后再试';
  if (/TIMEOUT|timed out/i.test(detail)) return '连接超时，请检查网络和端点';
  return '请检查端点、凭据与协议，或手动添加模型';
}
