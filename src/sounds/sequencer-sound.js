import SequencerAnimationEngine from "../modules/sequencer-animation-engine.js";
import * as lib from "../lib/lib.js";
import * as canvaslib from "../lib/canvas-lib.js";
import * as soundlib from "../lib/sound-lib.js";
import { SequencerFileBase } from "../modules/sequencer-file.js";
import CONSTANTS from "../constants.js";
import flagManager from "../utils/flag-manager.js";
import SequencerSoundManager from "../modules/sequencer-sound-manager.js";
import { toStoredData } from "../utils/persistence.js";


/**
 * Bumped when walls or regions change, so placed sounds rebuild their cached sound source (wall sweep).
 */
let soundGeometryEpoch = 0;
export const bumpSoundGeometryEpoch = () => { soundGeometryEpoch++; };

export const SOUND_STATES = {
	STARTING: 0,
	PLAYING: 1,
	ENDING: 2,
	ENDED: 3
}

const global_sound_mixin = (base_class) =>
	class extends base_class {
		get playData() {
			return {
				...this.data.locationOptions,
				...this.playbackOptions,
				// The current fade level, so a loop that starts over neither restarts the fade nor stays silent
				volume: this.volume * this.fadeLevel,
			};
		}

		async playSound(){
			await this.sound.play(this.playData);
		}

		_applyFadeLevel() {
			this.sound.volume = this.volume * this.fadeLevel;
		}
	}

const placed_sound_mixin = (base_class) =>
	class extends base_class {

		movementDuration = 0;

		constructor(...args) {
			super(...args);
			if (this.isSourceDestroyed) {
				this.tearDown();
			}
		}

		async load(){
			await super.load();
			this.movementDuration = this.totalDuration;
			if(this.moveTowards) {
				if (this.data.moveSpeed) {
					const distance = canvaslib.distance_between(
						this.sourcePosition,
						this.targetPosition
					);
					this.movementDuration = (distance / this.data.moveSpeed) * 1000;
				}
				if (this.creationTimeDelta > this.movementDuration) {
					this.position = this.targetPosition;
				}
			}
		}

		async playSound() {
			const playData = this.playData;
			const played = await this.sound.playAtPosition(this.position, this.data.locationOptions?.radius || 1, playData);
			if (!played) {
				// Sound#playAtPosition doesn't start the sound when no listener can hear it yet. Start it muted
				// instead, so it keeps its timing and ends normally; the update ticker raises the volume once
				// a listener is in range. Without this, play() retried every 100ms until someone could hear it.
				const baseEffect = playData.baseEffect;
				const sfx = CONFIG.soundEffects;
				if (baseEffect?.type in sfx && !this.sound.effects.some(e => e.type === baseEffect.type)) {
					this.sound.effects.push(new sfx[baseEffect.type].effectClass(this.sound.context, baseEffect));
				}
				await this.sound.play({ loop: false, ...playData.playbackOptions, volume: 0 });
			}
			// The restart may have changed the effect pipeline, so don't reuse the cached playback state
			this._playbackState = null;
			// Apply the volume right away: SoundsLayer#_configurePlayback sets it to 1 for a listener exactly
			// at the source (always the case for alwaysForGMs), which ignored .volume() until the next tick.
			this._updatePlayback();
		}

		update() {
			if (this.state === SOUND_STATES.ENDED) return;
			this._updatePlayback();
		}

		/**
		 * The point sound source for this sound. Building one runs a wall sweep (`_createShapes`), so it is kept
		 * and only re-initialized when its position, radius or settings change, and rebuilt when walls or
		 * regions change (`soundGeometryEpoch`). Before, a new source was built for every sound every frame.
		 *
		 * @returns {{source: PointSoundSource, changed: boolean}}
		 * @private
		 */
		_getSoundSource(init, sourceDataRef) {
			const last = this._soundSourceKey;
			const unchanged = this._soundSource && last
				&& last.epoch === soundGeometryEpoch
				&& last.x === init.x && last.y === init.y && last.elevation === init.elevation
				&& last.radius === init.radius && last.walls === init.walls
				&& last.sourceData === sourceDataRef;
			if (unchanged) return { source: this._soundSource, changed: false };
			// Rebuild on geometry changes: re-initializing with unchanged data wouldn't redo the wall sweep
			if (!this._soundSource || last?.epoch !== soundGeometryEpoch) {
				this._soundSource = new CONFIG.Canvas.soundSourceClass({ object: null });
			}
			this._soundSource.initialize(init);
			this._soundSourceKey = {
				epoch: soundGeometryEpoch,
				x: init.x, y: init.y, elevation: init.elevation,
				radius: init.radius, walls: init.walls,
				sourceData: sourceDataRef,
			};
			return { source: this._soundSource, changed: true };
		}

		_updatePlayback() {
			if (!this.sound?.gain) return;

			const volume = this.volume;

			let {
				easing = true,
				walls = false,
				gmAlways = false,
				sourceData,
				radius = 1,
				muffledEffect = { type: "lowpass", intensity: 5 }
			} = this.data.locationOptions ?? {};

			let sourcePosition = this.sourcePosition;

			// Reuse a single empty fallback so the per-frame cache in
			// _resolveLevelForSourceData stays hot.
			sourceData ??= (this._emptySourceData ??= {});
			const resolvedSourceData = this._resolveLevelForSourceData(sourceData, sourcePosition);

			const { source, changed } = this._getSoundSource({
				x: sourcePosition.x,
				y: sourcePosition.y,
				elevation: sourcePosition.elevation ?? 0,
				radius: canvas.dimensions.distancePixels * radius,
				walls,
				...resolvedSourceData
			}, resolvedSourceData);

			const listeners = (gmAlways && game.user.isGM) ? [sourcePosition] : canvas.sounds.getListenerPositions();

			// Volume, muffling and pan only depend on the source and the listeners. Skip the listener loop and
			// the wall / surface collision test in _configurePlayback while neither has changed.
			let listenerKey = `${canvas.level?.id ?? ""}`;
			for (const l of listeners) listenerKey += `|${l.x},${l.y},${l.elevation}`;
			let playback = this._playbackState;
			const recompute = changed || !playback || playback.listenerKey !== listenerKey;

			if (recompute) {
				const config = { sound: this.sound, source, listener: undefined, volume: 0, walls, muffled: false, pan: 0 };

				// Configure playback volume using the closest listener position
				for (const l of listeners) {
					const v = volume * source.getVolumeMultiplier(l, { easing });
					// Keep the loudest listener, like Sound#playAtPosition. Before, the last listener always won,
					// so a player with several tokens only heard the sound near the last one.
					if (v <= config.volume) continue;
					Object.assign(config, { listener: l, volume: v, pan: 0 });
					let ray = new foundry.canvas.geometry.Ray(l, sourcePosition)
					if(this.data.panSound?.active && ray.distance > 0) {
						const normalized_x = ray.dx / ray.distance; // -1..1

						const panned_value = soundlib.ease_pan_value(normalized_x, 1.6);
						let pan_ease_factor = 1.0;

						if(this.data.panSound?.innerEaseDistance > 0) {
							const inner_ease_distance = this.data.panSound?.innerEaseDistance || 0;
							const outer_ease_distance = (
								this.data.panSound?.outerEaseDistance || Math.min(inner_ease_distance * 2, this.data.locationOptions?.radius ?? 1)
							);
							const inner_ease_distance_pixels = (inner_ease_distance / canvas.grid.distance) * canvas.grid.size;
							const outer_ease_distance_pixels = (outer_ease_distance / canvas.grid.distance) * canvas.grid.size;
							pan_ease_factor = soundlib.calculate_pan_factor(ray.distance, inner_ease_distance_pixels, outer_ease_distance_pixels);
						}

						// Within the ease distance => closer to 0, beyond it => full pan
						config.pan = panned_value * pan_ease_factor;
					}
				}

				const configuredVolume = config.volume;
				canvas.sounds._configurePlayback(config);
				if (config.listener) {
					config.volume = configuredVolume;
				}

				let applyEffect = false;
				let hasMuffledEffect = this.sound.effects.findIndex(e => e.type === muffledEffect.type);

				// Sound#playAtPosition adds another muffled effect each time a looping sound restarts while
				// muffled. This block only runs on changes now, so remove every extra copy at once.
				for (let i = this.sound.effects.length - 1; i >= 0; i--) {
					if (this.sound.effects[i].type !== muffledEffect.type) continue;
					if (config.muffled && i === hasMuffledEffect) continue;
					this.sound.effects[i].disconnect();
					this.sound.effects.splice(i, 1);
					applyEffect = true;
				}

				if (hasMuffledEffect === -1 && config.muffled) {
					const sfx = CONFIG.soundEffects;
					let effect;
					if (config.muffled && (muffledEffect?.type in sfx)) {
						const muffledCfg = sfx[muffledEffect.type];
						effect = new muffledCfg.effectClass(this.sound.context, muffledEffect);
						this.sound.effects.push(effect);
					}
					applyEffect = true;
				}

				let hasPanner = this.sound.effects.findIndex(e => e.type === "panner");
				if(this.data.panSound) {
					this.panner ||= this.sound.context.createStereoPanner();
					this.panner.type = "panner"
					if (hasPanner === -1) {
						this.sound.effects.push(this.panner);
						applyEffect = true;
					}
				}

				if(applyEffect) {
					this.sound.applyEffects(this.sound.effects);
				}

				const panChanged = !playback || playback.pan !== config.pan;
				playback = this._playbackState = { listenerKey, volume: config.volume, pan: config.pan };

				if(this.data.panSound && panChanged) {
					const t = this.sound.context.currentTime;
					this.panner.pan.cancelScheduledValues(t);
					this.panner.pan.setValueAtTime(this.panner.pan.value, t);
					this.panner.pan.linearRampToValueAtTime(config.pan, t + 0.03);
				}
			}

			// Applied every frame: fades animate the fade level
			this.sound.volume = this.isSourceHidden ? 0 : playback.volume * this.fadeLevel;
		}

		get playData() {
			const volume = this.isSourceHidden ? 0 : this.volume;
			// `sourceData ??= {}` would alloc a fresh empty object every
			// call and defeat the per-frame memoization in
			// _resolveLevelForSourceData. Reuse a single empty fallback.
			const baseSourceData = this.data.locationOptions?.sourceData
				?? (this._emptySourceData ??= {});
			const sourceData = this._resolveLevelForSourceData(baseSourceData, this.sourcePosition);
			return {
				easing: true,
				walls: false,
				gmAlways: false,
				radius: 1,
				muffledEffect: { type: "lowpass", intensity: 5 },
				...this.data.locationOptions,
				sourceData,
				playbackOptions: this.playbackOptions,
				volume
			}
		}

		/**
		 * Merge a scene level id into the PointSoundSource init payload
		 * so Foundry's cross-level attenuation works. Honors `.onLevels()`.
		 *
		 * Called per frame for moving sounds via the update ticker, so
		 * the result is memoized on `(baseSourceData ref, elevation)`.
		 * The `.onLevels()` restriction Set is built once and resolves
		 * names against the scene the sound is playing in.
		 *
		 * @param {object} baseSourceData
		 * @param {{elevation?: number}|undefined} position
		 * @returns {object}
		 * @private
		 */
		_resolveLevelForSourceData(baseSourceData, position) {
			if (!CONSTANTS.IS_V14) return baseSourceData;
			if (baseSourceData?.level !== undefined) return baseSourceData;
			if (typeof canvas?.inferLevelFromElevation !== "function") return baseSourceData;
			const elevation = position?.elevation ?? 0;
			if (this._levelResolvedSourceData
				&& this._levelResolvedBase === baseSourceData
				&& this._levelResolvedElevation === elevation) {
				return this._levelResolvedSourceData;
			}
			if (this._levelRestrictionSet === undefined) {
				this._levelRestrictionSet = this._buildLevelRestrictionSet();
			}
			const level = canvas.inferLevelFromElevation(elevation, {
				levels: this._levelRestrictionSet || undefined
			});
			const resolved = level ? { ...baseSourceData, level: level.id } : baseSourceData;
			this._levelResolvedBase = baseSourceData;
			this._levelResolvedElevation = elevation;
			this._levelResolvedSourceData = resolved;
			return resolved;
		}

		/**
		 * Resolve `.onLevels()` entries (ids or names) to a Set of ids
		 * against the scene the sound is playing in. Returns null when
		 * no restriction is set, an empty Set when entries were given
		 * but none resolved (so Foundry sees no allowed levels).
		 *
		 * @returns {Set<string>|null}
		 * @private
		 */
		_buildLevelRestrictionSet() {
			const entries = this.data.levels;
			if (!entries?.length) return null;
			const sceneLevels = canvas?.scene?.levels;
			const ids = new Set();
			for (const entry of entries) {
				if (sceneLevels?.get(entry)) {
					ids.add(entry);
					continue;
				}
				const byName = sceneLevels?.getName?.(entry);
				if (byName) ids.add(byName.id);
			}
			return ids;
		}

		animate() {
			super.animate();
			canvas.app.ticker.add(this.update, this);

			if (this.data.moveTowards && this.creationTimeDelta <= this.movementDuration) {
				const sourcePos = this.sourcePosition;
				const targetPos = this.targetPosition;

				SequencerAnimationEngine.addAnimation(this.id, {
					target: this,
					propertyName: "position.x",
					from: sourcePos.x,
					to: targetPos.x,
					duration: this.movementDuration,
					ease: this.data.moveTowards.ease ?? "linear",
					delay: 0,
					absolute: true
				});

				SequencerAnimationEngine.addAnimation(this.id, {
					target: this,
					propertyName: "position.y",
					from: sourcePos.y,
					to: targetPos.y,
					duration: this.movementDuration,
					ease: this.data.moveTowards.ease ?? "linear",
					delay: 0,
					absolute: true
				});
			}
		}

		_cleanUp() {
			canvas.app.ticker.remove(this.update, this);
			this.panner?.disconnect();
			super._cleanUp();
		}
	};

const persistent_sound_mixin = (base_class) =>
	class extends base_class {
		stop({ finished = false } = {}) {
			// When it is ended by something else, that also takes care of removing it from storage
			if (finished && this.context) {
				flagManager.removeFlags(this.context.uuid, { sounds: toStoredData(this.data)._id });
			}
			super.stop({ finished });
		}

		_getEndDuration() {
			const extraEndDuration = this.data.extraEndDuration || 0;
			return Math.max(extraEndDuration, this.fadeOut(extraEndDuration));
		}

		get _fadesIn() {
			return super._fadesIn && this.creationTimeDelta <= this.data.fadeIn.duration;
		}

		/** A sound without a set number of loops has no end to fade out towards. It fades out when it is ended. */
		get _fadesOutAtEnd() {
			return super._fadesOutAtEnd && !!this.totalLoops;
		}

		get startOffset() {
			// Clients that start it later (e.g. after a reload) join where it would be by now
			if (this._started || this.creationTimeDelta <= this.soundDuration) return super.startOffset;
			if (this.loopTimes) {
				const { loopStart, loopEnd } = this.loopTimes;
				return loopStart + ((this.creationTimeDelta - loopStart) % (loopEnd - loopStart));
			}
			return super.startOffset + (this.creationTimeDelta % this.duration);
		}

		get loopDuration() {
			return this._started ? super.loopDuration : super.loopDuration - (this.startOffset - super.startOffset);
		}

		get isLoopingSound() {
			return true;
		}
	}

export class SequencerSound {

	/**
	 * @property {string} id - Unique identifier for the sound.
	 */
	id;

	/**
	 * @property {Object} data - The data associated with the sound.
	 */
	data;

	/**
	 * @property {Object} twister - Mersenne Twister instance for random number generation.
	 */
	twister;

	/**
	 * @property {number} actualCreationTime - The actual creation time of the sound.
	 */
	actualCreationTime;

	/**
	 * @property {number} creationTimeDelta - The difference in time since the sound was created and when it started playing.
	 */
	creationTimeDelta;

	/**
	 * @property {number} state - The current state of the sound.
	 * Possible values are:
	 * - 0: STARTING - The sound is in the process of starting.
	 * - 1: PLAYING - The sound is currently playing.
	 * - 2: ENDING - The sound is in the process of ending.
	 * - 3: ENDED - The sound has finished playing.
	 */
	state;

	/**
	 * @property {Object|null} sound - The sound object instance.
	 */
	sound;

	/**
	 * @property {number|null} totalDuration - The total playback duration of the sound.
	 */
	totalDuration;

	/**
	 * @property {number|null} soundDuration - The duration of the actual sound file.
	 */
	soundDuration;

	/**
	 * @property {number|null} startTime - The start time of the sound in milliseconds.
	 */
	startTime;

	/**
	 * @property {number|null} endTime - The end time of the sound in milliseconds.
	 */
	endTime;

	/**
	 * @private
	 * @property {Object|null} #file - The file metadata associated with the sound.
	 */
	#file;

	/**
	 * @property {boolean} shouldPlaySound - Whether the sound should play based on user settings.
	 */
	shouldPlaySound;

	/**
	 * @property {Object|null} panner - Stereo panner node for sound effects.
	 */
	panner;

	/**
	 * @property {number} loops - Number of loops the sound is configured to play.
	 */
	loops;

	/**
	 * @property {number} loopDelay - Delay between loops in milliseconds.
	 */
	loopDelay;

	/**
	 * @property {number} currentLoop - The current loop count.
	 */
	currentLoop = 1;

	/**
	 * @property {Object|null} _sourcePosition - The source position of the sound on canvas.
	 */
	_sourcePosition;

	/**
	 * @property {Object|null} _targetPosition - The target position of the sound on canvas.
	 */
	_targetPosition;

	/**
	 * @property {Object|null} loopTimes - Information about the loop's start and end times.
	 */
	loopTimes;

	/**
	 * @property {Object|null} position - The current playback position of the sound.
	 */
	position;

	/**
	 * The resolve method for the promise of the sound finishing;
	 */
	#resolve;

	/**
	 * `[hookName, hookId]` pairs for the delete hooks of this sound's tied documents.
	 */
	#tiedDocumentHooks = [];

	constructor(data) {
		this.id = data._id
		this.data = data;
		this.twister = lib.createMersenneTwister(data.seed);
		this.actualCreationTime = (+new Date());
		this.creationTimeDelta = this.actualCreationTime - this.data.creationTimestamp;
		this.state = SOUND_STATES.STARTING;
		this.shouldPlaySound = game.settings.get("sequencer", "soundsEnabled") &&
			game.user.viewedScene === data.sceneId &&
			(!data?.users?.length || data?.users?.includes(game.userId));
		this.panner = null;
		this.totalLoops = this.data.loopOptions.loops ?? 0;
		this.delayBetweenLoops = this.data.loopOptions.loopDelay ?? 0;
		this.position = this.sourcePosition;
	}

	/**
	 * The volume before fades and distance.
	 */
	get volume() {
		return this.data.volume ?? 0.8;
	}

	/**
	 * How far the sound is faded in, from 0 to 1. This is what fades animate.
	 */
	get fadeLevel() {
		return this.sound?.volume_multiplier ?? 1.0;
	}

	set fadeLevel(value) {
		this.sound.volume_multiplier = value;
		this._applyFadeLevel();
	}

	/** Placed sounds apply their volume every frame anyway. */
	_applyFadeLevel() {}

	/**
	 * Whether the sound is silent because it is attached to a hidden document.
	 */
	get isSourceHidden() {
		const attachTo = this.data.attachTo;
		return !!(attachTo?.active && attachTo.bindVisibility !== false && this.sourceDocument?.hidden);
	}

	static make(data) {
		if (data.persist && data.source && !data.global) {
			return new SequencerPersistentPlacedSound(data);
		} else if (data.source && !data.global) {
			return new SequencerPlacedSound(data);
		} else if (data.persist) {
			return new SequencerPersistentGlobalSound(data);
		}
		return new SequencerGlobalSound(data);
	}

	get sourcePosition() {
		if (this.data.attachTo?.active) {
			if (!this.isSourceDestroyed) {
				let position = canvaslib.get_object_position(this.source, { ignoreMotion: this.data.ignoreSourceMotion });
				let offset = canvaslib.getOffsetFromData(this.data, { type: "source", twister: this.twister });
				let elevation = this.data.attachTo.bindElevation ? this._getSourceElevation(position.elevation) : 0;
				this._sourcePosition = {
					x: position.x - offset.x,
					y: position.y - offset.y,
					elevation: this._applyElevationOverride(elevation),
				};
			}
		} else if (!this._sourcePosition) {
			const fromData = this.data.source ? canvaslib.getPositionFromData(this.data, "source", this.twister) : false;
			if (fromData) {
				fromData.elevation = this._applyElevationOverride(this._getSourceElevation(fromData.elevation));
			}
			this._sourcePosition = fromData;
		}
		return this._sourcePosition;
	}

	/**
	 * The elevation a sound placed on its source is heard from.
	 * - V14 listens from a token's movement origin, half its depth above its elevation. A sound at the
	 *   token's elevation was too far below it for the default radius of 1, so it never played.
	 *
	 * @param {number|undefined} elevation
	 * @returns {number}
	 * @private
	 */
	_getSourceElevation(elevation) {
		if (!Number.isFinite(elevation)) return 0;
		const doc = this.sourceDocument;
		if (doc instanceof foundry.documents.TokenDocument && typeof doc.getListenerPosition === "function") {
			const listenerElevation = doc.getListenerPosition().elevation;
			if (Number.isFinite(listenerElevation)) return elevation + (listenerElevation - doc.elevation);
		}
		return elevation;
	}

	_applyElevationOverride(baseElevation) {
		const override = this.data.elevation;
		if (!override) return baseElevation;
		if (override.absolute) return override.elevation ?? 0;
		return baseElevation + (override.elevation ?? 0);
	}

	get targetPosition() {
		if (!this._targetPosition) {
			this._targetPosition = this.data.target ? canvaslib.getPositionFromData(this.data, "target", this.twister) : false;
		}
		return this._targetPosition;
	}

	_validateObject(inObject) {
		if (lib.is_UUID(inObject) || !canvaslib.is_object_canvas_data(inObject)) {
			inObject = lib.get_object_from_scene(inObject, this.data.sceneId);
			inObject = inObject?._object ?? inObject;
		}
		return inObject;
	}

	_getObjectByID(inIdentifier, specific = false, returnSource = false) {
		let source = inIdentifier;
		let offsetMap = this._nameOffsetMap?.[inIdentifier];
		if (offsetMap) {
			if (specific) {
				source = (returnSource
						? offsetMap?.sourceObj || offsetMap?.targetObj
						: offsetMap?.targetObj || offsetMap?.sourceObj
				) || source;
			} else {
				source = offsetMap?.targetObj || offsetMap?.sourceObj || source;
			}
		} else {
			source = this._validateObject(source);
		}
		return source;
	}

	/**
	 * Whether the source of this sound has been destroyed
	 *
	 * @returns {boolean}
	 */
	get isSourceDestroyed() {
		return (
			this.source && this.source?.destroyed && (!this.sourceDocument?.object || this.sourceDocument?.object?.destroyed || this.source.constructor.name === "Crosshairs")
		);
	}

	get source() {
		if (!this._source && this.data.source) {
			const getDifferentTarget = this.data.source === this.data.target;
			this._source = this._getObjectByID(this.data.source?.uuid ?? this.data.source, getDifferentTarget, true) ?? this.data.source;
			this._source = this._source?._object ?? this._source;
		}
		return this._source;
	}

	get sourceDocument() {
		return this.source?.document ?? this.source;
	}

	get target() {
		if (!this._target && this.data.target) {
			const getDifferentTarget = this.data.source === this.data.target;
			this._target = this._getObjectByID(this.data.target?.uuid ?? this.data.target, getDifferentTarget, false) ?? this.data.target;
			this._target = this._target?._object ?? this._target;
		}
		return this._target;
	}

	get targetDocument() {
		return this.target?.document ?? this.target;
	}

	get context() {
		return this.data.attachTo?.active && this.sourceDocument
			? this.sourceDocument
			: game.scenes.get(this.data.sceneId);
	}

	static checkShouldPlay(data) {
		return !data.local || data.creatorUserId === game.user.id;
	}

	static checkValid(data) {
		if (data.delete) {
			return false;
		}
		let sourceExists = true;
		let targetExists = true;
		if (data.source && lib.is_UUID(data.source)) {
			sourceExists = fromUuidSync(data.source);
		}
		if (data.target && lib.is_UUID(data.target)) {
			targetExists = fromUuidSync(data.target);
		}
		for (let tiedDocumentUuid of data?.tiedDocuments ?? []) {
			if (tiedDocumentUuid && lib.is_UUID(tiedDocumentUuid)) {
				let tiedDocumentExists = fromUuidSync(tiedDocumentUuid);
				if (!tiedDocumentExists) return false;
			}
		}
		if (
			data.source &&
			lib.is_UUID(data.source) &&
			data.target &&
			lib.is_UUID(data.target)
		) {
			const sourceScene = data.source.split(".")[1];
			const targetScene = data.target.split(".")[1];
			if (sourceScene !== targetScene || sourceScene !== data.sceneId)
				return false;
		}
		return sourceExists && targetExists;
	}

	get startOffset() {
		return (this.startTime ?? 0)
	}

	get isLoopingSound() {
		return this.loopTimes !== undefined || (this.totalLoops && this.currentLoop < this.totalLoops);
	}

	get looping() {
		if (this.delayBetweenLoops) return false;
		if (this.isLoopingSound && this.state === SOUND_STATES.PLAYING) return true;
		// A sound with a duration longer than its file repeats until the duration is over
		return !this.loopTimes && this.duration > this.endTime - this.startTime;
	}

	get playbackOptions() {
		let loopStart = (this.startTime ?? 0);
		let loopEnd = (this.endTime ?? 0);
		let offset = this.startOffset / 1000;
		if(this.loopTimes && this.isLoopingSound){
			if(this.state === SOUND_STATES.PLAYING){
				loopStart = this.loopTimes.loopStart;
				offset = this.loopTimes.loopStart / 1000;
			}
			if(this.state === SOUND_STATES.STARTING || this.state === SOUND_STATES.PLAYING){
				loopEnd = this.loopTimes.loopEnd;
			}
			if(this.state === SOUND_STATES.ENDING && this._started){
				offset = (this.loopTimes.forcedEnd || this.loopTimes.loopEnd) / 1000;
			}
		}
		return {
			offset,
			loop: this.looping,
			loopStart: loopStart / 1000,
			loopEnd: loopEnd / 1000,
			channel: this.data.channel || "interface",
			delay: 0
		};
	}

	async load() {
		if (!this.sound) {
			let placedOnCanvas = this.data.source && !this.data.global;
			let sound = new foundry.audio.Sound(this.getFile(), {
				context: placedOnCanvas ? game.audio.environment : game.audio.interface
			});
			await sound.load();
			this.sound = sound;
		}
		this.soundDuration = (this.sound.duration || 0) * 1000;

		this.startTime = 0;
		this.endTime = this.soundDuration;

		if (this.data.time?.start) {
			if (this.data.time.start.isPerc) {
				this.startTime = this.data.time.start.value * this.soundDuration;
			} else {
				this.startTime = this.data.time.start.value;
			}
		}
		if (this.data.time?.end) {
			if (this.data.time.end.isPerc) {
				this.endTime = this.soundDuration - (this.soundDuration * this.data.time.end.value);
			} else {
				this.endTime = this.data.time.isRange
					? this.data.time.end.value
					: this.soundDuration - this.data.time.end.value;
			}
		}

		this.duration = this.data.duration === false
			? this.endTime - this.startTime
			: this.data.duration;

		this.totalDuration = this.duration;

		if (this.totalLoops) {
			this.totalDuration = (this.duration + this.delayBetweenLoops) * this.totalLoops - this.delayBetweenLoops;
		}

		if (
			this.file?.markers &&
			this.startTime === 0 &&
			this.endTime === this.duration
		) {
			this.loopTimes = {
				loopStart: this.file.markers.loop.start,
				loopEnd: this.file.markers.loop.end,
				forcedEnd: this.file.markers.forcedEnd,
			};
		}

		this.sound.data = this.data;
		this.sound.sound_id = this.data._id;
		this.sound.volume_multiplier = this._fadesIn ? 0.0 : 1.0;
	}

	get file() {
		if (this.#file){
			return this.#file;
		}
		let file;

		if (this.data.customRange) {
			const template = this.data.template
				? [this.data.template.gridSize, this.data.template.startPoint, this.data.template.endPoint]
				: [100, 0, 0];
			file = SequencerFileBase.make(
				this.data.file,
				"temporary.range.file",
				{ template },
			);
		} else if (Sequencer.Database.entryExists(this.data.file)) {
			file = Sequencer.Database.getEntry(this.data.file).clone();
		} else {
			file = SequencerFileBase.make(this.data.file);
		}

		if (lib.is_real_number(this.data.forcedIndex)) {
			file.fileIndex = this.data.forcedIndex;
		}
		this.#file = file;
		return file;
	}

	getFile() {
		if (this.file.rangeFind && this.source && this.target){
			let distance = (new foundry.canvas.geometry.Ray(this.sourcePosition, this.targetPosition)).distance;
			return this.file.getFileForDistance(distance);
		}
		return this.file.getFile();
	}

	async playSound(){
		throw new Error("NotImplementedError: playSound() must be implemented by a subclass of SequencerSound.");
	}

	startPlay() {
		let { promise, resolve } = Promise.withResolvers();
		this.#resolve = resolve;
		if (this.state === SOUND_STATES.ENDED) {
			resolve();
			return promise;
		}
		this.#addTiedDocumentHooks();
		this.play().catch((error) => {
			console.error(`Sequencer | Could not play sound ${this.sound?.src}`, error);
			this.tearDown();
		});
		return promise;
	}

	#addTiedDocumentHooks() {
		for (const tiedDocumentUuid of this.data.tiedDocuments ?? []) {
			const tiedDocument = fromUuidSync(tiedDocumentUuid);
			if (!tiedDocument) continue;
			const hookName = "delete" + tiedDocument.documentName;
			const hookId = Hooks.on(hookName, (doc) => {
				if (doc.uuid !== tiedDocumentUuid) return;
				SequencerSoundManager.tiedDocumentDeleted(tiedDocumentUuid);
			});
			this.#tiedDocumentHooks.push([hookName, hookId]);
		}
		// Other sounds end on their own, and are heard from the last position until then
		if (this.data.persist && this.data.attachTo?.active && lib.is_UUID(this.data.source) && this.sourceDocument) {
			const hookName = "delete" + this.sourceDocument.documentName;
			const hookId = Hooks.on(hookName, (doc) => {
				if (doc.uuid !== this.data.source) return;
				SequencerSoundManager.sourceDeleted(this.data.source);
			});
			this.#tiedDocumentHooks.push([hookName, hookId]);
		}
	}

	#removeTiedDocumentHooks() {
		for (const [hookName, hookId] of this.#tiedDocumentHooks) {
			Hooks.off(hookName, hookId);
		}
		this.#tiedDocumentHooks = [];
	}

	/** Whether the audio has started playing at least once */
	_started = false;

	/** Whether the sound was told to end, and is fading out or playing its last part */
	_stopping = false;

	_timeouts = new Set();

	_setTimeout(callback, ms) {
		const id = setTimeout(() => {
			this._timeouts.delete(id);
			callback();
		}, ms);
		this._timeouts.add(id);
		return id;
	}

	/**
	 * Plays the audio from the start or, for a sound that loops, the next loop.
	 */
	async play() {

		if (this.state === SOUND_STATES.ENDED) return;

		// Foundry has already logged why a sound failed to load
		if (!this.shouldPlaySound || !this.sound || this.sound.failed) {
			return this.tearDown();
		}

		if (this.totalLoops && this.currentLoop > this.totalLoops) {
			return this.stop({ finished: true });
		}

		if(this.currentLoop === this.totalLoops){
			this.state = SOUND_STATES.ENDING;
		}

		if (game.audio.locked) {
			this._setTimeout(() => this.play(), 100);
			return;
		}

		await this.sound.stop();
		if (this.state === SOUND_STATES.ENDED) return;
		await this.playSound();
		if (this.state === SOUND_STATES.ENDED) {
			this.sound.stop();
			return;
		}

		if (!this.sound.gain) {
			this._setTimeout(() => this.play(), 100);
			return;
		}

		this._partStart = { time: performance.now(), offset: this.playbackOptions.offset * 1000 };

		// The last part of a sound that was told to end, `stop` takes care of the rest
		if (this._stopping && this.loopTimes) return;

		if(this.isLoopingSound) {
			const isLastLoop = this.totalLoops && this.currentLoop === this.totalLoops;
			if(this.totalLoops) {
				this.currentLoop += 1;
			}
			this._setTimeout(() => this.play(), this.loopDuration + (isLastLoop ? 0 : this.delayBetweenLoops));
		}else{
			this._setTimeout(() => this.stop({ finished: true }), this.duration);
		}

		if (!this._started) {
			this._started = true;
			this.animate();
		}

		if(this.state === SOUND_STATES.STARTING){
			this.state = SOUND_STATES.PLAYING;
		}
	}

	get loopDuration() {
		let duration = this.duration;
		if (this.loopTimes){
			if(this.state === SOUND_STATES.STARTING){
				duration = this.loopTimes.loopEnd;
			} else if (this.state === SOUND_STATES.PLAYING) {
				duration = this.loopTimes.loopEnd - this.loopTimes.loopStart;
			} else if(this.state === SOUND_STATES.ENDING && this._started){
				duration = this.soundDuration - (this.loopTimes.forcedEnd || this.loopTimes.loopEnd);
			}
		}
		return duration;
	}

	animate() {
		if (this._fadesIn) {
			this.fadeIn();
		}

		if (this._fadesOutAtEnd) {
			this.fadeOut();
		}
	}

	get _fadesIn() {
		return !!this.data.fadeIn;
	}

	get _fadesOutAtEnd() {
		return !!this.data.fadeOut;
	}

	/**
	 * Ends the sound: it fades out or plays its last part first, if it has one.
	 *
	 * @param {object} [options]
	 * @param {boolean} [options.finished]    Whether it played to its end, so there is nothing left to play
	 */
	stop({ finished = false } = {}) {
		if (this.state === SOUND_STATES.ENDED || this._stopping) return;
		if (finished || !this._started) return this.tearDown();
		this._stopping = true;
		const duration = Math.max(this._getEndDuration(), this.loopTimes ? this._playLastPart() : 0);
		if (duration <= 0) return this.tearDown();
		this._setTimeout(() => this.tearDown(), duration);
	}

	/**
	 * How long the sound keeps playing after it was told to end.
	 */
	_getEndDuration() {
		return 0;
	}

	/**
	 * Plays the part after the loop of a sound with loop markers.
	 *
	 * @returns {number} How long it takes until that has finished
	 */
	_playLastPart() {
		for (const id of this._timeouts) clearTimeout(id);
		this._timeouts.clear();

		const { loopStart, loopEnd, forcedEnd } = this.loopTimes;
		const lastPart = this.soundDuration - (forcedEnd || loopEnd);
		let wait = 0;
		if (!forcedEnd) {
			let position = this._partStart.offset + performance.now() - this._partStart.time;
			if (position >= loopEnd) position = loopStart + ((position - loopStart) % (loopEnd - loopStart));
			// The start and the end of a loop sound the same, so the last part can follow either
			wait = (position <= loopStart ? loopStart : loopEnd) - position;
		}
		const play = () => {
			this.state = SOUND_STATES.ENDING;
			this.play();
		};
		if (wait > 0) this._setTimeout(play, wait);
		else play();
		return wait + lastPart;
	}

	/**
	 * Ends the sound on this client right away.
	 */
	tearDown() {
		if (this.state === SOUND_STATES.ENDED) return;
		this.state = SOUND_STATES.ENDED;
		this._cleanUp();
		this.#resolve?.();
	}

	_cleanUp() {
		for (const id of this._timeouts) clearTimeout(id);
		this._timeouts.clear();
		SequencerAnimationEngine.endAnimations(this.id);
		this.#removeTiedDocumentHooks();
		this.sound?.stop();
	}

	fadeIn() {
		SequencerAnimationEngine.addAnimation(this.id, {
			target: this,
			propertyName: "fadeLevel",
			from: 0.0,
			to: 1.0,
			duration: Math.min(this.data.fadeIn.duration, this.totalDuration),
			ease: this.data.fadeIn.ease,
			delay: Math.min(this.data.fadeIn.delay, this.totalDuration),
			absolute: true
		});
	}

	/**
	 * Fades the sound out from its current volume, so the fade is over when the sound ends.
	 *
	 * @param {number} [remaining]    How long the sound still plays, defaults to its whole duration
	 * @returns {number} How long it takes until the sound has faded out
	 */
	fadeOut(remaining = this.totalDuration) {
		if (!this.data.fadeOut) return 0;

		const duration = this._stopping
			? this.data.fadeOut.duration
			: Math.min(this.data.fadeOut.duration, this.totalDuration);
		const delay = Math.max(remaining - this.data.fadeOut.duration + this.data.fadeOut.delay, 0);

		SequencerAnimationEngine.addAnimation(this.id, {
			target: this,
			propertyName: "fadeLevel",
			to: 0.0,
			duration,
			ease: this.data.fadeOut.ease,
			delay,
			absolute: true
		});

		return duration + delay;
	}

	addFlags() {
		let uuid = this.context?.uuid;
		if (uuid) {
			flagManager.addFlags(uuid, { sounds: this.data });
		}
	}
}

class SequencerGlobalSound extends global_sound_mixin(SequencerSound) {}
class SequencerPersistentGlobalSound extends global_sound_mixin(persistent_sound_mixin(SequencerSound)) {}
class SequencerPlacedSound extends placed_sound_mixin(SequencerSound) {}
class SequencerPersistentPlacedSound extends placed_sound_mixin(persistent_sound_mixin(SequencerSound)) {}
