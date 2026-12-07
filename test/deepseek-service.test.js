'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const DeepSeekService = require('../src/services/ai/deepseek-service');
const { assertProvider } = require('../src/services/ai/provider-contract');
const { createProviderRegistry } = require('../src/services/ai/provider-registry');

function createStubClient() {
  const calls = [];
  return {
    calls,
    client: {
      chat: {
        completions: {
          create: async (params) => {
            calls.push(params);
            if (params.stream) {
              return (async function* () {
                yield { choices: [{ delta: { reasoning_content: 'thinking...' } }] };
                yield { choices: [{ delta: { content: 'Hello ' } }] };
                yield { choices: [{ delta: { content: 'world' } }] };
              })();
            }
            return { choices: [{ message: { content: 'stubbed answer' } }] };
          }
        }
      }
    }
  };
}

function createService(overrides = {}) {
  const stub = createStubClient();
  const service = new DeepSeekService(overrides.apiKey ?? 'sk-test', {
    modelName: overrides.modelName,
    minRequestInterval: 0,
    client: stub.client
  });
  return { service, stub };
}

test('DeepSeekService satisfies the shared provider contract and is text-only', () => {
  const { service } = createService();
  assert.equal(assertProvider(service, 'DeepSeekService'), true);
  assert.equal(service.ready(), true);
  assert.equal(service.supportsImages, false);
});

test('DeepSeekService is not ready without an API key', () => {
  const { service } = createService({ apiKey: '' });
  assert.equal(service.ready(), false);
});

test('DeepSeekService maps deepseek-v4 to the deepseek-chat API id', async () => {
  const { service, stub } = createService({ modelName: 'deepseek-v4' });
  const text = await service.answerQuestion('What is 2+2?');
  assert.equal(typeof text, 'string');
  assert.equal(stub.calls[0].model, 'deepseek-chat');
  assert.equal(stub.calls[0].messages.at(-1).role, 'user');
});

test('DeepSeekService streams only answer content, not reasoning', async () => {
  const { service } = createService({ modelName: 'deepseek-reasoner' });
  const chunks = [];
  const text = await service.answerQuestion('Hi', { onChunk: ({ text: t }) => chunks.push(t) });
  assert.deepEqual(chunks, ['Hello ', 'world']);
  assert.match(text, /Hello world/);
});

test('provider registry builds DeepSeek only when a key is set', () => {
  const registry = createProviderRegistry();
  assert.equal(registry.isReady('deepseek', { deepseek: { apiKey: '' } }), false);
  assert.equal(registry.isReady('deepseek', { deepseek: { apiKey: 'sk-x' } }), true);
  const service = registry.getService('deepseek', { deepseek: { apiKey: 'sk-x', modelName: 'deepseek-chat' } });
  assert.ok(service instanceof DeepSeekService);
  assert.equal(registry.getModel('deepseek', { deepseek: {} }), 'deepseek-chat');
});
