/**
 * `ctx.tools.execute` changed shape in dsh 0.2: one call in, one result out on
 * 0.1; a batch of model-shaped `tool-call` blocks in, one `{ callId, result }`
 * per call out from 0.2 on. A hook that runs a tool has to speak whichever the
 * host has, so both contracts are pinned here.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { invokeTool } from '../lib/handlers.js';

const OK = { isError: false, value: null, content: [{ type: 'text', text: 'done' }] };
const signal = AbortSignal.timeout(5000);
const agent = { id: 'a1' };

describe('invokeTool', () => {
	it('sends a single call on the 0.1 contract', async () => {
		const seen = [];
		const tools = { execute: async (exec) => (seen.push(exec), OK) };
		const result = await invokeTool(tools, { callId: 'c1', name: 'mem', args: { q: 'x' }, agent, signal }, false);
		assert.equal(result, OK);
		assert.deepEqual(seen, [{ callId: 'c1', name: 'mem', arguments: { q: 'x' }, agent, signal }]);
	});

	it('sends a one-call batch with JSON arguments on the 0.2+ contract', async () => {
		const seen = [];
		const tools = {
			execute: async (input) => {
				seen.push(input);
				return { results: [{ callId: 'c1', result: OK }], additionalContexts: [], concluded: false };
			},
		};
		const result = await invokeTool(tools, { callId: 'c1', name: 'mem', args: { q: 'x' }, agent, signal }, true);
		assert.equal(result, OK);
		assert.equal(seen.length, 1);
		assert.deepEqual(seen[0].calls, [{ type: 'tool-call', id: 'c1', name: 'mem', arguments: '{"q":"x"}' }]);
		assert.equal(seen[0].agent, agent);
		assert.equal(seen[0].signal, signal);
	});

	it('passes a failed call through as its result, not a throw', async () => {
		const failed = { isError: true, error: { message: 'denied' }, content: [] };
		const tools = { execute: async () => ({ results: [{ callId: 'c2', result: failed }] }) };
		assert.equal(await invokeTool(tools, { callId: 'c2', name: 't', args: {}, signal }, true), failed);
	});

	it('throws when a batch answers no result, so the handler reports it', async () => {
		const tools = { execute: async () => ({ results: [] }) };
		await assert.rejects(invokeTool(tools, { callId: 'c3', name: 't', args: {}, signal }, true), /no result for t/);
	});
});
