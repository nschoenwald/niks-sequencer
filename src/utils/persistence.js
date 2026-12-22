import * as lib from "../lib/lib.js";
import { sequencerSocket } from "../sockets.js";
import PasteManager from "../modules/sequencer-paste-manager.js";
import flagManager from "./flag-manager.js";

/**
 * Whether this client is the one that writes to Sequencer's database. Clean-up that every client could do on its own
 * (e.g. removing entries of deleted documents on scene load) only needs to be requested once.
 *
 * @returns {boolean}
 */
export function isMainUser() {
	return game.users.getDesignatedUser((user) => user.active) === game.user;
}

/**
 * Whether an entry belongs to every linked token of an actor. Those are stored on the actor, not on the token.
 *
 * @param {object} data
 * @returns {boolean}
 */
export function isActorEntry(data) {
	return !!(data?.persistOptions?.persistTokenPrototype && data.attachTo?.active && lib.is_UUID(data.source));
}

/**
 * Points an entry's data at another document.
 */
export function repointToDocument(data, documentUuid) {
	if (lib.is_UUID(data.source)) {
		const maskIndex = data.masks?.indexOf(data.source) ?? -1;
		if (maskIndex !== -1) data.masks[maskIndex] = documentUuid;
		data.source = documentUuid;
	}
	data.sceneId = documentUuid.split(".")[1];
	return data;
}

/**
 * Copies of an actor's entries for one of its linked tokens. Running effects are kept by id, so each token needs its own;
 * the token the entry was created on keeps the stored one.
 *
 * @param {Array<[string, object]>} entries
 * @param {string} tokenUuid
 * @returns {Array<[string, object]>}
 */
export function entriesForToken(entries, tokenUuid) {
	return foundry.utils.deepClone(entries).map(([id, data]) => {
		if (data.source === tokenUuid) return [id, repointToDocument(data, tokenUuid)];
		const tokenEntryId = lib.derive_id(id, tokenUuid);
		data.persistOptions = { ...data.persistOptions, storedAs: { id, source: data.source } };
		data._id = tokenEntryId;
		return [tokenEntryId, repointToDocument(data, tokenUuid)];
	});
}

/**
 * The data to store for a running effect or sound: undoes `entriesForToken`, so changing the copy on one token updates
 * the actor's entry instead of adding another one.
 *
 * @param {object} data
 * @returns {object}
 */
export function toStoredData(data) {
	const storedAs = data?.persistOptions?.storedAs;
	if (!storedAs) return data;
	const stored = foundry.utils.deepClone(data);
	delete stored.persistOptions.storedAs;
	stored._id = storedAs.id;
	return lib.is_UUID(storedAs.source) ? repointToDocument(stored, storedAs.source) : stored;
}

/**
 * The document that an effect or sound is stored on: its actor, the document it is attached to, or its scene.
 *
 * @param {object} data
 * @returns {string}
 */
export function storedDocumentUuid(data) {
	return data.persistOptions?.storedAs?.source
		?? (data.attachTo?.active && lib.is_UUID(data.source) ? data.source : "Scene." + data.sceneId);
}

/**
 * What persistent effects and persistent sounds share: finding the entries to play for a scene or a new document, and
 * working out what to remove from storage when they end.
 */
export class PersistentStore {
	/**
	 * @param {object} options
	 * @param {"effects"|"sounds"} options.kind
	 * @param {string} options.playHandler    Socket handler that plays an entry on other clients
	 */
	constructor({ kind, playHandler }) {
		this.kind = kind;
		this.playHandler = playHandler;
	}

	/** @returns {Array<[string, object]>} */
	read(inDocument) {
		return this.kind === "effects"
			? flagManager.getEffectFlags(inDocument)
			: flagManager.getSoundFlags(inDocument);
	}

	/**
	 * Every stored entry to play on the viewed scene, by the UUID of the document it plays on. Entries of documents that
	 * no longer exist are removed from storage.
	 *
	 * @returns {Map<string, Array<[string, object]>>}
	 */
	collectForScene() {
		const byDocument = new Map();
		const add = (uuid, entries) => byDocument.set(uuid, (byDocument.get(uuid) ?? []).concat(entries));
		for (const [uuid, entries] of Object.entries(flagManager.getDatabaseFlags()[this.kind])) {
			const doc = fromUuidSync(uuid);
			if (!doc) {
				if (isMainUser()) this.removeAll(uuid);
			} else if (doc instanceof foundry.documents.Actor) {
				for (const token of doc.getActiveTokens(true, true)) {
					add(token.uuid, entriesForToken(entries, token.uuid));
				}
			} else if (doc === canvas.scene || doc.parent?.id === canvas.scene.id) {
				add(uuid, foundry.utils.deepClone(entries));
			}
		}
		return byDocument;
	}

	/**
	 * Every stored entry to play on a document that was just created, including those of the document it was pasted from.
	 *
	 * @param {foundry.abstract.Document} inDocument
	 * @returns {Array<[string, object]>}
	 */
	collectForCreatedDocument(inDocument) {
		let entries = this.read(inDocument);
		if (inDocument instanceof TokenDocument && inDocument.actorLink) {
			entries = entries.concat(entriesForToken(this.read(inDocument.actor), inDocument.uuid));
		}
		const pastedFrom = PasteManager.consume(inDocument);
		if (!pastedFrom) return entries;

		const copies = this.read({ uuid: pastedFrom }).map(([, data]) => {
			data._id = foundry.utils.randomID();
			return [data._id, repointToDocument(data, inDocument.uuid)];
		});
		if (copies.length) {
			const datas = copies.map(([, data]) => data);
			flagManager.addFlags(inDocument.uuid, { [this.kind]: datas });
			for (const data of datas) sequencerSocket.executeForOthers(this.playHandler, data, false);
		}
		return entries.concat(copies);
	}

	/**
	 * Finds the running effects or sounds with the given ids, and removes them from storage. Ids can also be the shared
	 * `persistOptions.id` of an actor's entry, which ends it on every token of the actor.
	 *
	 * @param {Array<CanvasEffect|SequencerSound>} running
	 * @param {string[]|false} ids    `false` ends everything
	 * @returns {Array<CanvasEffect|SequencerSound>} The ones to end
	 */
	removeEnded(running, ids) {
		const included = (id) => !ids || ids.includes(id);
		const toEnd = new Set();
		const removals = new Map();
		const remove = (uuid, id) => {
			if (!removals.has(uuid)) removals.set(uuid, new Set());
			removals.get(uuid).add(id);
		};

		for (const entry of running) {
			const { context, data } = entry;
			const isStored = data.persist && !data.temporary;
			const linkedActor = context?.actorLink ? context.actor : null;
			const byId = included(entry.id);
			const bySharedId = !!data.persistOptions?.id && included(data.persistOptions.id);
			if (!byId && !bySharedId) continue;
			toEnd.add(entry);
			if (!isStored || !context) continue;
			if (bySharedId && linkedActor && isActorEntry(data)) {
				for (const [id, stored] of this.read(linkedActor)) {
					if (isActorEntry(stored) && stored.persistOptions.id === data.persistOptions.id) remove(linkedActor.uuid, id);
				}
			} else {
				remove(context.uuid, entry.id);
			}
		}

		for (const [uuid, entryIds] of removals) {
			flagManager.removeFlags(uuid, { [this.kind]: Array.from(entryIds) });
		}
		return Array.from(toEnd);
	}

	/** Removes everything of this kind stored for a document. */
	removeAll(uuid) {
		const option = this.kind === "effects" ? "removeAllEffects" : "removeAllSounds";
		flagManager.removeFlags(uuid, { [option]: true });
	}
}
