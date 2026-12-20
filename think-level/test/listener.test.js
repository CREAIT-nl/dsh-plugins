/**
 * The one listener, driven.
 *
 * `agent/request` is a waterfall: the plugin awaits `next()` and then rewrites
 * what came back. So a test is just "hand it a resolved call configuration and
 * look at the one it returns" — no harness, no socket, no model.
 *
 * The interesting cases are all about restraint. The listener may only fill a
 * field nobody chose, may only send a level the model actually publishes, and
 * may never throw: it runs on every step of every agent, so a bad row in
 * settings.yaml has to cost the request nothing.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { apply } from '../lib/index.js';

const LEVELS = [{ id: 'off', name: 'Off' }, { id: 'low', name: 'Low' }, { id: 'high', name: 'High' }];

/**
 * Mount the plugin against a stub context and expose its request listener.
 * @param defaults - the configured table.
 * @param options - `reasoning` per model, or `fail` to make resolution throw.
 * @returns `{ send, calls, prepended }`.
 */
function mount(defaults, options = {}) {
	const handlers = [];
	const calls = [];
	const llm = {
		resolveModelInfo: async (provider, model) => {
			calls.push(`${provider}/${model}`);
			if (options.fail && calls.length <= (options.failTimes ?? Infinity)) throw new Error('provider unreachable');
			const reasoning = options.reasoning === undefined
				? { efforts: LEVELS, defaultEffort: 'high' }
				: options.reasoning[model];
			return reasoning === undefined ? { id: model } : { id: model, reasoning };
		},
	};
	const ctx = {
		on: (event, fn, prepend) => { handlers.push({ event, fn, prepend }); return () => {}; },
		get: (name) => (name === 'llm' ? (options.noLlm ? undefined : llm) : undefined),
		inject: () => {},
		effect: () => {},
		emit: () => {},
	};
	apply(ctx, { defaults });
	const entry = handlers.find((h) => h.event === 'agent/request');
	return {
		prepended: entry.prepend,
		calls,
		send: (resolved) => entry.fn({}, async () => resolved),
	};
}

const CALL = { provider: 'dgx', model: 'v4', messages: [] };

describe('agent/request', () => {
	it('runs outermost so its rewrite is the last word', () => {
		// Prepend is what puts this listener's post-next() rewrite after every
		// listener registered later, including the one that re-derives the
		// session's own effort on every step.
		assert.equal(mount([]).prepended, true);
	});

	it('fills the configured level when nothing else chose one', async () => {
		const { send } = mount([{ provider: 'dgx', model: 'v4', effort: 'low' }]);
		assert.equal((await send(CALL)).reasoningEffort, 'low');
	});

	it('leaves a level that was already chosen alone', async () => {
		const { send, calls } = mount([{ provider: 'dgx', model: 'v4', effort: 'low' }]);
		const out = await send({ ...CALL, reasoningEffort: 'high' });
		assert.equal(out.reasoningEffort, 'high', 'the session outranks the table');
		assert.deepEqual(calls, [], 'and it costs no round-trip to find out');
	});

	it('leaves a model with no row exactly as it found it', async () => {
		const { send } = mount([{ provider: 'dgx', model: 'other', effort: 'low' }]);
		const out = await send(CALL);
		assert.equal(out.reasoningEffort, undefined);
		assert.deepEqual(out, CALL, 'no opinion means no rewrite at all');
	});

	it('drops a level the model does not publish rather than killing the turn', async () => {
		// prepareCall rejects an unsupported id with UNSUPPORTED_REASONING_EFFORT,
		// so a stale row must cost the request nothing.
		const { send } = mount([{ provider: 'dgx', model: 'v4', effort: 'ultra' }]);
		assert.equal((await send(CALL)).reasoningEffort, undefined);
	});

	it('leaves a model that cannot think at all alone', async () => {
		const { send } = mount([{ provider: 'dgx', model: 'v4', effort: 'low' }], { reasoning: {} });
		assert.equal((await send(CALL)).reasoningEffort, undefined);
	});

	it('resolves each model once and reuses the answer', async () => {
		const { send, calls } = mount([{ provider: 'dgx', model: 'v4', effort: 'low' }]);
		await send(CALL);
		await send(CALL);
		await send(CALL);
		assert.deepEqual(calls, ['dgx/v4'], 'one round-trip, not one per step');
	});

	it('retries after a failed resolve instead of giving up on the model', async () => {
		// Caching the failure would turn one unreachable provider into a
		// permanently opinion-free model: the row would sit in the table
		// looking applied until the process restarted.
		const { send, calls } = mount([{ provider: 'dgx', model: 'v4', effort: 'low' }], { fail: true, failTimes: 1 });
		assert.equal((await send(CALL)).reasoningEffort, undefined, 'the failing step goes out unchanged');
		assert.equal((await send(CALL)).reasoningEffort, 'low', 'the next one gets the level');
		assert.deepEqual(calls, ['dgx/v4', 'dgx/v4']);
	});

	it('passes the request through untouched without an llm service', async () => {
		const { send } = mount([{ provider: 'dgx', model: 'v4', effort: 'low' }], { noLlm: true });
		assert.deepEqual(await send(CALL), CALL);
	});

	it('passes through a configuration with no provider or model', async () => {
		const { send } = mount([{ provider: 'dgx', model: 'v4', effort: 'low' }]);
		assert.deepEqual(await send({ messages: [] }), { messages: [] });
		assert.equal(await send(undefined), undefined);
	});
});

/**
 * dsh 0.3 fixes provider, model and effort before `agent/request` runs and
 * throws if the waterfall proposes a different effort, so there the table's
 * level is recorded as the agent's own selection instead. These drive that
 * path with a stub agent carrying the 0.3 `agent.model` API.
 */
describe('dsh 0.3 selection', () => {
	/**
	 * Mount the plugin and expose every lifecycle handler it registered.
	 * @param defaults - the configured table.
	 * @param options - `reasoning` per model, `config` to apply with instead of `{ defaults }`.
	 * @returns `{ on, calls }`: `on(event)` is the handler registered for it.
	 */
	function mountAll(defaults, options = {}) {
		const handlers = new Map();
		const calls = [];
		const llm = {
			resolveModelInfo: async (provider, model) => {
				calls.push(`${provider}/${model}`);
				const reasoning = options.reasoning === undefined
					? { efforts: LEVELS, defaultEffort: 'high' }
					: options.reasoning[model];
				return reasoning === undefined ? { id: model } : { id: model, reasoning };
			},
		};
		const ctx = {
			on: (event, fn) => { handlers.set(event, fn); return () => {}; },
			get: (name) => (name === 'llm' ? llm : undefined),
			inject: () => {},
			effect: () => {},
			emit: () => {},
		};
		apply(ctx, options.config ?? { defaults });
		return { on: (event) => handlers.get(event), calls };
	}

	/** An agent whose selection is recorded the way `AgentModel` records it. */
	function agent3(selection) {
		const selected = [];
		let current = selection;
		return {
			selected,
			model: {
				current: () => (current === undefined ? undefined : { ...current }),
				select: (next) => { selected.push(next); current = { ...next }; },
				move: (next) => { current = next; },
			},
		};
	}

	const ROW = [{ provider: 'dgx', model: 'v4', effort: 'low' }];

	it('passes agent/request through untouched, since 0.3 would kill the turn over any change', async () => {
		const { on, calls } = mountAll(ROW);
		const agent = agent3({ provider: 'dgx', model: 'v4' });
		const out = await on('agent/request')({ agent }, async () => CALL);
		assert.deepEqual(out, CALL);
		assert.deepEqual(calls, [], 'and does not even look the model up');
	});

	it('records the level as the selection when the agent starts running', async () => {
		const { on } = mountAll(ROW);
		const agent = agent3({ provider: 'dgx', model: 'v4' });
		await on('agent/created')({ agent, source: { kind: 'fresh' } });
		assert.deepEqual(agent.selected, [], 'creating or opening a session writes nothing');
		on('agent/status')({ agent, status: 'running' });
		assert.deepEqual(agent.selected, [{ provider: 'dgx', model: 'v4', reasoningEffort: 'low' }]);
	});

	it('catches up at the next step when the metadata was not known in time', async () => {
		const { on } = mountAll(ROW);
		const agent = agent3({ provider: 'dgx', model: 'v4' });
		on('agent/status')({ agent, status: 'running' });
		assert.deepEqual(agent.selected, [], 'the synchronous seam cannot wait for a round-trip');
		const decision = { kind: 'enter', messages: [] };
		assert.equal(await on('agent/pre-step')({ agent }, async () => decision), decision);
		assert.deepEqual(agent.selected, [{ provider: 'dgx', model: 'v4', reasoningEffort: 'low' }]);
	});

	it('leaves an effort the session already chose alone', async () => {
		const { on, calls } = mountAll(ROW);
		const agent = agent3({ provider: 'dgx', model: 'v4', reasoningEffort: 'high' });
		await on('agent/created')({ agent });
		on('agent/status')({ agent, status: 'running' });
		await on('agent/pre-step')({ agent }, async () => ({ kind: 'enter', messages: [] }));
		assert.deepEqual(agent.selected, []);
		assert.deepEqual(calls, []);
	});

	it('records nothing for a model with no row or a level the model does not publish', async () => {
		for (const defaults of [[{ provider: 'dgx', model: 'other', effort: 'low' }], [{ provider: 'dgx', model: 'v4', effort: 'ultra' }]]) {
			const { on } = mountAll(defaults);
			const agent = agent3({ provider: 'dgx', model: 'v4' });
			await on('agent/created')({ agent });
			on('agent/status')({ agent, status: 'running' });
			await on('agent/pre-step')({ agent }, async () => ({ kind: 'enter', messages: [] }));
			assert.deepEqual(agent.selected, []);
		}
	});

	it('does not record a level for a route the agent has already left', async () => {
		const { on } = mountAll(ROW);
		const agent = agent3({ provider: 'dgx', model: 'v4' });
		const pending = on('agent/pre-step')({ agent }, async () => {
			agent.model.move({ provider: 'dgx', model: 'other' });
			return { kind: 'enter', messages: [] };
		});
		await pending;
		assert.deepEqual(agent.selected, []);
	});

	it('is inert for a dsh 0.1 agent, which has no model API', async () => {
		const { on } = mountAll(ROW);
		const agent = { options: { provider: 'dgx', model: 'v4' } };
		await on('agent/created')({ agent });
		on('agent/status')({ agent, status: 'running' });
		await on('agent/pre-step')({ agent }, async () => ({ kind: 'enter', messages: [] }));
		on('agent/status')({});
		await on('agent/created')();
	});

	it('survives an agent whose selection API throws', async () => {
		const { on } = mountAll(ROW);
		const agent = { model: { current: () => { throw new Error('boom'); }, select: () => { throw new Error('boom'); } } };
		await on('agent/created')({ agent });
		on('agent/status')({ agent, status: 'running' });
		await on('agent/pre-step')({ agent }, async () => ({ kind: 'enter', messages: [] }));
	});
});

describe('applied with a config parsed by this package\'s Config', () => {
	it('reads the table through the volatile reference', async () => {
		// Since schemastery 3.18.4 the editable field parses to a reference on
		// either runtime, so a plain `config.defaults` read would see no table.
		const { Config } = await import('../lib/config.js');
		const handlers = new Map();
		const llm = { resolveModelInfo: async (_p, model) => ({ id: model, reasoning: { efforts: LEVELS } }) };
		const ctx = {
			on: (event, fn) => { handlers.set(event, fn); return () => {}; },
			get: (name) => (name === 'llm' ? llm : undefined),
			inject: () => {},
			effect: () => {},
			emit: () => {},
		};
		apply(ctx, Config({ defaults: [{ provider: 'dgx', model: 'v4', effort: 'low' }] }));
		const out = await handlers.get('agent/request')({}, async () => CALL);
		assert.equal(out.reasoningEffort, 'low');
	});
});
