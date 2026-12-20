/**
 * Settings on dsh 0.1 and dsh 0.3.
 *
 * dsh 0.3 removed plugin-owned settings namespaces: a form is keyed by the
 * profile entry id, only `.volatile()` fields are editable, and a write is
 * committed into the running config as a reference read with `.get()`. These
 * pin the adapter that keeps the rest of the plugin on plain values either way.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { Config, GENLIMIT_ENTRY_ID, GENLIMIT_SETTINGS_NAMESPACE, resolveConfig } from '../lib/config.js';
import { apply } from '../lib/index.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { adoptLegacySection, installLiveSettings, isVolatileRef, plainConfig, settingsFormId } from '../lib/live-settings.js';

/** A volatile reference the way cosmokit builds one, with a setter for the test. */
function ref(initial) {
	let current = initial;
	return {
		get: () => current,
		[Symbol.for('cosmokit.volatile.write')]: (value) => { current = value; },
		set: (value) => { current = value; },
	};
}

/** A plugin context with just enough to drive `installLiveSettings`. */
function stubCtx(settings) {
	const handlers = new Map();
	const effects = [];
	const ctx = {
		fiber: { state: 2 },
		on: (event, fn) => {
			if (!handlers.has(event)) handlers.set(event, []);
			handlers.get(event).push(fn);
			return () => {};
		},
		inject: (_deps, fn) => {
			if (settings !== undefined) fn({ settings, effect: (fx) => { effects.push(fx()); } });
		},
		emit: (event, ...args) => { for (const fn of handlers.get(event) ?? []) fn(...args); },
	};
	return { ctx, effects };
}

describe('volatile references', () => {
	it('is what this Config parses its editable fields into', () => {
		const parsed = Config({ limits: [{ provider: 'dgx', model: 'm', max: 2 }] });
		assert.ok(isVolatileRef(parsed.limits));
		assert.ok(isVolatileRef(parsed.maxQueued));
	});

	it('unwraps to the plain config every reader expects', () => {
		const limits = [{ provider: 'dgx', model: 'm', max: 2 }];
		const parsed = Config({ limits, maxQueued: 5 });
		assert.deepEqual(resolveConfig(plainConfig(parsed)).limits, limits);
		assert.equal(resolveConfig(plainConfig(parsed)).maxQueued, 5);
	});

	it('unwraps nested references and leaves plain data, arrays and class instances alone', () => {
		const date = new Date(0);
		const list = [1, 2];
		const out = plainConfig({ a: 1, list, date, nested: { n: ref(3) } });
		assert.equal(out.a, 1);
		assert.equal(out.list, list);
		assert.equal(out.date, date);
		assert.equal(out.nested.n, 3);
	});
});

describe('which form a read or write goes through', () => {
	it('is the plugin namespace on dsh 0.1', () => {
		assert.equal(settingsFormId({ register() {} }, GENLIMIT_SETTINGS_NAMESPACE, GENLIMIT_ENTRY_ID), 'dsh-gen-limit');
	});

	it('is the profile entry id on dsh 0.3', () => {
		assert.equal(settingsFormId({ describe() {}, update() {} }, GENLIMIT_SETTINGS_NAMESPACE, GENLIMIT_ENTRY_ID), 'gen-limit');
	});
});

describe('installLiveSettings on dsh 0.3', () => {
	it('reads the entry config live and follows the volatile update event', () => {
		const configure = [];
		const settings = { configure: (presentation) => { configure.push(presentation); return () => {}; } };
		const { ctx } = stubCtx(settings);
		const limits = ref([]);
		let source;
		let changes = 0;
		installLiveSettings(ctx, GENLIMIT_SETTINGS_NAMESPACE, Config, { limits }, {
			setSource: (thunk) => { source = thunk; },
			onChange: () => { changes += 1; },
		});
		assert.deepEqual(source().limits, []);
		limits.set([{ provider: 'dgx', model: 'm', max: 1 }]);
		ctx.emit('loader/volatile-update', [['limits']]);
		assert.equal(changes, 1);
		assert.deepEqual(source().limits, [{ provider: 'dgx', model: 'm', max: 1 }]);
		assert.deepEqual(configure, [{ auto: false }]);
	});
});

describe('installLiveSettings on dsh 0.1', () => {
	it('registers the namespace with a plain base and follows the scope', () => {
		const registered = [];
		let watcher;
		let stored = { limits: [] };
		const settings = {
			register: (ns, _schema, options) => {
				registered.push({ ns, base: options.base });
				return { get: () => stored, watch: (fn) => { watcher = fn; } };
			},
		};
		const { ctx } = stubCtx(settings);
		let source;
		let changes = 0;
		installLiveSettings(ctx, GENLIMIT_SETTINGS_NAMESPACE, Config, Config({}), {
			setSource: (thunk) => { source = thunk; },
			onChange: () => { changes += 1; },
		});
		assert.equal(registered[0].ns, 'dsh-gen-limit');
		assert.ok(!isVolatileRef(registered[0].base.limits), 'the 0.1 provider is handed plain values');
		stored = { limits: [{ provider: 'dgx', model: 'm', max: 4 }] };
		watcher();
		assert.ok(changes >= 2);
		assert.deepEqual(source().limits, [{ provider: 'dgx', model: 'm', max: 4 }]);
	});
});

describe('the limiter, applied with a config dsh 0.3 parsed', () => {
	it('enforces a limit that arrived as a volatile reference', async () => {
		const handlers = new Map();
		const ctx = {
			on: (event, fn) => {
				if (!handlers.has(event)) handlers.set(event, []);
				handlers.get(event).push(fn);
				return () => {};
			},
			get: () => undefined,
			inject: () => {},
			effect: () => {},
			emit: () => {},
		};
		apply(ctx, Config({ limits: [{ provider: 'dgx', model: 'm', max: 1 }], queueTimeoutMs: 30 }));
		const limiter = handlers.get('llm/stream')[0];
		let release;
		const held = new Promise((resolve) => { release = resolve; });
		const first = limiter({ provider: 'dgx', model: 'm', sessionId: 'a' }, async function* () { yield { type: 'text' }; await held; });
		await first.next();
		const second = await limiter({ provider: 'dgx', model: 'm', sessionId: 'b' }, async function* () { yield { type: 'text' }; }).next();
		assert.equal(second.value?.type, 'finish', 'the second session waits out its timeout and is refused');
		assert.equal(second.value?.reason?.failure?.code, 'GEN_CAPACITY_EXCEEDED');
		release();
		await first.return?.();
	});
});

/**
 * dsh 0.3 imports `settings.yaml` into entries named like its sections, and the
 * section here is `dsh-gen-limit` while the entry is `gen-limit`, so the values
 * would be stranded in `settings.yaml.imported` without this.
 */
describe('adoptLegacySection', () => {
	const LEGACY = [
		'dsh-gen-limit:',
		'  limits:',
		'    - { provider: dgx, model: m, max: 3 }',
		'  maxQueued: 7',
		'  retired: true',
		'other-plugin:',
		'  x: 1',
		'',
	].join('\n');

	/** A dsh 0.3 settings service holding one form, recording writes. */
	function forms(user) {
		const writes = [];
		return {
			writes,
			describe: () => [{ ns: GENLIMIT_ENTRY_ID, revision: 4, user, value: { limits: [], queueTimeoutMs: 1, maxQueued: 1 } }],
			update: async (ns, patch, revision) => { writes.push({ ns, patch, revision }); },
		};
	}

	function home(files) {
		const dir = mkdtempSync(join(tmpdir(), 'genlimit-home-'));
		for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
		return dir;
	}

	it('adopts the section from the file dsh 0.3 renamed, editable keys only', async () => {
		const dir = home({ 'settings.yaml.imported': LEGACY });
		try {
			const settings = forms(undefined);
			const adopted = await adoptLegacySection(settings, dir, GENLIMIT_SETTINGS_NAMESPACE, GENLIMIT_ENTRY_ID);
			assert.deepEqual(adopted, { limits: [{ provider: 'dgx', model: 'm', max: 3 }], maxQueued: 7 });
			assert.deepEqual(settings.writes, [{ ns: GENLIMIT_ENTRY_ID, patch: adopted, revision: 4 }]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('reads settings.yaml when dsh 0.3 has not renamed it yet', async () => {
		const dir = home({ 'settings.yaml': LEGACY });
		try {
			const settings = forms({});
			assert.equal((await adoptLegacySection(settings, dir, GENLIMIT_SETTINGS_NAMESPACE, GENLIMIT_ENTRY_ID))?.maxQueued, 7);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('never overwrites values the entry already has', async () => {
		const dir = home({ 'settings.yaml.imported': LEGACY });
		try {
			const settings = forms({ maxQueued: 2 });
			assert.equal(await adoptLegacySection(settings, dir, GENLIMIT_SETTINGS_NAMESPACE, GENLIMIT_ENTRY_ID), undefined);
			assert.deepEqual(settings.writes, []);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('does nothing without a file or without this section', async () => {
		const empty = home({});
		const foreign = home({ 'settings.yaml.imported': 'other-plugin:\n  x: 1\n' });
		try {
			for (const dir of [empty, foreign]) {
				const settings = forms(undefined);
				assert.equal(await adoptLegacySection(settings, dir, GENLIMIT_SETTINGS_NAMESPACE, GENLIMIT_ENTRY_ID), undefined);
				assert.deepEqual(settings.writes, []);
			}
		} finally {
			rmSync(empty, { recursive: true, force: true });
			rmSync(foreign, { recursive: true, force: true });
		}
	});
});

/**
 * dsh 0.1 hands back this package's own Config parse as the namespace value,
 * and schemastery 3.18.4 makes its volatile fields references, which serialize
 * as `{}`. The route has to unwrap them for reads and for its change checks.
 */
describe('config route on dsh 0.1', () => {
	function routeCtx(settings) {
		return { get: (name) => (name === 'settings' ? settings : undefined) };
	}

	function response() {
		return {
			status: 0,
			body: '',
			writeHead(status) { this.status = status; return this; },
			setHeader() {},
			end(body) { this.body = body ?? ''; },
		};
	}

	function request(method, body) {
		const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
		return {
			method,
			socket: { remoteAddress: '127.0.0.1' },
			headers: { host: '127.0.0.1:3080', 'content-type': 'application/json' },
			async *[Symbol.asyncIterator]() { yield* chunks; },
			on() { return this; },
		};
	}

	function legacy() {
		const parsed = new Config({ limits: [{ provider: 'dgx', model: 'm', max: 2 }], maxQueued: 4 });
		const writes = [];
		return {
			writes,
			writable: true,
			register() {},
			describe: () => [{ ns: GENLIMIT_SETTINGS_NAMESPACE, revision: 1, value: parsed, user: parsed }],
			update: async (ns, patch, revision) => { writes.push({ ns, patch, revision }); },
		};
	}

	it('serves plain values, not references', async () => {
		const { makeSettingsRoutes, CONFIG_ROUTE } = await import('../lib/settings-routes.js');
		const settings = legacy();
		const route = makeSettingsRoutes(routeCtx(settings), () => ({}), () => [], undefined, undefined).find((r) => r.path === CONFIG_ROUTE);
		const res = response();
		await route.handler(request('GET'), res);
		const view = JSON.parse(res.body);
		assert.deepEqual(view.value.limits, [{ provider: 'dgx', model: 'm', max: 2 }]);
		assert.equal(view.value.maxQueued, 4);
	});

	it('writes nothing when a post repeats the current values', async () => {
		const { makeSettingsRoutes, CONFIG_ROUTE } = await import('../lib/settings-routes.js');
		const settings = legacy();
		const route = makeSettingsRoutes(routeCtx(settings), () => ({}), () => [], undefined, undefined).find((r) => r.path === CONFIG_ROUTE);
		const res = response();
		await route.handler(request('POST', { limits: [{ provider: 'dgx', model: 'm', max: 2 }], maxQueued: 4 }), res);
		assert.equal(res.status, 200, res.body);
		assert.deepEqual(settings.writes, []);
	});
});
