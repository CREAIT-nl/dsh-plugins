/**
 * Settings on dsh 0.1 and dsh 0.3.
 *
 * dsh 0.3 removed plugin-owned settings namespaces: a form is keyed by the
 * profile entry id, only `.volatile()` fields are editable, and a write is
 * committed into the running config as a reference read with `.get()`. These
 * pin the adapter that keeps the rest of the plugin on plain values either way,
 * and drive the plugin's own settings routes against both runtimes' services.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { Config, DEFAULT_PROMPT, TO_ENGLISH_ENTRY_ID, TO_ENGLISH_SETTINGS_NAMESPACE, resolveConfig } from '../lib/config.js';
import * as plugin from '../lib/index.js';
import { adoptLegacySection, installLiveSettings, isVolatileRef, plainConfig, settingsFormId } from '../lib/live-settings.js';
import { rawConfigOf } from '../lib/reload.js';
import { CONFIG_ROUTE, STATUS_ROUTE } from '../lib/routes.js';

const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write');

/** A volatile reference the way cosmokit builds one, with a setter for the test. */
function ref(initial) {
  let current = initial;
  return {
    get: () => current,
    [VOLATILE_WRITE]: (value) => { current = value; },
    set: (value) => { current = value; },
  };
}

/**
 * A plugin context with just enough for `installLiveSettings` and `apply`:
 * events, effects, and `inject` that answers `settings` and `webServer`.
 */
function stubCtx(settings) {
  const handlers = new Map();
  const routes = new Map();
  const configure = [];
  const ctx = {
    fiber: { state: 2 },
    logger: { info() {}, warn() {} },
    on: (event, fn) => {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(fn);
      return () => {};
    },
    emit: (event, ...args) => { for (const fn of handlers.get(event) ?? []) fn(...args); },
    effect: (fx) => { fx(); },
    get: (name) => (name === 'settings' ? settings : undefined),
    inject: (deps, fn) => {
      if (deps[0] === 'settings' && settings !== undefined) {
        fn({ settings, effect: (fx) => { fx(); } });
      } else if (deps[0] === 'webServer') {
        const webServer = { register: (route) => { routes.set(route.path, route); return () => routes.delete(route.path); } };
        fn({ webServer, effect: (fx) => { fx(); } });
      }
    },
  };
  return { ctx, routes, configure };
}

/** Call one registered route the way the loopback web server would. */
async function call(routes, path, method = 'GET', body) {
  const raw = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
  const req = {
    method,
    socket: { remoteAddress: '127.0.0.1' },
    headers: { host: '127.0.0.1:7393' },
    async *[Symbol.asyncIterator]() { yield* raw; },
  };
  let status;
  let payload;
  const res = {
    writeHead: (code) => { status = code; },
    end: (text) => { payload = JSON.parse(text); },
  };
  await routes.get(path).handler(req, res);
  return { status, body: payload };
}

/**
 * The dsh 0.3 settings service, reduced to what the plugin uses: forms keyed by
 * entry id, writes committed into the running config's references in place,
 * then announced as `loader/volatile-update`.
 */
function settings03(entry, ctxRef) {
  let revision = 0;
  const updates = [];
  return {
    updates,
    writable: true,
    configure: () => () => {},
    describe: () => [{ ns: TO_ENGLISH_ENTRY_ID, value: plainConfig(entry), revision }],
    update: async (id, patch, rev) => {
      if (id !== TO_ENGLISH_ENTRY_ID) throw new Error(`No configurable plugin entry "${id}"`);
      if (rev !== revision) throw new Error('stale revision');
      updates.push({ id, patch });
      for (const [key, value] of Object.entries(patch)) entry[key][VOLATILE_WRITE](value);
      revision += 1;
      ctxRef.ctx.emit('loader/volatile-update', Object.keys(patch).map((key) => [key]));
    },
  };
}

/**
 * The dsh 0.1 settings service: plugin-registered namespaces with a watchable
 * scope. Its resolved value is the package's own Config parse, so on the
 * package's schemastery every editable field is a volatile reference — as the
 * real 0.1 provider hands it out.
 */
function settings01() {
  let stored;
  let revision = 0;
  const watchers = [];
  const updates = [];
  return {
    updates,
    writable: true,
    register: (_ns, _schema, options) => {
      stored = { ...options.base };
      return { get: () => Config(stored), watch: (fn) => { watchers.push(fn); } };
    },
    describe: () => [{ ns: TO_ENGLISH_SETTINGS_NAMESPACE, value: Config(stored), base: stored, revision }],
    update: async (id, patch) => {
      if (id !== TO_ENGLISH_SETTINGS_NAMESPACE) throw new Error(`unknown namespace ${id}`);
      updates.push({ id, patch });
      stored = { ...stored, ...patch };
      revision += 1;
      for (const fn of watchers) fn();
    },
  };
}

describe('volatile references', () => {
  it('is what this Config parses its editable fields into', () => {
    const parsed = Config({ provider: 'dgx', model: 'm' });
    for (const key of ['enabled', 'provider', 'model', 'prompt', 'rewriteRadius', 'translateEverything']) {
      assert.ok(isVolatileRef(parsed[key]), `${key} is volatile`);
    }
  });

  it('unwraps to the plain config every reader expects', () => {
    const resolved = resolveConfig(plainConfig(Config({ provider: 'dgx', model: 'm', enabled: false })));
    assert.equal(resolved.provider, 'dgx');
    assert.equal(resolved.model, 'm');
    assert.equal(resolved.enabled, false);
    assert.equal(resolved.prompt, DEFAULT_PROMPT);
  });

  it('would read as defaults if a reference reached resolveConfig unwrapped', () => {
    // The trap plainConfig exists for: a reference is an object, not a string.
    assert.equal(resolveConfig(Config({ provider: 'dgx' })).provider, '');
  });
});

describe('the module dsh 0.3 loads', () => {
  it('exports its Config, or the entry is not configurable', () => {
    assert.equal(plugin.Config, Config);
  });
});

describe('which form a read or write goes through', () => {
  it('is the plugin namespace on dsh 0.1', () => {
    assert.equal(settingsFormId({ register() {} }, TO_ENGLISH_SETTINGS_NAMESPACE, TO_ENGLISH_ENTRY_ID), 'dsh-to-english');
  });

  it('is the profile entry id on dsh 0.3', () => {
    assert.equal(settingsFormId({ describe() {}, update() {} }, TO_ENGLISH_SETTINGS_NAMESPACE, TO_ENGLISH_ENTRY_ID), 'to-english');
  });
});

describe('installLiveSettings', () => {
  it('on dsh 0.3 reads the entry config live and follows the volatile update event', () => {
    const configure = [];
    const { ctx } = stubCtx({ configure: (presentation) => { configure.push(presentation); return () => {}; } });
    const provider = ref('');
    let source;
    let changes = 0;
    installLiveSettings(ctx, TO_ENGLISH_SETTINGS_NAMESPACE, Config, { provider }, {
      setSource: (thunk) => { source = thunk; },
      onChange: () => { changes += 1; },
    });
    assert.equal(source().provider, '');
    provider.set('dgx');
    ctx.emit('loader/volatile-update', [['provider']]);
    assert.equal(changes, 1);
    assert.equal(source().provider, 'dgx');
    assert.deepEqual(configure, [{ auto: false }], 'the package ships its own page');
  });

  it('on dsh 0.1 registers the namespace with a plain base', () => {
    const settings = settings01();
    const registered = [];
    const register = settings.register;
    settings.register = (ns, schema, options) => { registered.push({ ns, base: options.base }); return register(ns, schema, options); };
    const { ctx } = stubCtx(settings);
    installLiveSettings(ctx, TO_ENGLISH_SETTINGS_NAMESPACE, Config, Config({}), { setSource() {}, onChange() {} });
    assert.equal(registered[0].ns, 'dsh-to-english');
    assert.ok(!isVolatileRef(registered[0].base.provider), 'the 0.1 provider is handed plain values');
  });
});

describe('the settings routes and the live config', () => {
  it('on dsh 0.3 write through the entry id and the next read sees it without a remount', async () => {
    const entry = Config({});
    const holder = {};
    const settings = settings03(entry, holder);
    const stub = stubCtx(settings);
    holder.ctx = stub.ctx;
    plugin.apply(stub.ctx, entry);

    const before = await call(stub.routes, CONFIG_ROUTE);
    assert.equal(before.body.status, 'ready');
    assert.equal(before.body.value.provider, '');

    const written = await call(stub.routes, CONFIG_ROUTE, 'POST', { provider: 'dgx', model: 'deepseek-v4-flash', rewriteRadius: 99 });
    assert.equal(written.status, 200, JSON.stringify(written.body));
    assert.deepEqual(settings.updates[0].id, 'to-english');
    assert.equal(written.body.value.provider, 'dgx');

    const status = await call(stub.routes, STATUS_ROUTE);
    assert.equal(status.body.provider, 'dgx');
    assert.equal(status.body.model, 'deepseek-v4-flash');
  });

  it('on dsh 0.1 write through the namespace and the scope drives the next read', async () => {
    const settings = settings01();
    const stub = stubCtx(settings);
    plugin.apply(stub.ctx, Config({}));

    const before = await call(stub.routes, CONFIG_ROUTE);
    assert.equal(before.body.status, 'ready');
    assert.equal(before.body.value.provider, '', 'a reference would serialize as {}');
    assert.equal(before.body.value.prompt, DEFAULT_PROMPT);

    const written = await call(stub.routes, CONFIG_ROUTE, 'POST', { provider: 'dgx', model: 'm', enabled: false });
    assert.equal(written.status, 200, JSON.stringify(written.body));
    assert.equal(settings.updates[0].id, 'dsh-to-english');
    assert.equal(written.body.value.provider, 'dgx');

    const status = await call(stub.routes, STATUS_ROUTE);
    assert.equal(status.body.provider, 'dgx');
    assert.equal(status.body.enabled, false);
  });

  it('without a settings service reads the entry config itself', async () => {
    const stub = stubCtx(undefined);
    plugin.apply(stub.ctx, Config({ provider: 'dgx', model: 'm' }));
    assert.equal((await call(stub.routes, CONFIG_ROUTE)).body.status, 'unavailable');
    assert.equal((await call(stub.routes, STATUS_ROUTE)).body.provider, 'dgx');
  });
});

describe('live reload of a translated plugin', () => {
  it('re-mounts with the raw config on either cordis', () => {
    // cordis 4.0 (dsh 0.1): `_config` is the raw input, `config` the resolved one.
    assert.deepEqual(rawConfigOf({ _config: { raw: 1 }, config: { resolved: 1 } }), { raw: 1 });
    // cordis 4.2 (dsh 0.3): `_config` is gone and `config` holds the raw input.
    assert.deepEqual(rawConfigOf({ config: { raw: 1 } }), { raw: 1 });
  });
});

/**
 * dsh 0.3 imports `settings.yaml` into entries named like its sections; this
 * section is `dsh-to-english` while the entry is `to-english`, so without the
 * adoption the user's provider/model/prompt would be stranded in
 * `settings.yaml.imported`.
 */
describe('adopting the dsh 0.1 section on dsh 0.3', () => {
  // The keys a real dsh 0.1 profile holds for this plugin.
  const LEGACY = [
    'dsh-to-english:',
    '  enabled: true',
    '  provider: dgx',
    '  model: deepseek-v4-flash',
    '  rewriteRadius: 1',
    '  prompt: Translate it well.',
    '  translateEverything: false',
    'other-plugin:',
    '  x: 1',
    '',
  ].join('\n');

  it('carries every key, because every key is a volatile field of the 0.3 form', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'to-english-home-'));
    try {
      writeFileSync(join(dir, 'settings.yaml.imported'), LEGACY);
      const writes = [];
      const settings = {
        // The 0.3 form's value holds exactly the volatile fields.
        describe: () => [{ ns: TO_ENGLISH_ENTRY_ID, revision: 0, user: undefined, value: plainConfig(Config({})) }],
        update: async (ns, patch, revision) => { writes.push({ ns, patch, revision }); },
      };
      const adopted = await adoptLegacySection(settings, dir, TO_ENGLISH_SETTINGS_NAMESPACE, TO_ENGLISH_ENTRY_ID);
      assert.deepEqual(adopted, {
        enabled: true,
        provider: 'dgx',
        model: 'deepseek-v4-flash',
        rewriteRadius: 1,
        prompt: 'Translate it well.',
        translateEverything: false,
      });
      assert.deepEqual(writes, [{ ns: 'to-english', patch: adopted, revision: 0 }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
