import * as lib from "../lib/lib.js";

export const hooksManager = {
	/** @type {Map<string, {global: Map<string, Function[]>, byDoc: Map<string, Map<string, Function[]>>}>} */
	_byHook: new Map(),
	_hooksRegistered: new Set(),
	/** Which (hook, document) pairs each effect registered, so removeHooks doesn't scan every document */
	_effectDocs: new Map(),

	/**
	 * @param {string} effectUuid
	 * @param {string} hookName
	 * @param {Function} callable
	 * @param {object} [options]
	 * @param {CanvasEffect} [options.effect]
	 * @param {boolean} [options.callNow]
	 * @param {string} [options.documentUuid]  Only call this for hook calls whose first argument is this document
	 *                                          (or a placeable of it). Document hooks fire for every document of
	 *                                          a type (refreshToken every frame while tokens move), and every
	 *                                          effect's callbacks used to run and compare the document themselves.
	 */
	addHook(effectUuid, hookName, callable, { effect = null, callNow = false, documentUuid = null } = {}) {
		if (!this._hooksRegistered.has(hookName)) {
			lib.debug("registering hook for: " + hookName);
			this._hooksRegistered.add(hookName);
			Hooks.on(hookName, (...args) => {
				this._hookCalled(hookName, ...args);
			});
		}

		let perHook = this._byHook.get(hookName);
		if (!perHook) {
			perHook = { global: new Map(), byDoc: new Map() };
			this._byHook.set(hookName, perHook);
		}
		let byEffect = perHook.global;
		if (documentUuid) {
			byEffect = perHook.byDoc.get(documentUuid);
			if (!byEffect) {
				byEffect = new Map();
				perHook.byDoc.set(documentUuid, byEffect);
			}
			let docs = this._effectDocs.get(effectUuid);
			if (!docs) {
				docs = [];
				this._effectDocs.set(effectUuid, docs);
			}
			docs.push([hookName, documentUuid]);
		}
		let callbacks = byEffect.get(effectUuid);
		if (!callbacks) {
			callbacks = [];
			byEffect.set(effectUuid, callbacks);
		}
		callbacks.push(callable);

		if (callNow) {
			if (effect?._setTimeout) effect._setTimeout(callable, 20);
			else setTimeout(callable, 20);
		}
	},

	_hookCalled(hookName, ...args) {
		const perHook = this._byHook.get(hookName);
		if (!perHook) return;
		this._callAll(hookName, perHook.global, args);
		if (perHook.byDoc.size) {
			const first = args[0];
			const documentUuid = first?.document?.uuid ?? first?.uuid;
			const byEffect = documentUuid && perHook.byDoc.get(documentUuid);
			if (byEffect) this._callAll(hookName, byEffect, args);
		}
	},

	_callAll(hookName, byEffect, args) {
		for (const callbacks of byEffect.values()) {
			for (let i = 0; i < callbacks.length; i++) {
				try {
					callbacks[i](...args);
				} catch (err) {
					console.error(`Sequencer | hook handler for "${hookName}" threw:`, err);
				}
			}
		}
	},

	removeHooks(effectUuid) {
		for (const perHook of this._byHook.values()) {
			perHook.global.delete(effectUuid);
		}
		const docs = this._effectDocs.get(effectUuid);
		if (!docs) return;
		this._effectDocs.delete(effectUuid);
		for (const [hookName, documentUuid] of docs) {
			const byDoc = this._byHook.get(hookName)?.byDoc;
			const byEffect = byDoc?.get(documentUuid);
			if (!byEffect) continue;
			byEffect.delete(effectUuid);
			if (!byEffect.size) byDoc.delete(documentUuid);
		}
	},
};

export const SyncGroups = {
	times: new Map(),
	effectIds: new Map(),

	get(effect) {
		const fullName = effect.data.sceneId + "-" + effect.data.syncGroup;
		const effectIds = new Set(this.effectIds.get(fullName));
		if (effectIds && !effectIds.has(effect.id)) {
			effectIds.add(effect.id);
			this.effectIds.set(fullName, Array.from(effectIds));
		}
		return this.times.get(fullName);
	},

	set(effect) {
		const fullName = effect.data.sceneId + "-" + effect.data.syncGroup;
		this.times.set(fullName, effect.data.creationTimestamp);
		this.effectIds.set(fullName, [effect.id]);
	},

	remove(effect) {
		const fullName = effect.data.sceneId + "-" + effect.data.syncGroup;
		const effectIds = new Set(this.effectIds.get(fullName));
		effectIds.delete(effect.id);
		if (effectIds.size) {
			this.effectIds.set(fullName, Array.from(effectIds));
		} else {
			this.effectIds.delete(fullName);
			this.times.delete(fullName);
		}
	}
};
