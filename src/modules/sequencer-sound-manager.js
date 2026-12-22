import { sequencerSocket, SOCKET_HANDLERS } from "../sockets.js";
import * as lib from "../lib/lib.js";
import SequenceManager from "./sequence-manager.js";
import { EffectsUIApp } from "../formapplications/effects-ui/effects-ui-app.js";
import flagManager from "../utils/flag-manager.js";
import { PersistentStore, isActorEntry, isMainUser } from "../utils/persistence.js";
import { SequencerSound, SOUND_STATES, bumpSoundGeometryEpoch } from "../sounds/sequencer-sound.js";

export default class SequencerSoundManager {

	static states = SOUND_STATES;

	static #store;

	/** Created on first use: this module and the persistence layer import each other */
	static get store() {
		return (this.#store ??= new PersistentStore({ kind: "sounds", playHandler: SOCKET_HANDLERS.PLAY_SOUND }));
	}

	static setup() {
		Hooks.on("createToken", this._documentCreated.bind(this));
		Hooks.on("createDrawing", this._documentCreated.bind(this));
		Hooks.on("createTile", this._documentCreated.bind(this));
		Hooks.on("createMeasuredTemplate", this._documentCreated.bind(this));
		Hooks.on("createRegion", this._documentCreated.bind(this));
		for (const hook of ["canvasReady", "createWall", "updateWall", "deleteWall", "createRegion", "updateRegion", "deleteRegion"]) {
			Hooks.on(hook, bumpSoundGeometryEpoch);
		}
	}

	/**
	 * Plays the sounds of a given document on creation
	 *
	 * @param inDocument
	 * @returns {*}
	 */
	static async _documentCreated(inDocument) {
		const sounds = this.store.collectForCreatedDocument(inDocument);
		if (!sounds.length) return;
		return this._playSoundsMap(sounds, inDocument);
	}

	/**
	 * Sets up persisting sounds when the scene is first loaded
	 *
	 * @returns {promise}
	 */
	static async initializePersistentSounds() {
		await this.tearDownPersistentSounds();
		const promises = Array.from(this.store.collectForScene(), ([uuid, sounds]) =>
			this._playSoundsMap(sounds, fromUuidSync(uuid))
		);
		await Promise.all(promises);
		Hooks.callAll("sequencerSoundManagerReady");
	}

	/**
	 * Silences every sound on this client when the scene is unloaded. The sounds stay in storage, so persistent ones
	 * play again the next time the scene is viewed.
	 */
	static tearDownPersistentSounds() {
		for (const sound of this.sounds) {
			SequenceManager.RunningSounds.delete(sound.id);
			sound.tearDown();
		}
	}

	/**
	 * Plays multiple sounds at the same time
	 *
	 * @param inSounds
	 * @param inDocument
	 * @returns {Promise<{duration: Promise<number>, promise: Promise<void>}[]>}
	 * @private
	 */
	static _playSoundsMap(inSounds, inDocument) {
		if (inSounds instanceof Map) inSounds = Array.from(inSounds);
		return Promise.all(
			inSounds.map((sound) => {
				if (!SequencerSound.checkShouldPlay(sound[1])) return;
				if (!SequencerSound.checkValid(sound[1])) {
					if (!game.user.isGM) return;
					lib.custom_warning(
						`Sequencer`,
						`Removed sound from ${inDocument.uuid} as it no longer had a valid source or target`
					);
					return flagManager.removeFlags(inDocument.uuid, { sounds: sound[0] });
				}
				return this._playSound(sound[1], false)
					.then((result) => {
						if (!result) {
							lib.debug("Error playing sound");
						}
					})
					.catch((err) => {
						lib.debug("Error playing sound:", err);
					});
			})
		);
	}

	/**
	 * Returns all the currently running sounds
	 *
	 * @returns {Array}
	 */
	static get sounds() {
		return Array.from(SequenceManager.RunningSounds.values());
	}

	/**
	 * Opens the Sequencer Manager with the sounds tab open
	 */
	static show() {
		return EffectsUIApp.show({ tab: "manager" });
	}

	/**
	 * Play an audio file.
	 *
	 * @param {Object} data The data that describes the audio to play.
	 * @param {boolean} [push=false] A flag indicating whether to make other clients play the audio, too.
	 * @returns {Number} A promise that resolves when the audio file has finished playing.
	 */
	static async play(data, push = true) {
		if (!lib.user_can_do("permissions-sound-create")) {
			lib.throttled_custom_warning(
				"Sequencer",
				"SoundManager | play | Players do not have permissions to play sounds. This can be configured in Sequencer's module settings."
			);
			return 0;
		}
		if (push)
			sequencerSocket.executeForOthers(SOCKET_HANDLERS.PLAY_SOUND, data);
		return this._playSound(data);
	}

	/**
	 * @param {Object} data
	 * @param {Boolean} setFlags
	 * @returns {Number}
	 * @private
	 */
	static async _playSound(data, setFlags = true) {

		if (data.delete) return false;

		Hooks.callAll("createSequencerSound", data);

		lib.debug(`Playing sound:`, data);

		let sequencerSound = SequencerSound.make(data);

		// Clients that don't play the sound have no use for the file, except for the one that waits for its duration
		if (sequencerSound.shouldPlaySound || data.creatorUserId === game.user.id) {
			await sequencerSound.load();
		}

		SequenceManager.RunningSounds.add(sequencerSound.id, sequencerSound);

		let promise = sequencerSound.startPlay();

		promise.then(() => {
			SequenceManager.RunningSounds.delete(sequencerSound.id);
			Hooks.callAll("endedSequencerSound", data);
		});

		if (data.persist) {
			if (setFlags && isMainUser()) {
				sequencerSound.addFlags();
			}
		}

		return (data.persist ? sequencerSound.duration : sequencerSound.totalDuration) || 0;
	}

	/**
	 * @param {object} inFilter
	 * @param {object} [options]
	 * @param {boolean} [options.allowEmpty]    Whether no filter at all stands for everything on the viewed scene
	 * @returns {object|false} A normalized copy, or false if nothing in the filter narrows down the sounds
	 * @private
	 */
	static _validateFilters(inFilter, { allowEmpty = false } = {}) {
		if (!inFilter || typeof inFilter !== "object") return false;
		const filter = { ...inFilter };

		if (filter.sounds) {
			filter.sounds = (Array.isArray(filter.sounds) ? filter.sounds : [filter.sounds]).map((sound) => {
				if (!(typeof sound === "string" || sound instanceof SequencerSound))
					throw lib.custom_error(
						"Sequencer",
						"SoundManager | collections in inFilter.sounds must be of type string or SequencerSound",
					);
				return sound instanceof SequencerSound ? sound.id : sound;
			});
		}

		if (filter.name && typeof filter.name !== "string")
			throw lib.custom_error(
				"Sequencer",
				"SoundManager | inFilter.name must be of type string",
			);

		if (filter.sceneId) {
			if (typeof filter.sceneId !== "string")
				throw lib.custom_error(
					"Sequencer",
					"SoundManager | inFilter.sceneId must be of type string",
				);
			if (!game.scenes.get(filter.sceneId))
				throw lib.custom_error(
					"Sequencer",
					"SoundManager | inFilter.sceneId must be a valid scene id (could not find scene)",
				);
		}

		if (filter.origin && typeof filter.origin !== "string")
			throw lib.custom_error(
				"Sequencer",
				"SoundManager | inFilter.origin must be of type string",
			);

		const { sounds, name, sceneId, origin } = filter;
		if (!sounds && !name && !sceneId && !origin && !(allowEmpty && !Object.keys(filter).length)) return false;

		return {
			sounds: sounds || null,
			name: name || null,
			sceneId: sceneId || game.user.viewedScene,
			origin: origin || null,
		};
	}

	static _filterSounds(inFilter) {
		const name = inFilter.name
			? new RegExp("^" + lib.str_to_search_regex_str(lib.safe_str(inFilter.name)) + "$", "u")
			: null;
		return this.sounds.filter((sound) => {
			return (
				(!inFilter.sounds || inFilter.sounds.includes(sound.data._id)) &&
				(!name || (sound.data.name && name.test(sound.data.name))) &&
				(!inFilter.sceneId || sound.data.sceneId === inFilter.sceneId) &&
				(!inFilter.origin || inFilter.origin === sound.data.origin)
			);
		});
	}

	static getSounds(inFilter = {}) {
		const filters = this._validateFilters(inFilter, { allowEmpty: true });
		if (!filters)
			throw lib.custom_error(
				"Sequencer",
				"SoundManager | getSounds | Incorrect or incomplete parameters provided",
			);
		return this._filterSounds(filters);
	}

	static endSounds(inFilter, push = true) {
		const filters = this._validateFilters(inFilter);
		if (!filters)
			throw lib.custom_error(
				"Sequencer",
				"SoundManager | endSounds | Incorrect or incomplete parameters provided",
			);
		const sounds = this._filterSounds(filters);
		if (!sounds?.length) return;
		const ids = this._getIdsToEnd(sounds);
		if (push) {
			sequencerSocket.executeForOthers(SOCKET_HANDLERS.END_SOUNDS, ids);
		}
		return this._endSounds(ids);
	}

	/**
	 * @param inSoundIds
	 * @private
	 */
	static _endSounds(inSoundIds) {
		const soundsToEnd = this.store.removeEnded(this.sounds, inSoundIds);
		return Promise.allSettled(
			soundsToEnd.map((sound) => this._removeSound(sound))
		);
	}

	/**
	 * Ends every sound tied to the given document, and removes any persisted sounds tied to it
	 *
	 * @param {string} inUUID
	 * @returns {Promise}
	 */
	static tiedDocumentDeleted(inUUID) {
		const isTied = (soundData) => (soundData?.tiedDocuments ?? []).includes(inUUID);

		const databaseSounds = flagManager.getDatabaseFlags().sounds;
		for (const [ownerUuid, sounds] of Object.entries(databaseSounds)) {
			const idsToEnd = sounds
				.filter(([, soundData]) => isTied(soundData))
				.map(([soundId]) => soundId);
			if (idsToEnd.length) {
				flagManager.removeFlags(ownerUuid, { sounds: idsToEnd });
			}
		}

		return Promise.allSettled(
			this.sounds
				.filter((sound) => isTied(sound.data))
				.map((sound) => this._removeSound(sound))
		);
	}

	/**
	 * Ends every persistent sound attached to the given document
	 *
	 * @param {string} inUUID
	 */
	static sourceDeleted(inUUID) {
		if (isMainUser() && flagManager.getDatabaseFlags().sounds[inUUID]) this.store.removeAll(inUUID);
		this.sounds
			.filter((sound) => sound.data.persist && sound.data.attachTo?.active && sound.data.source === inUUID)
			.forEach((sound) => this._removeSound(sound));
	}

	static _removeSound(sound) {
		SequenceManager.RunningSounds.delete(sound.id);
		return sound.stop();
	}

	/** Sounds that play on every token of an actor end by the id they share */
	static _getIdsToEnd(sounds) {
		return lib.make_array_unique(sounds.map((sound) =>
			isActorEntry(sound.data) ? sound.data.persistOptions.id ?? sound.id : sound.id
		));
	}

	static endAllSounds(push = true) {
		const ids = this._getIdsToEnd(this.sounds);
		if (push) {
			sequencerSocket.executeForOthers(SOCKET_HANDLERS.END_SOUNDS, ids);
		}
		return this._endSounds(ids);
	}
}
