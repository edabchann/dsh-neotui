// The provider schema is a union of all pi-ai profiles. A listed field still
// needs at least one model on the route whose protocol accepts that field.
const CHAT = ['openai-completions'];
const RESPONSES = ['openai-responses', 'azure-openai-responses', 'openai-codex-responses'];
const OPENAI = [...CHAT, ...RESPONSES];
const ANTHROPIC = ['anthropic-messages'];
const NEW_STRICT = ['google-generative-ai', 'google-vertex', 'mistral-conversations'];
const STRICT = [...OPENAI, 'bedrock-converse-stream', ...NEW_STRICT];
const PROTOCOLS = new Set([...STRICT, ...ANTHROPIC]);

// Entries without a label are edited elsewhere (or require a non-choice
// editor). They still participate in protocol switches. Do not expose SDK
// fields withheld by the Host, even if another protocol uses the same name.
const OPTIONS = new Map([
  ['supportsStrictMode', [STRICT, '严格工具参数', '端点接受 strict 工具参数约束']],
  ['supportsDeveloperRole', [OPENAI, '开发者角色', '推理模型可用 developer 代替 system']],
  ['supportsMaxOutputTokens', [RESPONSES, '输出上限参数', '允许发送 max_output_tokens']],
  ['supportsStore', [CHAT, '存储参数', '端点接受 store 字段，并非启用存储']],
  ['supportsUsageInStreaming', [CHAT, '流式用量统计', '允许通过 stream_options 请求用量']],
  ['supportsFinishReason', [CHAT, '流式结束原因', '关闭时从流结束状态推断 finish_reason']],
  ['maxTokensField', [CHAT, '输出上限字段', '端点读取输出 Token 上限的字段名']],
  ['requiresToolResultName', [CHAT, '工具结果需名称', '工具结果附带 name']],
  ['requiresAssistantAfterToolResult', [CHAT, '工具结果后需助手', '工具结果与下一条用户消息间补助手消息']],
  ['requiresNonNullAssistantContent', [CHAT, '助手内容不可为 null', '无文本的助手消息使用空字符串']],
  ['requiresToolsWithToolHistory', [CHAT, '工具历史需工具列表', '历史有工具调用而当前无工具时发送 tools: []']],
  ['requiresThinkingAsText', [CHAT, '思考块转为文本', '以 <thinking> 标签传递思考块']],
  ['requiresReasoningContentOnAssistantMessages', [CHAT, '助手需推理字段', '推理开启时为助手历史补空 reasoning_content']],
  ['supportsThinkingTokenBudget', [CHAT, '思考预算参数', '允许 thinking_token_budget，显式预算字段优先']],
  ['thinkingTokenBudgetField', [CHAT, '思考预算字段', '指定传递思考 Token 预算的字段名']],
  ['supportsStrictTools', [ANTHROPIC, '严格工具参数', '允许 Anthropic 严格工具参数约束']],
  ['supportsEagerToolInputStreaming', [ANTHROPIC, '流式工具输入', '允许工具设置 eager_input_streaming']],
  ['supportsTemperature', [ANTHROPIC, '温度参数', '允许发送 temperature']],
  ['forceAdaptiveThinking', [ANTHROPIC, '强制自适应思考', '忽略模型 ID，强制启用自适应思考']],
  ['allowEmptySignature', [ANTHROPIC, '允许空思考签名', '保留空签名思考块而非转为文本']],
  ['supportsMessageThreads', [ANTHROPIC, '消息线程', '端点能承接上次回复，后续仅发送新增消息']],
  ['supportsMidConvoSystemMessages', [ANTHROPIC, '对话中途系统消息', '按历史顺序保留后续 system 消息']],
  ['supportsMidConvoToolChanges', [ANTHROPIC, '对话中途工具变更', '需同时支持中途系统消息及 inline-tools 测试功能']],
  ['supportsReasoningEffort', [CHAT]],
  ['thinkingFormat', [CHAT]],
  ['chatTemplateKwargs', [CHAT]],
  ['chatTemplateArgs', [CHAT]],
  ['vllmPriority', [CHAT]],
  ['cacheControlFormat', [CHAT]],
  ['promptCacheKeyMode', [OPENAI]],
  ['supportsLongCacheRetention', [[...OPENAI, ...ANTHROPIC]]],
  ['supportsCacheControlOnTools', [ANTHROPIC]],
]);

/** Unknown keys/protocols must survive a round trip through an older client. */
export function supportsCompat(api, key, fields) {
  const option = OPTIONS.get(key);
  if (!option || !PROTOCOLS.has(api)) return true;
  if (!option[0].includes(api)) return false;
  // 0.2 already had supportsStrictMode for OpenAI/Bedrock, but its Google
  // and Mistral gates were empty. Only 0.3 also has promptCacheKeyMode.
  return key !== 'supportsStrictMode' || !NEW_STRICT.includes(api) || !fields || fields.has('compat.promptCacheKeyMode');
}

/** Only advertise choices verified against both the API and the Host schema. */
export function compatOptions(api, fields) {
  if (!fields || !PROTOCOLS.has(api)) return [];
  const options = [];
  for (const [name, [, label, hint]] of OPTIONS) {
    if (!label || !supportsCompat(api, name, fields)) continue;
    // These two protocols accept the shared schema but ignore this parameter.
    if (name === 'supportsMaxOutputTokens' && api !== 'openai-responses') continue;
    const key = `compat.${name}`;
    const node = fields.get(key);
    const values = node?.type === 'boolean' ? [true, false] : node?.values;
    if (!Array.isArray(values) || !values.length) continue;
    if (node.type !== 'boolean' && !values.every(v => typeof v === 'string' && v)) continue;
    options.push({ key, label, hint, values: [...values] });
  }
  return options;
}
