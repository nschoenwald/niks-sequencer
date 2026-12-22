import * as lib from "../lib/lib.js";
import * as canvaslib from "../lib/canvas-lib.js";
import { sequencerSocket, SOCKET_HANDLERS } from "../sockets.js";
import CONSTANTS from "../constants.js";
import { isActorEntry } from "./persistence.js";

/** The kinds of data in the database, with the flag each is stored under and the option that removes all of a document's */
const KINDS = {
	effects: { flag: CONSTANTS.EFFECTS_FLAG, removeAll: "removeAllEffects" },
	motions: { flag: CONSTANTS.MOTIONS_FLAG, removeAll: "removeAllMotions" },
	sounds: { flag: CONSTANTS.SOUNDS_FLAG, removeAll: "removeAllSounds" },
};

const MAX_WRITE_ATTEMPTS = 3;

const toArray = (value) => (Array.isArray(value) ? value : value ? [value] : []);

/** Changes can name an entry by its id, its data, or as the stored `[id, data]` pair */
const entryId = (entry) => (typeof entry === "string" ? entry : Array.isArray(entry) ? entry[0] : entry?._id);

const flagManager = {
	/** Changes that haven't been written to the database yet, oldest first */
	pendingChanges: [],
	_writing: Promise.resolve(),
	_latestEffectFlagVersion: false,
	_latestSoundFlagVersion: false,
	_latestMotionFlagVersion: false,
	_databaseId: null,

	get database(){
		if (this._databaseId) {
			const cached = game.journal.get(this._databaseId);
			if (cached) return cached;
			this._databaseId = null;
		}
		const database = game.journal.getName(CONSTANTS.DATABASE_NAME);
		if (database) {
			this._databaseId = database.id;
		}
		return database;
	},

	setup() {
		Hooks.on("renderJournalDirectory", async (app) => {
			let database = this.database;
			if(!database) return;
			let element = app.element.querySelector(`[data-entry-id="${database.id}"]`);
			if(element){
				element.remove();
			}
		});
		for (const hook of ["createJournalEntry", "updateJournalEntry", "deleteJournalEntry"]) {
			Hooks.on(hook, () => this._clearDatabaseCache());
		}
		// Changes made before the database existed
		Hooks.on("createJournalEntry", () => {
			if (this.pendingChanges.length) this.updateFlags();
		});
		Hooks.on("preDeleteJournalEntry", (doc) => {
			let database = this.database;
			if(!database) return;
			return doc !== database;
		})
	},

	/**
	 * Parsed database flags per flag key. Rebuilding them walks every stored effect, sound and motion, and it
	 * happened on every read (getEffectFlags on each created token, three full rebuilds per updateFlags).
	 * Cleared whenever a journal entry changes; the returned arrays are shared, so callers must not mutate them
	 * (they copy or deep-clone them today).
	 */
	_databaseCache: new Map(),

	_clearDatabaseCache() {
		this._databaseCache.clear();
	},

	_getDatabaseData(flag) {
		let database = this.database;
		if(!database){
			return {};
		}
		const cached = this._databaseCache.get(flag);
		if (cached && cached.database === database) return cached.data;
		let flagData = {};
		let flags = foundry.utils.getProperty(database, flag) ?? {};
		for (let [uuid, data] of Object.entries(flags)) {
			let newUuid = uuid.replaceAll("-", ".");
			flagData[newUuid] ??= []
			flagData[newUuid] = flagData[newUuid].concat(data);
		}
		this._databaseCache.set(flag, { database, data: flagData });
		return flagData;
	},

	/**
	 * Only the requested kind is parsed (callers usually read one of the three)
	 */
	getDatabaseFlags() {
		const manager = this;
		return {
			get effects() { return manager._getDatabaseData(CONSTANTS.EFFECTS_FLAG); },
			get motions() { return manager._getDatabaseData(CONSTANTS.MOTIONS_FLAG); },
			get sounds() { return manager._getDatabaseData(CONSTANTS.SOUNDS_FLAG); },
		};
	},

	_latestFlagVersion(key, migrations) {
		if (!this[key]) {
			const versions = Object.keys(migrations);
			versions.sort((a, b) => {
				return foundry.utils.isNewerVersion(a, b) ? -1 : 1;
			});
			if (versions.length) {
				this[key] = versions[0];
			} else {
				this[key] = "1.0.0";
			}
		}
		return this[key];
	},

	get latestEffectFlagVersion() {
		return this._latestFlagVersion("_latestEffectFlagVersion", this.effectMigrations);
	},

	get latestSoundFlagVersion() {
		return this._latestFlagVersion("_latestSoundFlagVersion", this.soundMigrations);
	},

	get latestMotionFlagVersion() {
		return this._latestFlagVersion("_latestMotionFlagVersion", this.motionMigrations);
	},

	effectMigrations: {
		"2.0.0": (inDocument, effectData) => {
			effectData._id = effectData.id;
			effectData.creationTimestamp = effectData.timestamp;

			if (effectData.template) {
				effectData.template = {
					gridSize: effectData.template[0],
					startPoint: effectData.template[1],
					endPoint: effectData.template[2],
				};
			}

			if (effectData.attachTo) {
				effectData.attachTo = {
					active: true,
					align: "center",
					rotation: true,
					bindVisibility: true,
					bindAlpha: true,
				};
				effectData.source = inDocument.uuid;
				const objectSize = canvaslib.get_object_dimensions(inDocument, true);
				effectData.offset = {
					x: effectData.position.x - objectSize.width,
					y: effectData.position.y - objectSize.height,
				};
			} else if (effectData.position) {
				effectData.source = effectData.position;
			}

			if (effectData.reachTowards) {
				effectData.stretchTo = {
					attachTo: false,
					onlyX: false,
				};
			}

			if (effectData.filters) {
				effectData.filters = Object.entries(effectData.filters).map((entry) => {
					return {
						className: entry[0],
						...entry[1],
					};
				});
			}

			effectData.moveSpeed = effectData.speed;

			effectData.target = null;
			effectData.forcedIndex = null;
			effectData.flipX = false;
			effectData.flipY = false;
			effectData.nameOffsetMap = {};
			effectData.sequenceId = 0;

			delete effectData.id;
			delete effectData.timestamp;
			delete effectData.position;
			delete effectData.reachTowards;
			delete effectData.speed;
			delete effectData.audioVolume;
			delete effectData.gridSizeDifference;
			delete effectData.template;

			if (effectData.animatedProperties) {
				delete effectData.animatedProperties.fadeInAudio;
				delete effectData.animatedProperties.fadeOutAudio;
			}

			effectData = foundry.utils.mergeObject(
				effectData,
				effectData.animatedProperties,
			);

			delete effectData.animatedProperties;

			return effectData;
		},

		"2.0.6": (inDocument, effectData) => {
			effectData.private = null;

			return effectData;
		},

		"2.0.8": (inDocument, effectData) => {
			if (effectData.stretchTo) {
				effectData.stretchTo.tiling = false;
			}

			return effectData;
		},

		"2.0.9": (inDocument, effectData) => {
			effectData.tilingTexture = false;

			if (effectData.stretchTo?.tiling !== undefined) {
				if (effectData.stretchTo.tiling) {
					effectData.tilingTexture = {
						scale: { x: 1, y: 1 },
						position: { x: 0, y: 0 },
					};
				}
				delete effectData.stretchTo.tiling;
			}

			return effectData;
		},

		"2.1.0": (inDocument, effectData) => {
			if (effectData.randomOffset) {
				effectData.randomOffset = {
					source: !effectData.target ? effectData.randomOffset : false,
					target: !!effectData.target ? effectData.randomOffset : false,
				};
			}

			if (effectData.nameOffsetMap) {
				Object.values(effectData.nameOffsetMap).forEach((offsetMap) => {
					if (offsetMap.randomOffset) {
						offsetMap.randomOffset = {
							source: !offsetMap.target ? offsetMap.randomOffset : false,
							target: !!offsetMap.target ? offsetMap.randomOffset : false,
						};
					}
				});
			}

			return effectData;
		},

		"3.2.0": (inDocument, effectData) => {
			if (effectData.attachTo?.followRotation !== undefined) {
				effectData.attachTo.bindRotation = effectData.attachTo.followRotation;
				delete effectData.attachTo.followRotation;
			}
			if (effectData.scaleToObject) {
				if (effectData.attachTo?.active) {
					effectData.attachTo.bindScale = true;
				} else if (!effectData.attachTo?.active && !effectData.attachTo?.bindScale) {
					effectData.scaleToObject = false;
					effectData.size = canvaslib.get_object_dimensions(inDocument);
				}
			}
			return effectData;
		},

		"3.2.1": (inDocument, effectData) => {
			if (effectData.noLoop !== undefined) {
				effectData.loopOptions = {
					loops: 1,
					loopDelay: 0,
					endOnLastLoop: false
				}
				delete effectData.noLoop;
			}
			return effectData;
		}
	},

	soundMigrations: {},

	motionMigrations: {},

	/**
	 * Sanitizes the effect data, accounting for changes to the structure in previous versions
	 *
	 * @param inDocument
	 * @returns {array}
	 */
	getEffectFlags(inDocument) {

		if(!inDocument?.uuid) return [];

		let effects = this.getDatabaseFlags().effects[inDocument.uuid] ?? []

		if (!effects?.length) return [];

		effects = foundry.utils.deepClone(effects);

		const changes = [];
		for (let [effectId, effectData] of effects) {
			let effectVersion = effectData?.flagVersion ?? "1.0.0";

			let changesAdded = false;

			if (effectData._id !== effectId) {
				changesAdded = true;
				effectData._id = effectId;
				changes.push(effectData);

				lib.debug(
					`Fixed effect with broken ID ${effectId}`,
				);
			}

			if (effectData.flagVersion === this.latestEffectFlagVersion) continue;

			for (let [version, migration] of Object.entries(this.effectMigrations)) {
				if (!foundry.utils.isNewerVersion(version, effectVersion)) continue;

				effectData = migration(inDocument, effectData);
			}

			lib.debug(
				`Migrated effect with ID ${effectId} from version ${effectVersion} to version ${this.latestEffectFlagVersion}`,
			);

			effectData.flagVersion = this.latestEffectFlagVersion;

			if (!changesAdded) changes.push(effectData);
		}

		if (changes.length) {
			flagManager.addFlags(inDocument.uuid, { effects: changes });
		}

		return effects;
	},

	/**
	 * Adds effects and/or sounds to a given document
	 *
	 * @param inObjectUUID
	 * @param effects
	 * @param motions
	 * @param sounds
	 */
	addFlags: (inObjectUUID, { effects = [], motions = [], sounds = [] }={}) => {
		if (!Array.isArray(effects)) effects = [effects];
		if (!Array.isArray(sounds)) sounds = [sounds];
		if (!Array.isArray(motions)) motions = [motions];
		sequencerSocket.executeAsMainUser(
			SOCKET_HANDLERS.ADD_FLAGS,
			inObjectUUID,
			effects,
			motions,
			sounds,
		);
	},

	/**
	 * Removes effects and/or sounds from a given document
	 *
	 * @param inObjectUUID
	 * @param effects
	 * @param removeAllEffects
	 * @param motions
	 * @param removeAllMotions
	 * @param sounds
	 * @param removeAllSounds
	 */
	removeFlags: (inObjectUUID, {
		effects=[],
		removeAllEffects = false,
		motions=[],
		removeAllMotions=false,
		sounds=[],
		removeAllSounds = false
	}={}) => {
		if (!Array.isArray(effects)) effects = [effects];
		if (!Array.isArray(motions)) motions = [motions];
		if (!Array.isArray(sounds)) sounds = [sounds];
		sequencerSocket.executeAsMainUser(
			SOCKET_HANDLERS.REMOVE_FLAGS,
			inObjectUUID,
			{
				effects,
				removeAllEffects,
				motions,
				removeAllMotions,
				sounds,
				removeAllSounds
			}
		);
	},

	_addFlags: (inObjectUUID, effects, motions, sounds) => {
		flagManager._queueChange(inObjectUUID, {
			add: { effects: toArray(effects), motions: toArray(motions), sounds: toArray(sounds) },
		});
	},

	_removeFlags: (inObjectUUID, options = {}) => {
		const change = { remove: {}, removeAll: {} };
		for (const [kind, { removeAll }] of Object.entries(KINDS)) {
			change.remove[kind] = toArray(options[kind]).map(entryId).filter(Boolean);
			change.removeAll[kind] = !!options[removeAll];
		}
		flagManager._queueChange(inObjectUUID, change);
	},

	_queueChange(uuid, change) {
		if (!uuid) return;
		flagManager.pendingChanges.push({ uuid, attempts: 0, ...change });
		flagManager.updateFlags();
	},

	updateFlags: foundry.utils.debounce(() => flagManager._writeChanges(), 250),

	/**
	 * Writes the pending changes to the database, after any write that is still in progress. Each write replaces a
	 * document's whole list, so it has to start from the result of the one before it.
	 *
	 * @returns {Promise}
	 */
	_writeChanges() {
		flagManager._writing = flagManager._writing.then(async () => {
			const database = flagManager.database;
			if (!database || !flagManager.pendingChanges.length) return;
			const changes = flagManager.pendingChanges;
			flagManager.pendingChanges = [];
			try {
				const update = flagManager._buildUpdate(changes);
				if (Object.keys(update).length) await database.update(update);
			} catch (error) {
				console.error("Sequencer | Could not save persistent effects, sounds or motions", error);
				const retry = changes.filter((change) => ++change.attempts < MAX_WRITE_ATTEMPTS);
				flagManager.pendingChanges = retry.concat(flagManager.pendingChanges);
				if (retry.length) flagManager.updateFlags();
			}
			flagManager._clearDatabaseCache();
		});
		return flagManager._writing;
	},

	/**
	 * Applies changes to the stored entries, and returns the database update for the documents that changed.
	 *
	 * Entries for every linked token of an actor (`persistTokenPrototype`) are stored on the actor.
	 *
	 * @param {Array<object>} changes
	 * @returns {object}
	 */
	_buildUpdate(changes) {
		const update = {};
		const documents = new Map();
		const getDocument = (uuid) => {
			if (!documents.has(uuid)) documents.set(uuid, fromUuidSync(uuid));
			return documents.get(uuid);
		};

		for (const [kind, { flag }] of Object.entries(KINDS)) {
			const stored = flagManager.getDatabaseFlags()[kind];
			// The entries of each document touched so far, shared by all changes of this write
			const working = new Map();
			const entriesOf = (uuid) => {
				if (!working.has(uuid)) working.set(uuid, new Map(stored[uuid] ?? []));
				return working.get(uuid);
			};
			const changed = new Set();

			for (const change of changes) {
				const object = getDocument(change.uuid);
				if (!object) {
					if (stored[change.uuid]) {
						entriesOf(change.uuid).clear();
						changed.add(change.uuid);
					}
					continue;
				}

				const actorUuid = object instanceof TokenDocument && object.actorLink ? object.actor?.uuid : null;
				const owners = actorUuid ? [change.uuid, actorUuid] : [change.uuid];

				for (const entry of change.add?.[kind] ?? []) {
					// An id alone refers to an entry that is stored already
					if (typeof entry === "string") continue;
					const owner = actorUuid && kind !== "motions" && isActorEntry(entry) ? actorUuid : change.uuid;
					for (const uuid of owners) {
						if (uuid !== owner && entriesOf(uuid).delete(entry._id)) changed.add(uuid);
					}
					entriesOf(owner).set(entry._id, entry);
					changed.add(owner);
				}

				for (const uuid of owners) {
					const entries = entriesOf(uuid);
					if (change.removeAll?.[kind] && entries.size) {
						entries.clear();
						changed.add(uuid);
					}
					for (const id of change.remove?.[kind] ?? []) {
						if (entries.delete(id)) changed.add(uuid);
					}
				}
			}

			if (!changed.size) continue;
			update[flag] = {};
			for (const uuid of changed) {
				const key = uuid.replaceAll(".", "-");
				const entries = Array.from(entriesOf(uuid));
				if (entries.length) update[flag][key] = entries;
				else lib.forceDeletionKeyWrapper(update[flag], "-=" + key);
			}
		}
		return update;
	},

	/**
	 * Returns the persistent-motion flags stored on the given document,
	 * running them through any registered motion migrations.
	 *
	 * @param inDocument
	 * @returns {array}
	 */
	getMotionFlags(inDocument) {
		if(!inDocument?.uuid) return [];

		let motions = this.getDatabaseFlags().motions[inDocument.uuid] ?? [];

		if (!motions?.length) return [];

		motions = foundry.utils.deepClone(motions);

		const changes = [];
		for (let [motionId, motionData] of motions) {
			let motionVersion = motionData?.flagVersion ?? "1.0.0";

			if (motionData.flagVersion === this.latestMotionFlagVersion) continue;

			for (let [version, migration] of Object.entries(this.motionMigrations)) {
				if (!foundry.utils.isNewerVersion(version, motionVersion)) continue;

				motionData = migration(inDocument, motionData);
			}

			lib.debug(
				`Migrated motion with ID ${motionId} from version ${motionVersion} to version ${this.latestMotionFlagVersion}`,
			);

			motionData.flagVersion = this.latestMotionFlagVersion;

			changes.push(motionData);
		}

		if (changes.length) {
			flagManager.addFlags(inDocument.uuid, { motions: changes });
		}

		return motions;
	},

	/**
	 * Sanitizes the sound data, accounting for changes to the structure in previous versions
	 *
	 * @param inDocument
	 * @returns {array}
	 */
	getSoundFlags(inDocument) {

		if(!inDocument?.uuid) return [];

		let sounds = this.getDatabaseFlags().sounds[inDocument.uuid] ?? []

		if (!sounds?.length) return [];

		sounds = foundry.utils.deepClone(sounds);

		const changes = [];
		for (let [soundId, soundData] of sounds) {
			let soundVersion = soundData?.flagVersion ?? "1.0.0";

			if (soundData.flagVersion === this.latestSoundFlagVersion) continue;

			for (let [version, migration] of Object.entries(this.soundMigrations)) {
				if (!foundry.utils.isNewerVersion(version, soundVersion)) continue;

				soundData = migration(inDocument, soundData);
			}

			lib.debug(
				`Migrated sound with ID ${soundId} from version ${soundVersion} to version ${this.latestSoundFlagVersion}`,
			);

			soundData.flagVersion = this.latestSoundFlagVersion;

			changes.push(soundData);
		}

		if (changes.length) {
			flagManager.addFlags(inDocument.uuid, { sounds: changes });
		}

		return sounds;
	},

};

export default flagManager;
