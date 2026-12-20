/**
 * dsh-think-level: a thinking level per provider/model, and one control to
 * change it for the session you are in.
 *
 * Host half. The harness treats reasoning effort as a per-request field and
 * offers a per-session dropdown for it, so today the answer to "how hard should
 * this model think" is re-typed in every session and never for a subagent —
 * subagents carry no model selection at all and always run at whatever the
 * provider defaults to. This plugin adds the missing layer:
 *
 *   session selection  >  this plugin's table  >  the adapter's own default
 *
 * ONE listener does it. `agent/request` is the waterfall the loop dispatches
 * once per step to "replace the frozen call configuration", and it is the last
 * seam before `llm.prepareCall` materializes adapter defaults — so at this
 * point `reasoningEffort === undefined` genuinely means nobody has chosen, not
 * "nobody has chosen yet". The listener is PREPENDED so it runs outermost,
 * which puts its post-`next()` rewrite after everything registered later
 * (notably `installModelSelection`, which re-derives the session's effort on
 * every step) — and then it declines to touch an effort that is already set.
 * Outermost is the position that lets it see the final answer; filling only a
 * hole is what keeps the session's own choice winning.
 *
 * The listener is registered untagged, so the scope carrier admits it for every
 * agent (see @deepseek-ai/dsh-scope `scopeTarget`: untagged listeners are
 * global). That is how subagents are covered without a second code path — they
 * reach the same waterfall, with nothing in the effort field, and take the
 * table's answer.
 *
 * What it will NOT do is send an effort the model does not publish:
 * `llm.prepareCall` rejects an unsupported id with UNSUPPORTED_REASONING_EFFORT
 * and the turn dies. A stale row — the model was reconfigured, the adapter
 * changed its levels — is therefore dropped and the request goes out exactly as
 * it would have without this plugin.
 *
 * dsh 0.3 fixes provider, model and effort BEFORE the step is prepared
 * (`agent.model.current()`), and throws if `agent/request` proposes anything
 * else — so there the request listener must pass the configuration through
 * untouched, and the hole is filled one seam earlier instead: the table's level
 * is recorded as the agent's own selection with `agent.model.select()`, at the
 * moment the agent starts running (see `fillSelection`). Same precedence, same
 * restraint (only a selection with no effort, only a level the model
 * publishes), and subagents are covered the same way: every agent passes
 * through the same untagged listeners. Each half is a no-op on the other
 * runtime — dsh 0.1 agents have no `model`.
 *
 * Config is persisted through the dsh settings provider (`dsh-think-level`
 * namespace on dsh 0.1, the `think-level` profile entry on dsh 0.3 — see
 * ./live-settings.js) and edited from the Settings page and the composer pill,
 * both of which read it over the plugin-owned loopback routes in
 * ./settings-routes.js (the harness settings wire only exposes namespaces on
 * its own allowlist, which a plugin cannot widen).
 */
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm';
import { Config, THINK_LEVEL_ENTRY_ID, THINK_LEVEL_SETTINGS_NAMESPACE, effortFor, keyOf, resolveConfig } from './config.js';
import { installGlobalEffortUnpin } from './global-default.js';
import { installLiveSettings, plainConfig } from './live-settings.js';
import { makeSettingsRoutes } from './settings-routes.js';

/** Stable cordis plugin name. */
export const name = 'think-level';

/** Services required before surfaces mount. */
export const inject = [];

/** Settings namespace of this capability. */
export { THINK_LEVEL_SETTINGS_NAMESPACE } from './config.js';

/**
 * The row's schema. dsh 0.3 builds the settings form from this export — without
 * it the entry is "not configurable" and every write is refused.
 */
export { Config };

/**
 * Whether an agent is a dsh 0.3 agent, whose step selection is fixed before
 * `agent/request` and changed only through `agent.model.select()`.
 * @param agent - the agent an event names, if any.
 * @returns true when the agent exposes the 0.3 model API.
 */
function hasModelSelection(agent) {
	return typeof agent?.model?.select === 'function' && typeof agent.model.current === 'function';
}

/**
 * Mount the request listener and its persistence/route wiring.
 * @param ctx - host plugin context.
 * @param config - resolved plugin config (schema defaults applied by the loader).
 */
export function apply(ctx, config) {
	let current = () => plainConfig(config ?? {});
	const resolve = () => resolveConfig(current());

	/**
	 * provider\0model -> the model's reasoning metadata, resolved once.
	 *
	 * Only SUCCESSES are cached. Caching a failure would turn one unreachable
	 * provider into a permanently opinion-free model: the row would sit in the
	 * table looking applied while every request quietly skipped it until the
	 * process restarted.
	 */
	const reasoningCache = new Map();
	/**
	 * The same answers once they have SETTLED, for the one caller that cannot
	 * wait: the dsh 0.3 fill runs inside a synchronous status notification.
	 * Cleared together with `reasoningCache`.
	 */
	const reasoningSettled = new Map();
	const clearReasoning = () => {
		reasoningCache.clear();
		reasoningSettled.clear();
	};

	const reasoningOf = (provider, model, signal) => {
		const key = keyOf(provider, model);
		const hit = reasoningCache.get(key);
		if (hit !== undefined) return hit;
		const llm = ctx.get('llm', false);
		if (llm === undefined) return Promise.resolve(undefined);
		const pending = Promise.resolve(llm.resolveModelInfo(provider, model, signal))
			.then((info) => {
				const reasoning = info?.reasoning;
				if (reasoningCache.get(key) === pending) reasoningSettled.set(key, { reasoning });
				return reasoning;
			})
			.catch(() => { reasoningCache.delete(key); return undefined; });
		reasoningCache.set(key, pending);
		return pending;
	};

	/**
	 * The level the table assigns this route, if the model publishes it.
	 * @param reasoning - the model's reasoning metadata.
	 * @param provider - provider route.
	 * @param model - model id.
	 * @returns the effort id, or undefined for "no opinion".
	 */
	const supportedEffort = (reasoning, provider, model) => {
		const effort = effortFor(resolve(), provider, model);
		if (effort === undefined || reasoning === undefined) return undefined;
		return reasoning.efforts.some((level) => String(level.id) === effort) ? effort : undefined;
	};

	/**
	 * dsh 0.3: record the table's level as the agent's own selection when the
	 * selection has none. The step that is about to be prepared reads it from
	 * `agent.model.current()`, which is the only place 0.3 lets an effort come
	 * from. Never throws: this runs inside the harness's own lifecycle events.
	 * @param agent - a dsh 0.3 agent.
	 * @param wait - await the model's metadata (true) or use only what is
	 *   already known, so the call stays synchronous (false).
	 * @returns a promise when waiting, undefined otherwise.
	 */
	const fillSelection = (agent, wait) => {
		const apply = (selection, reasoning) => {
			const effort = supportedEffort(reasoning, selection.provider, selection.model);
			if (effort === undefined) return;
			// Re-read: the selection may have moved while the metadata loaded.
			const now = agent.model.current();
			if (now?.reasoningEffort !== undefined) return;
			if (now?.provider !== selection.provider || now?.model !== selection.model) return;
			agent.model.select({ provider: selection.provider, model: selection.model, reasoningEffort: ReasoningEffortId(effort) });
		};
		try {
			if (!hasModelSelection(agent)) return undefined;
			const selection = agent.model.current();
			if (selection === undefined || selection.reasoningEffort !== undefined) return undefined;
			if (typeof selection.provider !== 'string' || typeof selection.model !== 'string') return undefined;
			if (effortFor(resolve(), selection.provider, selection.model) === undefined) return undefined;
			if (!wait) {
				const known = reasoningSettled.get(keyOf(selection.provider, selection.model));
				if (known !== undefined) apply(selection, known.reasoning);
				else void reasoningOf(selection.provider, selection.model);
				return undefined;
			}
			return reasoningOf(selection.provider, selection.model)
				.then((reasoning) => { apply(selection, reasoning); })
				.catch(() => {});
		} catch {
			return undefined;
		}
	};

	// Fill in the thinking level when nothing else chose one.
	//
	// Prepended (the trailing `true`) so this runs outermost and its rewrite is
	// the last word — see the module comment. Everything inside the try is
	// best-effort: a throw here would take down the turn over a settings row,
	// so any surprise leaves the request exactly as the rest of the chain
	// assembled it.
	ctx.on('agent/request', async (payload, next) => {
		const resolved = await next();
		try {
			// dsh 0.3 rejects any effort that differs from the step's fixed
			// selection; there the fill happens through `fillSelection` below.
			if (hasModelSelection(payload?.agent)) return resolved;
			if (resolved?.reasoningEffort !== undefined) return resolved;
			if (typeof resolved?.provider !== 'string' || typeof resolved?.model !== 'string') return resolved;
			if (effortFor(resolve(), resolved.provider, resolved.model) === undefined) return resolved;
			const reasoning = await reasoningOf(resolved.provider, resolved.model, payload?.signal);
			const effort = supportedEffort(reasoning, resolved.provider, resolved.model);
			if (effort === undefined) return resolved;
			return { ...resolved, reasoningEffort: ReasoningEffortId(effort) };
		} catch {
			return resolved;
		}
	}, true);

	// dsh 0.3 seams, inert on dsh 0.1 (its agents have no `model`).
	//
	// `agent/created` is awaited before the agent runs its first input, so a
	// new session or subagent has the model's metadata by then; it only warms
	// the cache, so merely opening a session writes nothing to it.
	ctx.on('agent/created', async ({ agent } = {}) => {
		try {
			const selection = hasModelSelection(agent) ? agent.model.current() : undefined;
			if (selection?.reasoningEffort !== undefined || selection === undefined) return;
			if (effortFor(resolve(), selection.provider, selection.model) === undefined) return;
			await reasoningOf(selection.provider, selection.model);
		} catch {
			// best-effort warm-up
		}
	});
	// The agent going `running` is announced synchronously before its first
	// step reads the selection, which makes it the last moment a fill still
	// reaches that step — but only with metadata already known.
	ctx.on('agent/status', ({ agent, status } = {}) => {
		if (status === 'running') fillSelection(agent, false);
	});
	// A route switched mid-turn (or metadata that was not known yet) is caught
	// here; the step in flight is already fixed, so it applies from the next.
	ctx.on('agent/pre-step', async (payload, next) => {
		const decision = await next();
		await fillSelection(payload?.agent, true);
		return decision;
	});

	// An adapter's namespace decides what its models publish, so a write there
	// — this plugin declaring levels for a hand-declared model, or somebody
	// editing settings.yaml with the server up — moves the answer this cache
	// holds. Matching on the `llm-` prefix keeps every adapter covered without
	// naming them; unrelated namespaces move constantly and must not cost a
	// re-resolve.
	ctx.on('settings/document-updated', (ns) => {
		if (String(ns).startsWith('llm-')) clearReasoning();
	});
	// dsh 0.3 also keys provider rows by their own entry ids, which need not
	// start with `llm-`; the registry announces what moved.
	ctx.on('llm/models-updated', () => { clearReasoning(); });
	ctx.on('llm/adapters-updated', () => { clearReasoning(); });

	const sync = () => {
		// The listener reads `resolve()` live, so a table edit needs no
		// re-registration. The model metadata behind it can move for the same
		// reason a row does (a provider reconfigured under the same id), and a
		// settings write is the only moment worth paying a re-resolve for.
		clearReasoning();
	};

	installLiveSettings(ctx, THINK_LEVEL_SETTINGS_NAMESPACE, Config, config ?? {}, {
		setSource: (source) => { current = source; sync(); },
		onChange: sync,
	}, THINK_LEVEL_ENTRY_ID);

	// The harness pins the adapter's own default effort into the global default
	// model selection on every model switch, and a new session inherits it —
	// which would leave the listener above no hole to fill. See ./global-default.js.
	// Scoped-inject because the unpin reads the namespace the moment it mounts,
	// and at `apply` time the settings service is not up yet.
	ctx.inject(['settings'], (sctx) => { installGlobalEffortUnpin(sctx); });

	// Plugin-owned routes for the Settings page and the composer pill.
	// Registered through scoped-inject so they exist only where a webserver
	// does; a headless mount keeps the listener and mounts no surface.
	ctx.inject(['webServer'], (sctx) => {
		const webServer = sctx.get('webServer');
		const routes = makeSettingsRoutes(
			ctx,
			ctx.get('llm', false),
			(provider, model) => reasoningOf(provider, model),
			clearReasoning,
		);
		const disposers = routes.map((route) => webServer.register(route));
		sctx.effect(() => () => {
			for (const dispose of disposers) dispose();
		}, 'dsh-think-level: config routes');
	});
}
