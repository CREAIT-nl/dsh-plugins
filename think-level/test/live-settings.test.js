/**
 * Settings on dsh 0.1 and dsh 0.3.
 *
 * dsh 0.3 removed plugin-owned settings namespaces: a form is keyed by the
 * profile entry id, only `.volatile()` fields are editable, and a write is
 * committed into the running config as a reference read with `.get()`. These
 * pin the adapter that keeps the rest of the plugin on plain values either way,
 * and the one-time carry-over of the user's dsh 0.1 table.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { Config, THINK_LEVEL_ENTRY_ID, THINK_LEVEL_SETTINGS_NAMESPACE, resolveConfig } from '../lib/config.js';
import * as plugin from '../lib/index.js';
import { adoptLegacySection, installLiveSettings, isVolatileRef, plainConfig, settingsFormId } from '../lib/live-settings.js';

const ROWS = [{ provider: 'dgx', model: 'v4', effort: 'low' }];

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
	const ctx = {
		fiber: { state: 2 },
		on: (event, fn) => {
			if (!handlers.has(event)) handlers.set(event, []);
			handlers.get(event).push(fn);
			return () => {};
		},
		inject: (_deps, fn) => {
			if (settings !== undefined) fn({ settings, effect: (fx) => { fx(); }, inject: () => {} });
		},
		emit: (event, ...args) => { for (const fn of handlers.get(event) ?? []) fn(...args); },
	};
	return { ctx };
}

describe('the module', () => {
	it('exports its Config, which dsh 0.3 needs to call the entry configurable', () => {
		assert.equal(plugin.Config, Config);
	});

	it('names the entry its bundle patch inserts', async () => {
		const { readFileSync } = await import('node:fs');
		const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8');
		assert.match(patch, new RegExp(`id: ${THINK_LEVEL_ENTRY_ID}\\b`));
	});
});

describe('volatile references', () => {
	it('is what this Config parses the table into', () => {
		assert.ok(isVolatileRef(Config({ defaults: ROWS }).defaults));
	});

	it('unwraps to the plain config every reader expects', () => {
		assert.deepEqual(resolveConfig(plainConfig(Config({ defaults: ROWS }))).defaults, ROWS);
		assert.deepEqual(resolveConfig(plainConfig(Config({}))).defaults, []);
	});
});

describe('which form a read or write goes through', () => {
	it('is the plugin namespace on dsh 0.1', () => {
		assert.equal(settingsFormId({ register() {} }, THINK_LEVEL_SETTINGS_NAMESPACE, THINK_LEVEL_ENTRY_ID), 'dsh-think-level');
	});

	it('is the profile entry id on dsh 0.3', () => {
		assert.equal(settingsFormId({ describe() {}, update() {} }, THINK_LEVEL_SETTINGS_NAMESPACE, THINK_LEVEL_ENTRY_ID), 'think-level');
	});
});

describe('installLiveSettings on dsh 0.3', () => {
	it('reads the entry config live and follows the volatile update event', () => {
		const configure = [];
		const settings = { configure: (presentation) => { configure.push(presentation); return () => {}; } };
		const { ctx } = stubCtx(settings);
		const defaults = ref([]);
		let source;
		let changes = 0;
		installLiveSettings(ctx, THINK_LEVEL_SETTINGS_NAMESPACE, Config, { defaults }, {
			setSource: (thunk) => { source = thunk; },
			onChange: () => { changes += 1; },
		}, THINK_LEVEL_ENTRY_ID);
		assert.deepEqual(source().defaults, []);
		defaults.set(ROWS);
		ctx.emit('loader/volatile-update', [['defaults']]);
		assert.equal(changes, 1);
		assert.deepEqual(source().defaults, ROWS);
		assert.deepEqual(configure, [{ auto: false }], 'the package ships its own settings card');
	});
});

describe('installLiveSettings on dsh 0.1', () => {
	it('registers the namespace with a plain base and follows the scope', () => {
		const registered = [];
		let watcher;
		let stored = { defaults: [] };
		const settings = {
			register: (ns, _schema, options) => {
				registered.push({ ns, base: options.base });
				return { get: () => stored, watch: (fn) => { watcher = fn; } };
			},
		};
		const { ctx } = stubCtx(settings);
		let source;
		let changes = 0;
		installLiveSettings(ctx, THINK_LEVEL_SETTINGS_NAMESPACE, Config, Config({}), {
			setSource: (thunk) => { source = thunk; },
			onChange: () => { changes += 1; },
		}, THINK_LEVEL_ENTRY_ID);
		assert.equal(registered[0].ns, 'dsh-think-level');
		assert.ok(!isVolatileRef(registered[0].base.defaults), 'the 0.1 provider is handed plain values');
		stored = Config({ defaults: ROWS });
		watcher();
		assert.ok(changes >= 2);
		assert.deepEqual(source().defaults, ROWS, 'and a scope value parsed by this Config reads plain');
	});
});

/**
 * dsh 0.3 imports `settings.yaml` into entries named like its sections, and the
 * section here is `dsh-think-level` while the entry is `think-level`, so the
 * table would be stranded in `settings.yaml.imported` without this.
 */
describe('adoptLegacySection', () => {
	const LEGACY = [
		'dsh-think-level:',
		'  defaults:',
		'    - provider: dgx',
		'      model: deepseek-v4-flash',
		'      effort: medium',
		'    - { provider: openai-codex, model: gpt-5.6-sol, effort: high }',
		'other-plugin:',
		'  x: 1',
		'',
	].join('\n');

	function forms(user) {
		const writes = [];
		return {
			writes,
			describe: () => [{ ns: THINK_LEVEL_ENTRY_ID, revision: 3, user, value: { defaults: [] } }],
			update: async (ns, patch, revision) => { writes.push({ ns, patch, revision }); },
		};
	}

	function home(files) {
		const dir = mkdtempSync(join(tmpdir(), 'think-level-home-'));
		for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
		return dir;
	}

	it('carries the whole table into the entry form, once', async () => {
		const dir = home({ 'settings.yaml.imported': LEGACY });
		try {
			const settings = forms(undefined);
			const adopted = await adoptLegacySection(settings, dir, THINK_LEVEL_SETTINGS_NAMESPACE, THINK_LEVEL_ENTRY_ID);
			assert.deepEqual(adopted, {
				defaults: [
					{ provider: 'dgx', model: 'deepseek-v4-flash', effort: 'medium' },
					{ provider: 'openai-codex', model: 'gpt-5.6-sol', effort: 'high' },
				],
			});
			assert.deepEqual(settings.writes, [{ ns: THINK_LEVEL_ENTRY_ID, patch: adopted, revision: 3 }]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('never overwrites a table the entry already has', async () => {
		const dir = home({ 'settings.yaml': LEGACY });
		try {
			const settings = forms({ defaults: [] });
			assert.equal(await adoptLegacySection(settings, dir, THINK_LEVEL_SETTINGS_NAMESPACE, THINK_LEVEL_ENTRY_ID), undefined);
			assert.deepEqual(settings.writes, []);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
