import { test } from 'node:test';
import assert from 'node:assert/strict';
import { contextWindowFor } from '../src/lib/context-window.js';

test('known model families resolve to their approximate context window', () => {
  assert.equal(contextWindowFor('gpt-5'), 400000);
  assert.equal(contextWindowFor('gpt-4.1-mini'), 1000000);
  assert.equal(contextWindowFor('gpt-4o'), 128000);
  assert.equal(contextWindowFor('o3'), 200000);
  assert.equal(contextWindowFor('claude-sonnet-4-5'), 200000);
  assert.equal(contextWindowFor('gemini-3-flash'), 1000000);
  assert.equal(contextWindowFor('grok-4'), 256000);
  assert.equal(contextWindowFor('kimi-k3'), 1048576);
  assert.equal(contextWindowFor('glm-5.3'), 1000000);
  assert.equal(contextWindowFor('MiniMax-M3.1-Flash'), 1000000);
  assert.equal(contextWindowFor('deepseek-chat'), 128000);
  assert.equal(contextWindowFor('qwen3-max'), 262144);
  assert.equal(contextWindowFor('glm-4.6'), 200000);
  assert.equal(contextWindowFor('nemotron-3.5-q8_0'), 128000);
});

test('a model the table does not know takes the conservative default', () => {
  assert.equal(contextWindowFor('apodex/apodex-1.1-mini:free'), 128000);
  assert.equal(contextWindowFor('some-brand-new-model-v99'), 128000);
  assert.equal(contextWindowFor(''), 128000);
  assert.equal(contextWindowFor(), 128000);
  assert.equal(contextWindowFor(null), 128000);
});

test('the newest model families resolve to their 1M window, not the 128k default', () => {
  for (const name of [
    'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2', 'claude-opus-4-7', 'claude-sonnet-4-6',
    'gpt-6-sol', 'gpt-6.2-astra', 'gpt-5.4', 'gpt-5.6-sol',
    'gemini-3.7-flash', 'grok-4.3', 'kimi-k3', 'glm-5.3', 'glm-5.4', 'MiniMax-M3',
    'deepseek-v4-pro', 'deepseek-v4-flash', 'qwen3.7-max', 'qwen3.8-max',
  ]) assert.ok(contextWindowFor(name) >= 1000000, `${name} should be 1M or more, got ${contextWindowFor(name)}`);
});

test('older and smaller siblings keep their smaller window', () => {
  assert.equal(contextWindowFor('claude-opus-4-5'), 200000);
  assert.equal(contextWindowFor('claude-sonnet-4-5'), 200000);
  assert.equal(contextWindowFor('gpt-5'), 400000);
  assert.equal(contextWindowFor('gpt-5.2'), 400000);
  assert.equal(contextWindowFor('grok-4.7'), 500000);
  assert.equal(contextWindowFor('grok-4-fast'), 256000);
  assert.equal(contextWindowFor('kimi-k2.5'), 256000);
  assert.equal(contextWindowFor('kimi-for-coding'), 256000);
  assert.equal(contextWindowFor('glm-5'), 200000);
  assert.equal(contextWindowFor('glm-5.1'), 200000);
  assert.equal(contextWindowFor('glm-5.3-flash'), 1000000);
  assert.equal(contextWindowFor('glm-5.3-flashx'), 1000000);
  assert.equal(contextWindowFor('deepseek-reasoner'), 128000);
  assert.equal(contextWindowFor('qwen3.6-max-preview'), 262144);
});

test('a gateway prefix does not hide the model family', () => {
  assert.equal(contextWindowFor('anthropic/claude-opus-5-5'), 1000000);
  assert.equal(contextWindowFor('openai/gpt-6-sol'), 1050000);
  assert.equal(contextWindowFor('google/gemini-3.7-flash'), 1000000);
  assert.equal(contextWindowFor('moonshotai/kimi-k3'), 1048576);
  assert.equal(contextWindowFor('anthropic/'), 128000);
});

test('a size or version suffix does not borrow the window of the family it resembles', () => {
  assert.equal(contextWindowFor('gpt-5.4-mini'), 400000);
  assert.equal(contextWindowFor('gpt-5.4-nano'), 400000);
  assert.equal(contextWindowFor('qwen3-8b'), 262144);
  assert.equal(contextWindowFor('qwen3-7b'), 262144);
  assert.equal(contextWindowFor('qwen3.7-max-2026-06-08'), 1000000);
  assert.equal(contextWindowFor('grok-4.30'), 256000);
  assert.equal(contextWindowFor('gpt-6-sol'), 1050000);
  assert.equal(contextWindowFor('gpt-60'), 128000);
  assert.equal(contextWindowFor('glm-6-flash'), 200000);
  assert.equal(contextWindowFor('claude-opus-5-5-20261101'), 1000000);
  assert.equal(contextWindowFor('kimi-k30'), 256000);
  assert.equal(contextWindowFor('claude-opus-4-9'), 1000000);
});

test('families this table has no source for take the older bucket, not 1M', () => {
  assert.equal(contextWindowFor('claude-opus-6'), 200000);
  assert.equal(contextWindowFor('deepseek-v5'), 128000);
  assert.equal(contextWindowFor('glm-6'), 200000);
  assert.equal(contextWindowFor('qwen3.9-max'), 262144);
});
