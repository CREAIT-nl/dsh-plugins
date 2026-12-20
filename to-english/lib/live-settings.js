/**
 * Live settings across dsh 0.1 and dsh 0.3.
 *
 * The two runtimes disagree about who owns a plugin's settings:
 *
 * - **dsh 0.1** had plugin-owned namespaces. `settings.register(ns, schema,
 *   { base })` returned a scope the plugin read with `get()` and watched with
 *   `watch()`, and the namespace (`dsh-gen-limit`) was the id every read and
 *   write went through.
 * - **dsh 0.3** removed `register`. A settings form is keyed by the plugin's
 *   **profile entry id** (`gen-limit`), only `.volatile()` Config fields are
 *   editable, a write lands in the profile's `cordis.patch.yml`, and the loader
 *   commits it into the config object the plugin was applied with — each
 *   volatile field is a reference read with `.get()` — then emits
 *   `loader/volatile-update` on the plugin's own fiber. No remount.
 *
 * This keeps one shape for the rest of the plugin on both: a source thunk that
 * returns plain values, and an `onChange` call whenever they may have moved.
 *
 * The file is duplicated, byte for byte, in every package that needs it rather
 * than shared: a shared dependency would mean packages that can no longer be
 * installed independently.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { parse } from 'yaml';

/**
 * Where cordis keeps the root context on a context. `Symbol.for`, so the key is
 * the same whichever copy of cordis built the context: the host's, not this
 * package's own (older ones do not export `Context.root` at all).
 */
const CORDIS_ROOT = Symbol.for('cordis.root');

/**
 * The brand cosmokit puts on a volatile reference. `Symbol.for`, so it is the
 * same symbol whichever copy of cosmokit built the reference.
 */
const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write');

/**
 * Whether a config value is a dsh 0.3 volatile reference.
 * @param value - any config value.
 * @returns true for a reference, which must be read with `.get()`.
 */
export function isVolatileRef(value) {
    return typeof value === 'object' && value !== null && VOLATILE_WRITE in value && typeof value.get === 'function';
}

/**
 * A config with every volatile reference replaced by its current value.
 *
 * Volatile fields sit at fixed object paths, so this descends plain objects
 * only; a reference's own value is an immutable snapshot and is returned as is.
 * @param config - the config as the loader or a settings scope produced it.
 * @returns plain data, safe to hand to code written for dsh 0.1.
 */
export function plainConfig(config) {
    if (isVolatileRef(config)) return config.get();
    if (config === null || typeof config !== 'object' || Array.isArray(config)) return config;
    const proto = Object.getPrototypeOf(config);
    if (proto !== Object.prototype && proto !== null) return config;
    const out = {};
    for (const [key, value] of Object.entries(config)) out[key] = plainConfig(value);
    return out;
}

/**
 * Whether this settings service is the dsh 0.1 namespace provider.
 * @param settings - the resolved `settings` service.
 * @returns true when plugins register their own namespaces.
 */
export function isLegacySettings(settings) {
    return typeof settings?.register === 'function';
}

/**
 * The id a settings read or write goes through on this runtime.
 * @param settings - the resolved `settings` service.
 * @param ns - the dsh 0.1 namespace.
 * @param entryId - the profile entry id this package's bundle patch inserts.
 * @returns `ns` on dsh 0.1, `entryId` on dsh 0.3.
 */
export function settingsFormId(settings, ns, entryId) {
    return isLegacySettings(settings) ? ns : entryId;
}

/** Fiber states that mean the plugin itself is going away. */
const FIBER_UNLOADING = 5;
const FIBER_DISPOSED = 4;

function isUnloading(ctx) {
    const state = ctx.fiber?.state;
    return state === FIBER_UNLOADING || state === FIBER_DISPOSED;
}

/** Whether a settings section holds any value at all. */
function hasValues(section) {
    return typeof section === 'object' && section !== null && Object.keys(section).length > 0;
}

/**
 * Carry a dsh 0.1 settings section over to this plugin's dsh 0.3 form, once.
 *
 * dsh 0.3 imports the old `$DSH_HOME/settings.yaml` itself, but writes each
 * section into the entry *of the same id* and renames the file to
 * `settings.yaml.imported`. These sections are named after the 0.1 namespace
 * (`dsh-gen-limit`), not the entry id (`gen-limit`), so that import finds no
 * entry, logs a warning, and the values survive only in the renamed file.
 *
 * This adopts the section from whichever of the two files exists, and only
 * while the entry has no saved values of its own: after one adoption there are
 * some, so a later boot never repeats it and a later edit is never undone. Keys
 * the 0.3 form does not edit are dropped rather than failing the write.
 * @param settings - the dsh 0.3 `settings` service.
 * @param home - the harness home holding `settings.yaml`.
 * @param ns - the dsh 0.1 namespace, the section's name.
 * @param entryId - the profile entry id, the form's name.
 * @returns the adopted values, or undefined when there was nothing to adopt.
 */
export async function adoptLegacySection(settings, home, ns, entryId) {
    const descriptor = settings.describe({ redactSecrets: false }).find((row) => String(row.ns) === entryId);
    if (descriptor === undefined || hasValues(descriptor.user)) return undefined;
    for (const name of ['settings.yaml.imported', 'settings.yaml']) {
        const path = join(home, name);
        if (!existsSync(path)) continue;
        const section = parse(readFileSync(path, 'utf8'))?.[ns];
        if (!hasValues(section)) return undefined;
        const editable = new Set(Object.keys(descriptor.value ?? {}));
        const adopted = Object.fromEntries(Object.entries(section).filter(([key]) => editable.has(key)));
        if (!hasValues(adopted)) return undefined;
        await settings.update(entryId, adopted, descriptor.revision);
        return adopted;
    }
    return undefined;
}

/**
 * Wire a plugin's settings so `hooks.setSource` always yields the live values.
 *
 * On dsh 0.1 this is what `installSettingsSection` from `@deepseek-ai/dsh-settings`
 * did (register the namespace with the entry config as `base`, follow the
 * scope, fall back to the entry when the service goes away). On dsh 0.3 the
 * entry config *is* the live value, so the source reads it and the volatile
 * update event drives `onChange`; the settings page policy is set to
 * `auto: false` because the package ships its own page.
 * @param ctx - the plugin context.
 * @param ns - the dsh 0.1 namespace.
 * @param schema - the plugin Config.
 * @param entry - the config the plugin was applied with.
 * @param hooks - `setSource(thunk)` and `onChange()`.
 * @param entryId - the profile entry id; given, a dsh 0.1 section is adopted
 *   into the dsh 0.3 form once (see {@link adoptLegacySection}).
 */
export function installLiveSettings(ctx, ns, schema, entry, hooks, entryId) {
    const fromEntry = () => plainConfig(entry ?? {});
    hooks.setSource(fromEntry);

    // dsh 0.3: a settings write is committed into `entry` in place and
    // announced here. On dsh 0.1 nothing emits this event.
    ctx.on('loader/volatile-update', () => {
        if (!isUnloading(ctx)) hooks.onChange();
    });

    ctx.inject(['settings'], (sctx) => {
        const settings = sctx.settings;
        if (!isLegacySettings(settings)) {
            if (typeof settings.configure === 'function') {
                sctx.effect(() => settings.configure({ auto: false }, ctx.fiber), `${ns}: settings page policy`);
            }
            // The form exists once the loader has settled this entry, which is
            // also when dsh 0.3 runs its own import of the file.
            const loader = ctx[CORDIS_ROOT]?.loader;
            if (entryId === undefined || typeof loader?.await !== 'function') return;
            sctx.inject(['profileContext'], (pctx) => {
                loader
                    .await()
                    .then(() => adoptLegacySection(settings, pctx.profileContext.home, ns, entryId))
                    .then((adopted) => {
                        if (adopted !== undefined) ctx.logger?.info?.(`${ns}: adopted dsh 0.1 settings into entry ${entryId}`);
                    })
                    .catch((error) => ctx.logger?.warn?.(`${ns}: dsh 0.1 settings not adopted: ${String(error)}`));
            });
            return;
        }
        // Plain values as the base: the package's own schemastery wraps
        // volatile fields in references on parse, and the dsh 0.1 provider
        // persists and compares plain data.
        const scope = settings.register(ns, schema, { base: fromEntry() });
        hooks.setSource(() => plainConfig(scope.get()));
        sctx.effect(() => () => {
            if (isUnloading(ctx)) return;
            hooks.setSource(fromEntry);
            hooks.onChange();
        });
        hooks.onChange();
        scope.watch(() => {
            if (!isUnloading(ctx)) hooks.onChange();
        });
    });
}
