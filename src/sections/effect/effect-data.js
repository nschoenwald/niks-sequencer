import * as lib from "../../lib/lib.js";
import * as canvaslib from "../../lib/canvas-lib.js";
import flagManager from "../../utils/flag-manager.js";
import CrosshairsPlaceable from "../../modules/sequencer-crosshair/CrosshairsPlaceable.js";
import CrosshairsDocument from "../../modules/sequencer-crosshair/CrosshairsDocument.js";

/**
 * Turns the options of an effect section into the data that is sent to every client.
 */
export const EffectData = (Base) => class extends Base {
	/**
	 * @private
	 */
	_getSourceObject() {
		if (!this._source || typeof this._source !== "object"){
			return this._source;
		}
		if(this._source instanceof CrosshairsPlaceable || this._source instanceof CrosshairsDocument){
			const doc = this._source?.document ?? this._source;
			if(this._attachTo) {
				return lib.get_object_identifier(doc.object);
			}
			return doc.getOrientation().source;
		}
		if (this._source?.cachedLocation || !this._attachTo) {
			return canvaslib.get_object_canvas_data(this._source, { uuid: true, ignoreMotion: this._ignoreSourceMotion });
		}
		return (
			lib.get_object_identifier(this._source) ??
			canvaslib.get_object_canvas_data(this._source, { uuid: true, ignoreMotion: this._ignoreSourceMotion })
		);
	}

	/**
	 * @private
	 */
	_getTargetObject() {
		if (!this._target) return this._target;
		if (typeof this._target.target !== "object"){
			return this._target.target;
		}
		if(this._target?.target instanceof CrosshairsPlaceable || this._target?.target instanceof CrosshairsDocument){
			const doc = this._target?.target?.document ?? this._target?.target;
			if(this._stretchTo?.attachTo || this._rotateTowards?.attachTo){
				return lib.get_object_identifier(doc.object);
			}
			const orientation = doc.getOrientation();
			return orientation.target ?? orientation.source;
		}
		if (
			this._target?.target?.cachedLocation ||
			!(this._stretchTo?.attachTo || this._rotateTowards?.attachTo)
		) {
			return canvaslib.get_object_canvas_data(this._target.target, { measure: true, uuid: true, ignoreMotion: this._ignoreTargetMotion });
		}
		return (
			lib.get_object_identifier(this._target.target) ??
			canvaslib.get_object_canvas_data(this._target.target, { measure: true, uuid: true, ignoreMotion: this._ignoreTargetMotion })
		);
	}

	/**
	 * @private
	 */
	async _sanitizeEffectData() {
		if (this._deserializedData) {
			return {
				...this._getDeserializedData(),
				creationTimestamp: +new Date(),
				remote: true,
			};
		}

	let file = "";
	let forcedIndex = null;
	let customRange = null;

	if (!this._copySprite || this._file) {
		const fileData =
			this._file && this._playEffect
				? await this._determineFile(this._file)
				: {
					file: this._file,
					forcedIndex: false,
					customRange: false,
				};
		file = fileData.file;
		forcedIndex = fileData.forcedIndex;
		customRange = fileData.customRange;
	}

		let source = this._getSourceObject();
		let target = this._getTargetObject();

		this._temporaryEffect =
			this._temporaryEffect ||
			(source instanceof foundry.abstract.Document ||
			source instanceof foundry.canvas.placeables.MeasuredTemplate
				? !lib.is_UUID(source?.uuid)
				: this._temporaryEffect || false);

		if (this._offsetLegacy) {
			this._offset = {
				source:
					!target && this._offset?.source
						? this._offsetLegacy
						: this._offset?.source,
				target:
					!!target && this._offset?.target
						? this._offsetLegacy
						: this._offset?.target,
			};
		}

		if (this._randomOffsetLegacy) {
			this._randomOffset = {
				source:
					!target && this._randomOffset?.source
						? this._randomOffsetLegacy
						: this._randomOffset?.source,
				target:
					!!target && this._randomOffset?.target
						? this._randomOffsetLegacy
						: this._randomOffset?.target,
			};
		}

		if (this._selfMask) {
			this._masks.push(
				lib.get_object_identifier(this._source) ??
				canvaslib.get_object_canvas_data(this._source, { uuid: false })
			);
		}

		let sceneId = game.user.viewedScene;
		if (lib.is_UUID(source)) {
			const potentialSceneId = source.split(".")[1];
			if (game.scenes.get(potentialSceneId)) {
				sceneId = potentialSceneId;
			}
		} else if (lib.is_UUID(target)) {
			const potentialSceneId = target.split(".")[1];
			if (game.scenes.get(potentialSceneId)) {
				sceneId = potentialSceneId;
			}
		}

		let data = foundry.utils.duplicate({
			/**
			 * Core properties
			 */
			_id: foundry.utils.randomID(),
			flagVersion: flagManager.latestEffectFlagVersion,
			sequenceId: this.sequence.id,
			creationTimestamp: Date.now(),
			sceneId,
			creatorUserId: game.userId,
			moduleName: this.sequence.moduleName,
			users: this._users ? Array.from(this._users) : false,
			name: this._name,
			origin: this._origin,
			index: this.sequence.effectIndex,
			repetition: this._currentRepetition,
			private: this._private,
			temporary: this._temporaryEffect,
			tiedDocuments: Array.from(new Set(this._tiedDocuments)),
			local: this.sequence.local,
			remote: this.sequence.remote,

			/**
			 * Source/target properties
			 */
			source: source,
			target: target,
			ignoreSourceMotion: this._ignoreSourceMotion,
			ignoreTargetMotion: this._ignoreTargetMotion,
			rotateTowards: this._rotateTowards,
			stretchTo: this._stretchTo
				? {
					attachTo: this._stretchTo.attachTo,
					onlyX: this._stretchTo.onlyX,
					requiresLineOfSight: this._stretchTo.requiresLineOfSight,
					hideLineOfSight: this._stretchTo.hideLineOfSight,
				}
				: false,
			moveTowards: this._moveTowards
				? {
					ease: this._moveTowards.ease,
					rotate: this._moveTowards.rotate,
				}
				: false,

		attachTo: this._attachTo,
		missed: this._missed,
		copySprite: this._copySprite ? {
			uuid: this._copySprite.object?.uuid,
			...this._copySprite.options
		} : false,

		/**
		 * Sprite properties
			 */
			file: file?.dbPath ?? file,
			customRange,
			forcedIndex,
			fileOptions: this._fileOptions,
			text: this._text,
			tilingTexture: this._tilingTexture,
			masks: Array.from(new Set(this._masks)),
			shapes: this._shapes,
			volume: this._volume,
			isometric: this._isometric,
			syncGroup: this._syncGroup,

			// Transforms
			scale: this._getCalculatedScale("scale"),
			spriteScale: this._getCalculatedScale("spriteScale"),
			angle: this._angle,
			size: this._size,
			offset: this._offset,
			anchor: this._anchor,
			spriteOffset: this._spriteOffset,
			spriteAnchor: this._spriteAnchor,
			template: this._template,
			zeroSpriteRotation: this._zeroSpriteRotation,
			randomOffset: this._randomOffset,
			randomRotation: this._randomRotation,
			scaleToObject: this._scaleToObject,
			elevation: this._elevation,
			sortLayer: this._sortLayer,
			levels: this._levels,
			aboveLighting: this._aboveLighting,
			aboveInterface: this._aboveInterface,
			xray: this._xray,
			constrainedByWalls: this._constrainedByWalls,

			// Appearance
			zIndex: this._zIndex,
			opacity: lib.is_real_number(this._opacity) ? this._opacity : 1.0,
			filters: this._filters,
			loopOptions: this._loopOptions,
			spriteRotation: this._spriteRotation,
			randomSpriteRotation: this._randomSpriteRotation,
			tint: this._tint?.decimal,
			blendMode: this._blendMode,
			flipX: this._flipX,
			flipY: this._flipY,

			/**
			 * Time properties
			 */
			duration: this._duration,
			persist: this._persist,
			persistOptions: this._persistOptions,
			playbackRate: this._playbackRate,
			extraEndDuration: this._extraEndDuration,
			time:
				this._startTime || this._endTime
					? {
						start: lib.is_real_number(this._startTime)
							? {
								value: this._startTime,
								isPerc: this._startPerc,
							}
							: false,
						end: lib.is_real_number(this._endTime)
							? {
								value: this._endTime,
								isPerc: this._endPerc,
							}
							: false,
						isRange: this._isRange,
					}
					: false,

			/**
			 * Animation properties
			 */
			moves: this._moveTowards,
			moveSpeed: this._moveSpeed,
			fadeIn: this._fadeIn,
			fadeOut: this._fadeOut,
			scaleIn: this._scaleIn,
			scaleOut: this._scaleOut,
			rotateIn: this._rotateIn,
			rotateOut: this._rotateOut,
			fadeInAudio: this._fadeInAudio,
			fadeOutAudio: this._fadeOutAudio,
			animations: this._animations,

			/**
			 * Screenspace properties
			 */
			screenSpace: this._screenSpace,
			screenSpaceAboveUI: this._screenSpaceAboveUI,
			screenSpaceAnchor: this._screenSpaceAnchor,
			screenSpacePosition: this._screenSpacePosition,
			screenSpaceScale: this._screenSpaceScale,

			nameOffsetMap: this.sequence.nameOffsetMap,
		});

		for (let override of this._overrides) {
			data = await override(this, data);
		}

		if (
			(typeof data.file !== "string" || data.file === "") &&
			!data.text &&
			!data.shapes?.length &&
			!data.copySprite &&
			!data.customRange
		) {
			throw this.sequence._customError(
				this,
				"file",
				"an effect must have a file, text, or have a shape!"
			);
		}

		// TODO: Revisit this at some point?
		// data = Object.fromEntries(Object.entries(data).filter(entry => entry[1] !== null && entry[1] !== false));

		return data;
	}

	/**
	 * @private
	 */
	_getCalculatedScale(type) {
		const min = this["_" + type + "Min"];
		const max = this["_" + type + "Max"];

		let scale = min;
		if (lib.is_real_number(min)) {
			if (max && lib.is_real_number(max)) {
				scale = lib.random_float_between(min, max);
			}
			scale = {
				x: scale,
				y: scale,
			};
		}
		return {
			x: scale?.x ?? 1.0,
			y: scale?.y ?? 1.0,
		};
	}
};
