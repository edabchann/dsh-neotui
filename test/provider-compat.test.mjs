import test from 'node:test';
import assert from 'node:assert/strict';
import { compatOptions, supportsCompat } from '../src/provider-compat.js';

const CHAT = 'openai-completions';
const RESP = 'openai-responses';
const ANTH = 'anthropic-messages';
const GOOGLE = 'google-generative-ai';

// The 0.2 profile has 26 fields; 0.3 adds two Chat switches, a prompt
// cache mode, and three Anthropic switches. Only scalar choices are shown.
const chat = [
  'supportsStore', 'supportsDeveloperRole', 'supportsUsageInStreaming', 'supportsFinishReason',
  'maxTokensField', 'requiresToolResultName', 'requiresAssistantAfterToolResult',
  'requiresThinkingAsText', 'requiresReasoningContentOnAssistantMessages',
  'supportsThinkingTokenBudget', 'thinkingTokenBudgetField', 'supportsStrictMode',
];
const anth = [
  'supportsEagerToolInputStreaming', 'supportsTemperature', 'forceAdaptiveThinking',
  'allowEmptySignature', 'supportsStrictTools',
];
const newChat = ['requiresNonNullAssistantContent', 'requiresToolsWithToolHistory'];
const newAnth = ['supportsMessageThreads', 'supportsMidConvoSystemMessages', 'supportsMidConvoToolChanges'];
const previous = new Map([
  ...[...chat, ...anth, 'supportsReasoningEffort', 'supportsMaxOutputTokens', 'supportsLongCacheRetention',
    'supportsCacheControlOnTools'].map(key => [`compat.${key}`, { type: 'boolean' }]),
  ['compat.maxTokensField', { type: 'union', values: ['max_completion_tokens', 'max_tokens'] }],
  ['compat.thinkingTokenBudgetField', { type: 'union', values: ['thinking_token_budget', 'thinking_budget', 'thinking_budget_tokens'] }],
  ['compat.thinkingFormat', { type: 'union', values: ['openai', 'deepseek'] }],
  ['compat.cacheControlFormat', { type: 'union', values: ['anthropic'] }],
  ['compat.vllmPriority', { type: 'number' }],
  ['compat.chatTemplateArgs', { type: 'dict' }],
  ['compat.chatTemplateKwargs', { type: 'dict' }],
]);
const current = new Map([
  ...previous,
  ...[...newChat, ...newAnth].map(key => [`compat.${key}`, { type: 'boolean' }]),
  ['compat.promptCacheKeyMode', { type: 'union', values: ['auto', 'enabled', 'disabled'] }],
]);

test('Host schemas bound the available choices for each explicit pi-ai protocol', () => {
  assert.equal(previous.size, 26);
  assert.equal(current.size, 32);
  for (const fields of [previous, current]) {
    const expected = {
      [CHAT]: fields === current ? [...chat, ...newChat] : chat,
      [RESP]: ['supportsMaxOutputTokens', 'supportsDeveloperRole', 'supportsStrictMode'],
      [ANTH]: fields === current ? [...anth, ...newAnth] : anth,
      [GOOGLE]: fields === current ? ['supportsStrictMode'] : [],
    };
    for (const [api, names] of Object.entries(expected)) {
      const choices = compatOptions(api, fields);
      assert.deepEqual(choices.map(o => o.key).sort(), names.map(name => `compat.${name}`).sort(), api);
      for (const choice of choices) {
        assert.ok(choice.label && choice.hint);
        assert.deepEqual(choice.values, fields.get(choice.key).values ?? [true, false]);
      }
    }
  }
});

test('choice enums match the advertised values; unknown, withheld and incomplete fields stay hidden', () => {
  const fields = new Map([
    ['compat.maxTokensField', { type: 'union', values: ['max_tokens'] }],
    ['compat.thinkingTokenBudgetField', { type: 'union', values: [] }],
    ['compat.sessionAffinityFormat', { type: 'union', values: ['openai'] }],
    ['compat.sendSessionAffinityHeaders', { type: 'boolean' }],
    ['compat.future', { type: 'boolean' }],
    ['compat.supportsStore', { type: 'number' }],
  ]);
  assert.deepEqual(compatOptions(CHAT, fields).map(o => [o.key, o.values]), [['compat.maxTokensField', ['max_tokens']]]);
  assert.deepEqual(compatOptions(CHAT), []);
  assert.deepEqual(compatOptions('', current), []);
  assert.deepEqual(compatOptions('new-protocol', current), []);
});

test('protocol switch filtering preserves unknowns and applies gates to existing cache and reasoning controls', () => {
  for (const api of [CHAT, RESP, ANTH, GOOGLE]) {
    for (const key of ['thinkingFormat', 'supportsReasoningEffort', 'cacheControlFormat', 'chatTemplateArgs', 'chatTemplateKwargs', 'vllmPriority']) {
      assert.equal(supportsCompat(api, key), api === CHAT, key);
    }
    assert.equal(supportsCompat(api, 'promptCacheKeyMode'), [CHAT, RESP].includes(api));
    assert.equal(supportsCompat(api, 'supportsLongCacheRetention'), api !== GOOGLE);
    assert.equal(supportsCompat(api, 'supportsCacheControlOnTools'), api === ANTH);
    assert.equal(supportsCompat(api, 'futureField'), true);
  }
  assert.equal(supportsCompat('', 'supportsStore'), true);
  assert.equal(supportsCompat('new-api', 'supportsStore'), true);
  assert.equal(supportsCompat(ANTH, 'supportsMidConvoSystemMessages'), true);
  assert.equal(supportsCompat(CHAT, 'supportsMidConvoSystemMessages'), false);
});

test('catalog-only protocols retain accepted shared fields but hide ignored switches', () => {
  for (const api of ['azure-openai-responses', 'openai-codex-responses']) {
    assert.equal(supportsCompat(api, 'supportsMaxOutputTokens'), true);
    assert.ok(!compatOptions(api, current).some(o => o.key === 'compat.supportsMaxOutputTokens'));
    assert.equal(supportsCompat(api, 'promptCacheKeyMode'), true);
  }
  for (const api of ['google-vertex', GOOGLE, 'mistral-conversations']) {
    assert.equal(supportsCompat(api, 'supportsStrictMode', previous), false);
    assert.equal(supportsCompat(api, 'supportsStrictMode', current), true);
  }
  assert.equal(supportsCompat('bedrock-converse-stream', 'supportsStrictMode', previous), true);
});
