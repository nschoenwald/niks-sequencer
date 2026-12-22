import Section from "./section.js";
import { MotionRuntime } from "./motion/runtime.js";
import { MotionTracks } from "./motion/tracks.js";
import traits from "./traits/_traits.js";
import * as lib from "../lib/lib.js";
import * as canvaslib from "../lib/canvas-lib.js";
import SequencerMotionManager from "../modules/sequencer-motion-manager.js";
import CrosshairsPlaceable from "../modules/sequencer-crosshair/CrosshairsPlaceable.js";
import CrosshairsDocument from "../modules/sequencer-crosshair/CrosshairsDocument.js";
import flagManager from "../utils/flag-manager.js";


export default class MotionSection extends MotionRuntime(MotionTracks(Section)) {
	static niceName = "Motion";

	constructor(inSequence, inTarget) {
		super(inSequence);
		this._originObject = null;
		this._persist = false;
		this._persistUntilUpdate = false;
		this._tiedDocuments = [];
		this._zIndex = null;
		this._tracks = {
			x: [],
			y: [],
			scale: [],
			rotation: [],
			alpha: [],
			tint: [],
		};
		this._noise = [];
		this._oscillate = [];
		this._resolvedTracks = null;
		this._deserializedData = null;
		if (inTarget) this.on(inTarget);
	}

	_applyTraits() {
		Object.assign(this.constructor.prototype, traits.users);
		Object.assign(this.constructor.prototype, traits.name);
	}

	/**
	 * Sets the Token, Tile, or Drawing this motion will animate. Accepts
	 * the placeable itself or its document.
	 *
	 * @param {object|string} inTarget
	 * @returns {MotionSection}
	 */
	on(inTarget) {
		inTarget = this._validateLocation(inTarget);
		if (!inTarget)
			throw this.sequence._customError(
				this,
				"on",
				"could not find position of given object"
			);
		this._originObject = inTarget;
		return this;
	}

	/**
	 * Plays the motion forward, then holds the displaced position
	 * indefinitely. Call `Sequencer.MotionManager.endMotions(target, options)`
	 * to play the return animation and end the motion.
	 *
	 * Mutually exclusive with `.persistUntilUpdate()`.
	 *
	 * @returns {MotionSection}
	 */
	persist() {
		if (this._persistUntilUpdate)
			throw this.sequence._customError(
				this,
				"persist",
				"`.persistUntilUpdate()` and `.persist()` are mutually exclusive; pick one persistence mode."
			);
		this._persist = true;
		return this;
	}

	/**
	 * Plays the motion forward, then holds the displaced position until the
	 * placeable's document is updated (position, rotation, size, scale,
	 * opacity, or tint; drawings only position, rotation, or size). The
	 * document update ends the motion without playing a return animation.
	 * Useful when the document will be moved to the displaced position, or
	 * given the tinted color, so the sprite stays put with no visible snap.
	 *
	 * Mutually exclusive with `.persist()`.
	 *
	 * @returns {MotionSection}
	 */
	persistUntilUpdate() {
		if (this._persist)
			throw this.sequence._customError(
				this,
				"persistUntilUpdate",
				"`.persistUntilUpdate()` and `.persist()` are mutually exclusive; pick one persistence mode."
			);
		this._persistUntilUpdate = true;
		return this;
	}

	/**
	 * Ties the motion to any number of documents in Foundry. When any of them is deleted, the motion ends.
	 *
	 * @param {String|PlaceableObject|foundry.abstract.Document|Array<String|PlaceableObject|foundry.abstract.Document>} inDocuments
	 *   - a document UUID string, a placeable (such as a Token), a document (such as an ActiveEffect or Item), or an array of these
	 * @returns {MotionSection}
	 */
	tieToDocuments(inDocuments) {
		if (!Array.isArray(inDocuments)) {
			inDocuments = [inDocuments];
		}
		for (let doc of inDocuments) {
			if (
				typeof doc !== "string" &&
				!(doc instanceof foundry.canvas.placeables.PlaceableObject) &&
				!(doc instanceof foundry.abstract.Document)
			) {
				throw this.sequence._customError(
					this,
					"tieToDocuments",
					"inDocuments must be of type string, PlaceableObject, or Document, or an array thereof"
				);
			}
			if (typeof doc === "string") {
				if (!fromUuidSync(doc))
					throw this.sequence._customError(
						this,
						"tieToDocuments",
						`could not find document with UUID "${doc}"`
					);
			} else {
				doc = lib.validate_document(doc)?.uuid;
				if (!doc)
					throw this.sequence._customError(
						this,
						"tieToDocuments",
						"could not find the UUID for the given object"
					);
			}
			this._tiedDocuments.push(doc);
		}
		return this;
	}

	/**
	 * Draws the sprite at the given ordering value while the motion runs,
	 * then restores its normal order when the motion ends. Use this to keep
	 * a token that a motion lifts "up" drawn in front of its neighbors at
	 * the same elevation, since the sprite's visual height alone does not
	 * change which token draws on top.
	 *
	 * A higher value draws in front. The value controls ordering only
	 * against other objects at the same elevation; it does not lift the
	 * sprite above things on a higher elevation.
	 *
	 * @param {number} inZIndex
	 * @returns {MotionSection}
	 */
	zIndex(inZIndex) {
		if (!lib.is_real_number(inZIndex))
			throw this.sequence._customError(
				this,
				"zIndex",
				"inZIndex must be a real number"
			);
		this._zIndex = inZIndex;
		return this;
	}

	/**
	 * Layers random shake / jitter onto the motion. Position samples are
	 * pulled from a random direction inside the cone `[directionMin,
	 * directionMax]` (degrees, full circle by default). Rotation jitter
	 * runs on an independent random stream.
	 *
	 * Required: `frequency` (ms between samples) and one of `strength`
	 * (pixels; number, or `{x, y}` where either axis may be omitted and
	 * defaults to `0`) / `strengthScaledToObject` (multiplier of the
	 * placeable's dimensions; same shape).
	 *
	 * Optional: `duration` (ms, default `1000`), `rotationStrength`
	 * (degrees, default 0), `directionMin` and `directionMax` (degrees
	 * in `[0, 720]`, default `0` and `360`), `delay`, `fadeInDuration`,
	 * `fadeOutDuration`.
	 *
	 * Under `.persist()` the shake loops until the motion ends, then fades
	 * over `fadeOutDuration`; `duration` is the length of one loop cycle.
	 *
	 * Multiple `.noise()` calls on the same motion compose additively,
	 * useful for stacking layers like a fast jitter on top of a slow
	 * tremor, each with its own timing and strength.
	 *
	 * @param {object} inOptions
	 * @returns {MotionSection}
	 */
	noise(inOptions = {}) {
		if (typeof inOptions !== "object" || inOptions === null) {
			throw this.sequence._customError(
				this,
				"noise",
				"inOptions must be of type object"
			);
		}

		const options = foundry.utils.mergeObject(
			{
				strength: undefined,
				strengthScaledToObject: undefined,
				rotationStrength: 0,
				frequency: undefined,
				duration: undefined,
				delay: 0,
				fadeInDuration: 0,
				fadeOutDuration: 0,
				directionMin: 0,
				directionMax: 360,
			},
			inOptions
		);

		if (
			options.duration !== undefined &&
			(!lib.is_real_number(options.duration) || options.duration <= 0)
		) {
			throw this.sequence._customError(
				this,
				"noise",
				"options.duration must be a positive real number when specified"
			);
		}
		if (!lib.is_real_number(options.frequency) || options.frequency <= 0) {
			throw this.sequence._customError(
				this,
				"noise",
				"options.frequency must be a positive real number"
			);
		}
		if (!lib.is_real_number(options.delay) || options.delay < 0) {
			throw this.sequence._customError(
				this,
				"noise",
				"options.delay must be a non-negative real number"
			);
		}
		if (!lib.is_real_number(options.fadeInDuration) || options.fadeInDuration < 0) {
			throw this.sequence._customError(
				this,
				"noise",
				"options.fadeInDuration must be a non-negative real number"
			);
		}
		if (!lib.is_real_number(options.fadeOutDuration) || options.fadeOutDuration < 0) {
			throw this.sequence._customError(
				this,
				"noise",
				"options.fadeOutDuration must be a non-negative real number"
			);
		}
		if (!lib.is_real_number(options.rotationStrength) || options.rotationStrength < 0) {
			throw this.sequence._customError(
				this,
				"noise",
				"options.rotationStrength must be a non-negative real number"
			);
		}

		const hasStrength = options.strength !== undefined;
		const hasScaledStrength = options.strengthScaledToObject !== undefined;
		if (hasStrength === hasScaledStrength) {
			throw this.sequence._customError(
				this,
				"noise",
				"exactly one of `strength` or `strengthScaledToObject` is required"
			);
		}
		this._validateNoiseStrength(
			hasStrength ? "strength" : "strengthScaledToObject",
			hasStrength ? options.strength : options.strengthScaledToObject
		);

		for (const key of ["directionMin", "directionMax"]) {
			if (!lib.is_real_number(options[key]) || options[key] < 0 || options[key] > 720) {
				throw this.sequence._customError(
					this,
					"noise",
					`options.${key} must be a real number in [0, 720]`
				);
			}
		}
		if (options.directionMin > options.directionMax) {
			throw this.sequence._customError(
				this,
				"noise",
				"options.directionMin must be <= options.directionMax"
			);
		}

		this._noise.push(options);
		return this;
	}

	/**
	 * @private
	 */
	_validateNoiseStrength(fieldName, value) {
		if (lib.is_real_number(value)) return;
		if (typeof value === "object" && value !== null) {
			const hasX = value.x !== undefined;
			const hasY = value.y !== undefined;
			if (hasX && !lib.is_real_number(value.x)) {
				throw this.sequence._customError(
					this,
					"noise",
					`options.${fieldName}.x must be a real number when specified`
				);
			}
			if (hasY && !lib.is_real_number(value.y)) {
				throw this.sequence._customError(
					this,
					"noise",
					`options.${fieldName}.y must be a real number when specified`
				);
			}
			if (hasX || hasY) {
				value.x ??= 0;
				value.y ??= 0;
				return;
			}
		}
		throw this.sequence._customError(
			this,
			"noise",
			`options.${fieldName} must be a real number or a {x, y} object with at least one real-number axis`
		);
	}

	/**
	 * Layers a periodic oscillation onto the motion. Position and rotation
	 * axes oscillate by `amplitude` units around their starting value;
	 * scale and alpha oscillate around `baseline` (default 1.0).
	 *
	 * Required: `period` (ms), `waveform` ("sine" | "triangle" | "square"),
	 * and at least one of `x`, `y`, `rotation`, `scale`, `alpha`. Each axis
	 * takes `{amplitude, phase}`, plus `baseline` for scale and alpha. On
	 * the `x` and `y` axes, `strengthScaledToObject` (a number) can stand
	 * in for `amplitude` to express the swing as a multiplier of the
	 * placeable's width or height; the two are mutually exclusive on the
	 * same axis.
	 *
	 * Optional: `duration` (ms, default `1000`), `delay`, `fadeInDuration`,
	 * `fadeOutDuration`.
	 *
	 * Under `.persist()` the oscillation loops until the motion ends, then
	 * fades over `fadeOutDuration`.
	 *
	 * Multiple `.oscillate()` calls on the same motion compose additively,
	 * useful for stacking layers like a slow sway with a fast bob, each
	 * with its own period, waveform, and per-axis amplitudes.
	 *
	 * @param {object} inOptions
	 * @returns {MotionSection}
	 */
	oscillate(inOptions = {}) {
		if (typeof inOptions !== "object" || inOptions === null) {
			throw this.sequence._customError(
				this,
				"oscillate",
				"inOptions must be of type object"
			);
		}

		const options = foundry.utils.mergeObject(
			{
				period: undefined,
				waveform: undefined,
				duration: undefined,
				delay: 0,
				fadeInDuration: 0,
				fadeOutDuration: 0,
				x: undefined,
				y: undefined,
				rotation: undefined,
				scale: undefined,
				alpha: undefined,
			},
			inOptions
		);

		if (!lib.is_real_number(options.period) || options.period <= 0) {
			throw this.sequence._customError(
				this,
				"oscillate",
				"options.period must be a positive real number"
			);
		}
		if (
			typeof options.waveform !== "string" ||
			!canvaslib.OSCILLATE_WAVEFORM_NAMES.includes(options.waveform)
		) {
			throw this.sequence._customError(
				this,
				"oscillate",
				`options.waveform must be one of: ${canvaslib.OSCILLATE_WAVEFORM_NAMES.join(", ")}`
			);
		}
		if (!lib.is_real_number(options.delay) || options.delay < 0) {
			throw this.sequence._customError(
				this,
				"oscillate",
				"options.delay must be a non-negative real number"
			);
		}
		if (!lib.is_real_number(options.fadeInDuration) || options.fadeInDuration < 0) {
			throw this.sequence._customError(
				this,
				"oscillate",
				"options.fadeInDuration must be a non-negative real number"
			);
		}
		if (!lib.is_real_number(options.fadeOutDuration) || options.fadeOutDuration < 0) {
			throw this.sequence._customError(
				this,
				"oscillate",
				"options.fadeOutDuration must be a non-negative real number"
			);
		}
		if (
			options.duration !== undefined &&
			(!lib.is_real_number(options.duration) || options.duration <= 0)
		) {
			throw this.sequence._customError(
				this,
				"oscillate",
				"options.duration must be a positive real number when specified"
			);
		}

		const axisNames = ["x", "y", "rotation", "scale", "alpha"];
		const configured = axisNames.filter((axis) => options[axis] !== undefined);
		if (configured.length === 0) {
			throw this.sequence._customError(
				this,
				"oscillate",
				`at least one axis (${axisNames.join(", ")}) must be configured`
			);
		}
		for (const axis of configured) {
			this._validateOscillateAxis(axis, options[axis]);
		}

		this._oscillate.push(options);
		return this;
	}

	/**
	 * @private
	 */
	_validateOscillateAxis(axisName, axisConfig) {
		if (typeof axisConfig !== "object" || axisConfig === null) {
			throw this.sequence._customError(
				this,
				"oscillate",
				`options.${axisName} must be of type object`
			);
		}

		const scaledAllowed = axisName === "x" || axisName === "y";
		const hasAmplitude = axisConfig.amplitude !== undefined;
		const hasScaled = axisConfig.strengthScaledToObject !== undefined;

		if (scaledAllowed) {
			if (hasAmplitude === hasScaled) {
				throw this.sequence._customError(
					this,
					"oscillate",
					`options.${axisName} requires exactly one of \`amplitude\` or \`strengthScaledToObject\``
				);
			}
			if (hasAmplitude && !lib.is_real_number(axisConfig.amplitude)) {
				throw this.sequence._customError(
					this,
					"oscillate",
					`options.${axisName}.amplitude must be a real number`
				);
			}
			if (hasScaled && !lib.is_real_number(axisConfig.strengthScaledToObject)) {
				throw this.sequence._customError(
					this,
					"oscillate",
					`options.${axisName}.strengthScaledToObject must be a real number`
				);
			}
		} else {
			if (hasScaled) {
				throw this.sequence._customError(
					this,
					"oscillate",
					`options.${axisName}.strengthScaledToObject is only supported on the x and y axes`
				);
			}
			if (!lib.is_real_number(axisConfig.amplitude)) {
				throw this.sequence._customError(
					this,
					"oscillate",
					`options.${axisName}.amplitude must be a real number`
				);
			}
		}

		if (axisConfig.phase !== undefined && !lib.is_real_number(axisConfig.phase)) {
			throw this.sequence._customError(
				this,
				"oscillate",
				`options.${axisName}.phase must be a real number when specified`
			);
		}
		if (axisName === "scale" || axisName === "alpha") {
			if (
				axisConfig.baseline !== undefined &&
				(!lib.is_real_number(axisConfig.baseline) || axisConfig.baseline <= 0)
			) {
				throw this.sequence._customError(
					this,
					"oscillate",
					`options.${axisName}.baseline must be a positive real number when specified`
				);
			}
		}
	}

	/**
	 * Moves the sprite toward `inTarget`. Pass a single position
	 * (`{x, y}` / placeable / document / crosshair / string) for a
	 * single-target animation, or an array of waypoints for a keyframed path.
	 *
	 * A string is the name, ID, or UUID of an object on the scene, or a name
	 * from `.name()` or `Sequence.addNamedLocation()` earlier in the
	 * sequence. A name keeps the offsets it was given (`offset`,
	 * `randomOffset`, `.missed()`), so the sprite lands where an effect
	 * played at that name would.
	 *
	 * When the target is a placeable, document, or a name for one, its
	 * position includes any motion currently displacing it: moving toward a
	 * token that is itself flying via a `.motion()` lands on where it
	 * visually appears, not on its document position. Pass
	 * `ignoreMotion: true` to target the document position instead (e.g. the
	 * ground beneath a flying token). A literal `{x, y}` is used as given.
	 *
	 * Required: `duration` (ms).
	 * Optional: `ease`, `delay`, `return` (default true), `easeOut`,
	 * `returnDuration`, `ignoreMotion` (default false), `gridUnits`
	 * (default false). The return-leg defaults to mirroring the forward
	 * leg unless overridden.
	 *
	 * With `gridUnits: true` a literal `{x, y}` target is read in grid
	 * squares instead of pixels. Only valid for a literal `{x, y}`;
	 * passing it with a placeable, document, named object, or crosshair
	 * throws.
	 *
	 * Keyframe form accepts: `duration`, `ease`, `delay`, `returnValues`,
	 * `returnDuration`, `gridUnits`. Each waypoint is `{x, y}`, or a per-key
	 * object `{v: {x, y}, duration?, hold?, inEase?, outEase?}` for
	 * fine-grained control. A per-key `hold` (ms) dwells at that waypoint
	 * before continuing.
	 *
	 * @param {object|string|array} inTarget
	 * @param {object} [inOptions={}]
	 * @returns {MotionSection}
	 */
	moveTo(inTarget, inOptions = {}) {
		if (inTarget === undefined || inTarget === null)
			throw this.sequence._customError(
				this,
				"moveTo",
				"inTarget is required"
			);
		if (typeof inOptions !== "object" || inOptions === null)
			throw this.sequence._customError(
				this,
				"moveTo",
				"inOptions must be of type object"
			);

		const isKeyframe = Array.isArray(inTarget);

		let options;
		if (isKeyframe) {
			if ("easeOut" in inOptions) {
				this.sequence._showWarning(
					this,
					"moveTo",
					"`easeOut` has no effect on keyframe tracks; use per-key `inEase` / `outEase` on the keyframes themselves."
				);
			}
			if ("ignoreMotion" in inOptions) {
				throw this.sequence._customError(
					this,
					"moveTo",
					"`ignoreMotion` is not compatible with keyframe tracks; keyframe waypoints are literal coordinates, not placeables."
				);
			}
			if (inOptions.attachTo) {
				throw this.sequence._customError(
					this,
					"moveTo",
					"`attachTo` is not compatible with keyframe tracks; it tracks a single live target, while keyframe waypoints are fixed coordinates."
				);
			}

			options = foundry.utils.mergeObject(
				{
					returnValues: undefined,
					duration: undefined,
					returnDuration: undefined,
					ease: "linear",
					delay: 0,
					return: true,
					gridUnits: false,
				},
				inOptions
			);

			if (typeof options.gridUnits !== "boolean")
				throw this.sequence._customError(
					this,
					"moveTo",
					"options.gridUnits must be of type boolean"
				);
		} else {
			options = foundry.utils.mergeObject(
				{
					duration: undefined,
					ease: "linear",
					delay: 0,
					return: true,
					easeOut: undefined,
					returnDuration: undefined,
					ignoreMotion: false,
					attachTo: false,
					gridUnits: false,
				},
				inOptions
			);

			if (typeof options.ignoreMotion !== "boolean")
				throw this.sequence._customError(
					this,
					"moveTo",
					"options.ignoreMotion must be of type boolean"
				);
			if (typeof options.attachTo !== "boolean")
				throw this.sequence._customError(
					this,
					"moveTo",
					"options.attachTo must be of type boolean"
				);
			if (typeof options.gridUnits !== "boolean")
				throw this.sequence._customError(
					this,
					"moveTo",
					"options.gridUnits must be of type boolean"
				);

			// Default the return-leg fields off the outward-leg ones.
			if (options.easeOut === undefined) options.easeOut = options.ease;
			if (options.returnDuration === undefined)
				options.returnDuration = options.duration;
		}

		let validatedTarget = null;
		let attachToUuid = null;
		let namedTarget = null;
		if (!isKeyframe) {
			validatedTarget = this._validateLocation(inTarget);
			if (!validatedTarget)
				throw this.sequence._customError(
					this,
					"moveTo",
					"could not resolve a position from inTarget"
				);

			if (typeof validatedTarget === "string") {
				if (options.gridUnits)
					throw this.sequence._customError(
						this,
						"moveTo",
						"`gridUnits` only applies to a literal {x, y} target; a named location already resolves to an absolute position."
					);
				namedTarget = validatedTarget;
				validatedTarget = {};
			} else {
				({ position: validatedTarget, attachToUuid } = this._resolveMoveToTarget(
					validatedTarget,
					options
				));
			}
		}

		const xConfig = isKeyframe
			? this._buildKeyframeTrack("moveTo", inTarget, options, "x")
			: this._buildSingleTrack("moveTo", validatedTarget, options, "x");
		const yConfig = isKeyframe
			? this._buildKeyframeTrack("moveTo", inTarget, options, "y")
			: this._buildSingleTrack("moveTo", validatedTarget, options, "y");

		if (namedTarget) {
			for (let config of [xConfig, yConfig]) {
				config.namedTarget = namedTarget;
				config.namedTargetIgnoreMotion = options.ignoreMotion;
			}
		}

		if (!isKeyframe && options.attachTo) {
			xConfig.attached = true;
			xConfig.attachToUuid = attachToUuid;
			xConfig.attachIgnoreMotion = options.ignoreMotion;
			xConfig.attachAxis = "x";
			yConfig.attached = true;
			yConfig.attachToUuid = attachToUuid;
			yConfig.attachIgnoreMotion = options.ignoreMotion;
			yConfig.attachAxis = "y";
		}

		if (options.gridUnits) {
			xConfig.gridUnits = true;
			yConfig.gridUnits = true;
		}

		this._tracks.x.push(xConfig);
		this._tracks.y.push(yConfig);
		return this;
	}

	/**
	 * @private
	 *
	 * Turns a resolved `.moveTo()` target into the document-space position the
	 * sprite moves to, plus the uuid `attachTo: true` follows. Crosshairs, and
	 * `{x, y}` targets when `pointIsCenter` is set, land the sprite centered on
	 * the point.
	 */
	_resolveMoveToTarget(target, options, { pointIsCenter = false } = {}) {
		let isCrosshair =
			target instanceof CrosshairsPlaceable
			|| target instanceof CrosshairsDocument;

		if (isCrosshair) {
			if (options.attachTo)
				throw this.sequence._customError(
					this,
					"moveTo",
					"`attachTo: true` cannot follow a crosshair; a crosshair is a one-time placement, not a placeable that keeps moving."
				);
			if (options.gridUnits)
				throw this.sequence._customError(
					this,
					"moveTo",
					"`gridUnits` only applies to a literal {x, y} target; a crosshair already resolves to an absolute position."
				);

			let crosshairDoc = target.document ?? target;
			let orientation = crosshairDoc.getOrientation().source;
			if (!lib.is_real_number(orientation?.x) || !lib.is_real_number(orientation?.y))
				throw this.sequence._customError(
					this,
					"moveTo",
					"could not resolve a position from the given crosshair"
				);
			return { position: this._centerOn(orientation), attachToUuid: null };
		}

		let isPlaceableOrDocument =
			target instanceof foundry.canvas.placeables.PlaceableObject
			|| target instanceof foundry.abstract.Document;

		if (options.attachTo && !isPlaceableOrDocument)
			throw this.sequence._customError(
				this,
				"moveTo",
				pointIsCenter
					? "`attachTo: true` cannot follow this named location; it is a fixed position, not a placeable that keeps moving."
					: "`attachTo: true` requires a placeable, document, or named-object target to follow; a literal {x, y} has nothing to attach to."
			);

		if (isPlaceableOrDocument) {
			if (options.gridUnits)
				throw this.sequence._customError(
					this,
					"moveTo",
					"`gridUnits` only applies to a literal {x, y} target; a placeable, document, or named object already resolves to an absolute position."
				);
			let attachToUuid = target.document?.uuid ?? target.uuid ?? null;
			if (options.attachTo && !attachToUuid)
				throw this.sequence._customError(
					this,
					"moveTo",
					"`attachTo: true` could not resolve a uuid from the given target"
				);

			let resolved = canvaslib.get_object_position(target, {
				exact: true,
				ignoreMotion: options.ignoreMotion,
			});
			if (!lib.is_real_number(resolved?.x) || !lib.is_real_number(resolved?.y))
				throw this.sequence._customError(
					this,
					"moveTo",
					"could not resolve a position from inTarget"
				);
			return { position: { x: resolved.x, y: resolved.y }, attachToUuid };
		}

		if (!lib.is_real_number(target?.x) || !lib.is_real_number(target?.y))
			throw this.sequence._customError(
				this,
				"moveTo",
				"inTarget must be an {x, y} coordinate, a placeable, a document, a crosshair, or a name"
			);
		let position = pointIsCenter ? this._centerOn(target) : { x: target.x, y: target.y };
		return { position, attachToUuid: null };
	}

	/**
	 * @private
	 *
	 * The document-space position that centers the moving object on `point`.
	 */
	_centerOn(point) {
		let halfSize = canvaslib.get_object_dimensions(this._originObject, true);
		return {
			x: point.x - halfSize.width,
			y: point.y - halfSize.height,
		};
	}

	/**
	 * Offsets the sprite from its resting position, then (by default) moves
	 * it back. Offsets are in pixels, document space.
	 *
	 * Accepts:
	 * - A `{x, y}` object of pixel offsets; a missing axis is left alone,
	 *   so `{x: 50}` slides only horizontally
	 * - An array of waypoint offsets for a multi-segment path, where each
	 *   waypoint is a full `{x, y}` pair or a per-key object
	 *   `{v: {x, y}, duration?, hold?, inEase?, outEase?}` matching the
	 *   `.moveTo()` keyframe form. End the array at `{x: 0, y: 0}` to land
	 *   back at rest; a non-zero final waypoint snaps home when the motion
	 *   ends
	 * - A positive number together with `towards` or `awayFrom`: a distance
	 *   in pixels toward or away from another placeable. The direction is
	 *   captured once when the motion plays (a knockback uses the
	 *   attacker's position at the moment of impact); pass `attachTo: true`
	 *   to re-resolve the direction against the target's live position
	 *   every frame instead, the same opt-in `.moveTo()` uses
	 *
	 * The live (`attachTo: true`) form holds a *fixed-length* offset that
	 * pivots around the sprite's own resting position: a grappler walking
	 * away does not drag the held token along; only the direction of its
	 * offset updates. Combine with `.persist()` to hold the grapple until
	 * `Sequencer.MotionManager.endMotions()` releases it.
	 *
	 * Options: `duration` (required, ms), `ease`, `delay`, `return`
	 * (default `true`), `easeOut`, `returnDuration`, `gridUnits`
	 * (default `false`), and for the directional form `towards` /
	 * `awayFrom` (mutually exclusive), `attachTo` (default `false`),
	 * `ignoreMotion` (default `false`, resolves the direction against the
	 * target's document position instead of its motion-displaced visible
	 * position). The keyframe form accepts `duration`, `ease`, `delay`,
	 * `return`, `returnValues`, `returnDuration`, `gridUnits`.
	 *
	 * With `gridUnits: true` every distance is read in grid squares instead
	 * of pixels, in all three forms.
	 *
	 * @param {object|number|array} inOffset
	 * @param {object} [inOptions={}]
	 * @returns {MotionSection}
	 */
	moveBy(inOffset, inOptions = {}) {
		if (inOffset === undefined || inOffset === null)
			throw this.sequence._customError(
				this,
				"moveBy",
				"inOffset is required"
			);
		if (typeof inOptions !== "object" || inOptions === null)
			throw this.sequence._customError(
				this,
				"moveBy",
				"inOptions must be of type object"
			);
		if ("towards" in inOptions && "awayFrom" in inOptions)
			throw this.sequence._customError(
				this,
				"moveBy",
				"`towards` and `awayFrom` are mutually exclusive; pick the direction you mean."
			);

		const directionTarget = inOptions.towards ?? inOptions.awayFrom;
		const directionSign = "awayFrom" in inOptions ? -1 : 1;
		const isKeyframe = Array.isArray(inOffset);

		const gridUnits = inOptions.gridUnits ?? false;
		if (typeof gridUnits !== "boolean")
			throw this.sequence._customError(
				this,
				"moveBy",
				"options.gridUnits must be of type boolean"
			);

		if (isKeyframe && directionTarget !== undefined)
			throw this.sequence._customError(
				this,
				"moveBy",
				"`towards` / `awayFrom` are not compatible with keyframe tracks; they drive a single direction."
			);
		if (!isKeyframe && inOptions.attachTo && directionTarget === undefined)
			throw this.sequence._customError(
				this,
				"moveBy",
				"`attachTo` only affects a `towards` / `awayFrom` direction; pass one of them."
			);
		if (!isKeyframe && inOptions.ignoreMotion && directionTarget === undefined)
			throw this.sequence._customError(
				this,
				"moveBy",
				"`ignoreMotion` only affects a `towards` / `awayFrom` direction; pass one of them."
			);

		let options;
		if (isKeyframe) {
			if ("easeOut" in inOptions)
				this.sequence._showWarning(
					this,
					"moveBy",
					"`easeOut` has no effect on keyframe tracks; use per-key `inEase` / `outEase` on the keyframes themselves."
				);
			options = foundry.utils.mergeObject(
				{
					returnValues: undefined,
					duration: undefined,
					returnDuration: undefined,
					ease: "linear",
					delay: 0,
					return: true,
				},
				inOptions
			);
		} else {
			options = foundry.utils.mergeObject(
				{
					duration: undefined,
					ease: "linear",
					delay: 0,
					return: true,
					easeOut: undefined,
					returnDuration: undefined,
				},
				inOptions
			);
			if (options.easeOut === undefined) options.easeOut = options.ease;
			if (options.returnDuration === undefined) options.returnDuration = options.duration;
		}

		if (isKeyframe) {
			const xConfig = this._buildKeyframeTrack(
				"moveBy",
				inOffset,
				options,
				"x",
				"inOffset"
			);
			const yConfig = this._buildKeyframeTrack(
				"moveBy",
				inOffset,
				options,
				"y",
				"inOffset"
			);
			xConfig.absolute = false;
			yConfig.absolute = false;
			if (gridUnits) {
				xConfig.gridUnits = true;
				yConfig.gridUnits = true;
			}
			this._tracks.x.push(xConfig);
			this._tracks.y.push(yConfig);
			return this;
		}

		if (lib.is_real_number(inOffset)) {
			if (directionTarget === undefined)
				throw this.sequence._customError(
					this,
					"moveBy",
					"a bare number is a distance and needs a `towards` or `awayFrom` target; pass `{x, y}` for a fixed offset."
				);
			if (inOffset <= 0)
				throw this.sequence._customError(
					this,
					"moveBy",
					"distance must be a positive number; use `awayFrom` to push away."
				);
			options.attachTo = inOptions.attachTo ?? false;
			options.ignoreMotion = inOptions.ignoreMotion ?? false;
			if (typeof options.attachTo !== "boolean")
				throw this.sequence._customError(
					this,
					"moveBy",
					"options.attachTo must be of type boolean"
				);
			if (typeof options.ignoreMotion !== "boolean")
				throw this.sequence._customError(
					this,
					"moveBy",
					"options.ignoreMotion must be of type boolean"
				);

			const validatedTarget = this._validateLocation(directionTarget);
			if (
				validatedTarget instanceof CrosshairsPlaceable ||
				validatedTarget instanceof CrosshairsDocument
			)
				throw this.sequence._customError(
					this,
					"moveBy",
					"`towards` / `awayFrom` cannot use a crosshair; a crosshair is a point, so pass the `{x, y}` vector yourself."
				);
			const isPlaceableOrDocument =
				validatedTarget instanceof foundry.canvas.placeables.PlaceableObject ||
				validatedTarget instanceof foundry.abstract.Document;
			if (!isPlaceableOrDocument)
				throw this.sequence._customError(
					this,
					"moveBy",
					"`towards` / `awayFrom` must be a placeable, document, or the name of a placed object"
				);
			const towardsUuid =
				validatedTarget.document?.uuid ?? validatedTarget.uuid ?? null;
			if (!towardsUuid)
				throw this.sequence._customError(
					this,
					"moveBy",
					"`towards` / `awayFrom` could not resolve a uuid from the given target"
				);

			const signedMagnitude = directionSign * inOffset;
			for (const axis of ["x", "y"]) {
				const config = this._buildSingleTrack(
					"moveBy",
					{ offset: signedMagnitude },
					options,
					"offset"
				);
				config.absolute = false;
				config.from = 0;
				config.towardsUuid = towardsUuid;
				config.towardsAxis = axis;
				config.towardsIgnoreMotion = options.ignoreMotion;
				if (!options.attachTo) config.towardsSnapshot = true;
				if (gridUnits) config.gridUnits = true;
				this._tracks[axis].push(config);
			}
			return this;
		}

		if (inOffset && typeof inOffset === "object") {
			const hasX = inOffset.x !== undefined;
			const hasY = inOffset.y !== undefined;
			if (!hasX && !hasY)
				throw this.sequence._customError(
					this,
					"moveBy",
					"a {x, y} offset must provide at least one axis"
				);
			for (const axis of ["x", "y"]) {
				if (inOffset[axis] === undefined) continue;
				if (!lib.is_real_number(inOffset[axis]))
					throw this.sequence._customError(
						this,
						"moveBy",
						`offset ${axis} must be a real number`
					);
			}
			for (const axis of ["x", "y"]) {
				if (inOffset[axis] === undefined) continue;
				const config = this._buildSingleTrack(
					"moveBy",
					{ offset: inOffset[axis] },
					options,
					"offset"
				);
				config.absolute = false;
				config.from = 0;
				if (gridUnits) config.gridUnits = true;
				this._tracks[axis].push(config);
			}
			return this;
		}

		throw this.sequence._customError(
			this,
			"moveBy",
			"inOffset must be a {x, y} offset, a distance with `towards` / `awayFrom`, or an array of waypoint offsets"
		);
	}

	/**
	 * Tints the sprite toward a target color, then (by default) tints back
	 * to the sprite's original color. Pass a single color for a single-tween
	 * animation, or an array of colors for a keyframed color path.
	 *
	 * Colors accept a hex string (`"#ff0000"`) or a 24-bit integer
	 * (`0xff0000`).
	 *
	 * Required: `duration` (ms).
	 * Optional: `ease`, `delay`, `return` (default `true`), `easeOut`,
	 * `returnDuration`. The return-leg defaults to mirroring the forward
	 * leg unless overridden.
	 *
	 * Keyframe form accepts: `duration`, `ease`, `delay`, `returnValues`,
	 * `returnDuration`. Each waypoint is a color value, or a per-key object
	 * `{v: color, duration?, hold?, inEase?, outEase?}` for fine-grained
	 * control. A per-key `hold` (ms) dwells at that waypoint before
	 * continuing. The return leg sweeps back through the keyframes in reverse
	 * over `returnDuration`.
	 *
	 * Multiple `.tintTo()` calls on the same motion compose by RGB
	 * component-wise multiplication, the same rule PIXI itself uses when
	 * combining tints. A red tint at half strength layered under a green
	 * tint at half strength produces a darker yellow, not pure red or pure
	 * green.
	 *
	 * @param {number|string|array} inColor
	 * @param {object} [inOptions={}]
	 * @returns {MotionSection}
	 */
	tintTo(inColor, inOptions = {}) {
		if (inColor === undefined || inColor === null)
			throw this.sequence._customError(
				this,
				"tintTo",
				"inColor is required"
			);
		if (typeof inOptions !== "object" || inOptions === null)
			throw this.sequence._customError(
				this,
				"tintTo",
				"inOptions must be of type object"
			);

		const isKeyframe = Array.isArray(inColor);

		let options;
		if (isKeyframe) {
			if ("easeOut" in inOptions) {
				this.sequence._showWarning(
					this,
					"tintTo",
					"`easeOut` has no effect on keyframe tracks; use per-key `inEase` / `outEase` on the keyframes themselves."
				);
			}

			options = foundry.utils.mergeObject(
				{
					returnValues: undefined,
					duration: undefined,
					returnDuration: undefined,
					ease: "linear",
					delay: 0,
					return: true,
					colorSpace: "rgb",
				},
				inOptions
			);
		} else {
			options = foundry.utils.mergeObject(
				{
					duration: undefined,
					ease: "linear",
					delay: 0,
					return: true,
					easeOut: undefined,
					returnDuration: undefined,
					colorSpace: "rgb",
				},
				inOptions
			);

			if (options.easeOut === undefined) options.easeOut = options.ease;
			if (options.returnDuration === undefined)
				options.returnDuration = options.duration;
		}

		if (options.colorSpace !== "rgb" && options.colorSpace !== "hsv") {
			throw this.sequence._customError(
				this,
				"tintTo",
				`options.colorSpace must be "rgb" or "hsv"; got ${JSON.stringify(options.colorSpace)}`
			);
		}

		let trackConfig;
		if (isKeyframe) {
			const normalizeColorEntry = (entry) => {
				if (typeof entry === "object" && entry !== null && !Array.isArray(entry)) {
					return { ...entry, v: this._normalizeColor("tintTo", entry.v) };
				}
				return this._normalizeColor("tintTo", entry);
			};
			const normalizedReturnValues = options.returnValues?.map(normalizeColorEntry);
			const keyframeOptions = normalizedReturnValues
				? { ...options, returnValues: normalizedReturnValues }
				: options;
			trackConfig = this._buildKeyframeTrack(
				"tintTo",
				inColor.map(normalizeColorEntry),
				keyframeOptions,
				"tint",
				"inColor"
			);
		} else {
			const decimal = this._normalizeColor("tintTo", inColor);
			trackConfig = this._buildSingleTrack(
				"tintTo",
				{ tint: decimal },
				options,
				"tint"
			);
		}

		trackConfig.colorSpace = options.colorSpace;
		this._tracks.tint.push(trackConfig);
		return this;
	}

	/**
	 * @private
	 *
	 * Accepts a hex string (`"#ff0000"`) or a 24-bit integer (`0xff0000`)
	 * and returns the integer. Throws if neither form is valid.
	 */
	_normalizeColor(methodName, inColor) {
		if (lib.is_real_number(inColor)) {
			if (inColor < 0 || inColor > 0xffffff) {
				throw this.sequence._customError(
					this,
					methodName,
					`color must be a 24-bit integer in [0, 0xffffff]; got ${inColor}`
				);
			}
			return Math.round(inColor);
		}
		if (typeof inColor === "string") {
			const trimmed = inColor.startsWith("#") ? inColor.slice(1) : inColor;
			if (!/^[0-9a-fA-F]{6}$/.test(trimmed)) {
				throw this.sequence._customError(
					this,
					methodName,
					`color must be a 6-digit hex string like "#ff0000" or "ff0000"; got "${inColor}"`
				);
			}
			return parseInt(trimmed, 16);
		}
		throw this.sequence._customError(
			this,
			methodName,
			"color must be a hex string or a 24-bit integer"
		);
	}

	/**
	 * Rotates the sprite to the given angle in degrees, then (by default)
	 * rotates back to its resting angle.
	 *
	 * The angle is a document-space rotation, the same value you'd pass to
	 * `token.document.update({ rotation })`. The path is literal: rotating
	 * to 350 from a resting angle of 10 sweeps +340 degrees.
	 *
	 * Accepts a single angle, or an array of waypoint angles for a
	 * multi-segment path. Waypoints are numbers, or per-key objects
	 * `{v: number, duration?, hold?, inEase?, outEase?}` matching the
	 * `.moveTo()` keyframe form.
	 *
	 * Single-angle form options:
	 * Required: `duration` (ms).
	 * Optional: `ease`, `delay`, `return` (default `true`), `easeOut`,
	 * `returnDuration`. The return-leg defaults mirror the forward leg.
	 *
	 * Keyframe form accepts: `duration`, `ease`, `delay`, `return`,
	 * `returnValues`, `returnDuration`.
	 *
	 * Tokens with locked rotation rest at a visible angle of 0, so the
	 * motion rotates them from 0 regardless of their document rotation.
	 *
	 * @param {number|array} inRotation
	 * @param {object} [inOptions={}]
	 * @returns {MotionSection}
	 */
	rotateTo(inRotation, inOptions = {}) {
		if (inRotation === undefined || inRotation === null)
			throw this.sequence._customError(
				this,
				"rotateTo",
				"inRotation is required"
			);
		if (typeof inOptions !== "object" || inOptions === null)
			throw this.sequence._customError(
				this,
				"rotateTo",
				"inOptions must be of type object"
			);

		const isKeyframe = Array.isArray(inRotation);
		let options;
		if (isKeyframe) {
			if ("easeOut" in inOptions)
				this.sequence._showWarning(
					this,
					"rotateTo",
					"`easeOut` has no effect on keyframe tracks; use per-key `inEase` / `outEase` on the keyframes themselves."
				);
			options = foundry.utils.mergeObject(
				{
					returnValues: undefined,
					duration: undefined,
					returnDuration: undefined,
					ease: "linear",
					delay: 0,
					return: true,
				},
				inOptions
			);
		} else {
			options = foundry.utils.mergeObject(
				{
					duration: undefined,
					ease: "linear",
					delay: 0,
					return: true,
					easeOut: undefined,
					returnDuration: undefined,
				},
				inOptions
			);
			if (options.easeOut === undefined) options.easeOut = options.ease;
			if (options.returnDuration === undefined) options.returnDuration = options.duration;
		}

		let trackConfig;
		if (isKeyframe) {
			trackConfig = this._buildKeyframeTrack(
				"rotateTo",
				inRotation,
				options,
				"rotation",
				"inRotation"
			);
		} else {
			if (!lib.is_real_number(inRotation))
				throw this.sequence._customError(
					this,
					"rotateTo",
					"inRotation must be a real number (degrees)"
				);
			trackConfig = this._buildSingleTrack(
				"rotateTo",
				{ rotation: inRotation },
				options,
				"rotation"
			);
		}

		this._tracks.rotation.push(trackConfig);
		return this;
	}

	/**
	 * Rotates the sprite by the given number of degrees relative to its
	 * resting angle, then (by default) rotates back.
	 *
	 * The value is a delta, so the sweep is exactly what you pass:
	 * `.rotateBy(720, { return: false })` spins the sprite twice and ends
	 * clean at the same visible angle it started at. Negative values
	 * rotate the other way.
	 *
	 * Accepts a single delta, or an array of waypoint deltas for a
	 * multi-segment path. Waypoints are numbers, or per-key objects
	 * `{v: number, duration?, hold?, inEase?, outEase?}` matching the
	 * `.moveTo()` keyframe form. End the array at `0` to land back at the
	 * resting angle; a non-zero final waypoint snaps home when the motion
	 * ends.
	 *
	 * Single-delta form options:
	 * Required: `duration` (ms).
	 * Optional: `ease`, `delay`, `return` (default `true`), `easeOut`,
	 * `returnDuration`. The return-leg defaults mirror the forward leg.
	 *
	 * Keyframe form accepts: `duration`, `ease`, `delay`, `return`,
	 * `returnValues`, `returnDuration`.
	 *
	 * @param {number|array} inRotation
	 * @param {object} [inOptions={}]
	 * @returns {MotionSection}
	 */
	rotateBy(inRotation, inOptions = {}) {
		if (inRotation === undefined || inRotation === null)
			throw this.sequence._customError(
				this,
				"rotateBy",
				"inRotation is required"
			);
		if (typeof inOptions !== "object" || inOptions === null)
			throw this.sequence._customError(
				this,
				"rotateBy",
				"inOptions must be of type object"
			);

		const isKeyframe = Array.isArray(inRotation);
		let options;
		if (isKeyframe) {
			if ("easeOut" in inOptions)
				this.sequence._showWarning(
					this,
					"rotateBy",
					"`easeOut` has no effect on keyframe tracks; use per-key `inEase` / `outEase` on the keyframes themselves."
				);
			options = foundry.utils.mergeObject(
				{
					returnValues: undefined,
					duration: undefined,
					returnDuration: undefined,
					ease: "linear",
					delay: 0,
					return: true,
				},
				inOptions
			);
		} else {
			options = foundry.utils.mergeObject(
				{
					duration: undefined,
					ease: "linear",
					delay: 0,
					return: true,
					easeOut: undefined,
					returnDuration: undefined,
				},
				inOptions
			);
			if (options.easeOut === undefined) options.easeOut = options.ease;
			if (options.returnDuration === undefined) options.returnDuration = options.duration;
		}

		let trackConfig;
		if (isKeyframe) {
			trackConfig = this._buildKeyframeTrack(
				"rotateBy",
				inRotation,
				options,
				"rotation",
				"inRotation"
			);
			trackConfig.absolute = false;
		} else {
			if (!lib.is_real_number(inRotation))
				throw this.sequence._customError(
					this,
					"rotateBy",
					"inRotation must be a real number (degrees)"
				);
			trackConfig = this._buildSingleTrack(
				"rotateBy",
				{ rotation: inRotation },
				options,
				"rotation"
			);
			trackConfig.absolute = false;
			trackConfig.from = 0;
		}

		this._tracks.rotation.push(trackConfig);
		return this;
	}

	/**
	 * Fades the sprite to the given opacity, then (by default) fades back
	 * to its resting opacity.
	 *
	 * The target is an absolute alpha between `0` (invisible) and `1`
	 * (fully visible): fading to `0.5` ends at half visibility regardless
	 * of the sprite's resting opacity, including fading an invisible
	 * sprite up (a reveal from resting opacity 0).
	 *
	 * Accepts a single alpha, or an array of waypoint alphas for a
	 * multi-segment path. Waypoints are numbers in `[0, 1]`, or per-key
	 * objects `{v: number, duration?, hold?, inEase?, outEase?}` matching
	 * the `.moveTo()` keyframe form.
	 *
	 * Single-alpha form options:
	 * Required: `duration` (ms).
	 * Optional: `ease`, `delay`, `return` (default `true`), `easeOut`,
	 * `returnDuration`. The return-leg defaults mirror the forward leg.
	 *
	 * Keyframe form accepts: `duration`, `ease`, `delay`, `return`,
	 * `returnValues`, `returnDuration`.
	 *
	 * @param {number|array} inAlpha
	 * @param {object} [inOptions={}]
	 * @returns {MotionSection}
	 */
	fadeTo(inAlpha, inOptions = {}) {
		if (inAlpha === undefined || inAlpha === null)
			throw this.sequence._customError(
				this,
				"fadeTo",
				"inAlpha is required"
			);
		if (typeof inOptions !== "object" || inOptions === null)
			throw this.sequence._customError(
				this,
				"fadeTo",
				"inOptions must be of type object"
			);

		const validateAlpha = (value) => {
			if (!lib.is_real_number(value) || value < 0 || value > 1)
				throw this.sequence._customError(
					this,
					"fadeTo",
					"alpha must be a real number in [0, 1]"
				);
			return value;
		};

		const isKeyframe = Array.isArray(inAlpha);
		let options;
		if (isKeyframe) {
			if ("easeOut" in inOptions)
				this.sequence._showWarning(
					this,
					"fadeTo",
					"`easeOut` has no effect on keyframe tracks; use per-key `inEase` / `outEase` on the keyframes themselves."
				);
			options = foundry.utils.mergeObject(
				{
					returnValues: undefined,
					duration: undefined,
					returnDuration: undefined,
					ease: "linear",
					delay: 0,
					return: true,
				},
				inOptions
			);
		} else {
			options = foundry.utils.mergeObject(
				{
					duration: undefined,
					ease: "linear",
					delay: 0,
					return: true,
					easeOut: undefined,
					returnDuration: undefined,
				},
				inOptions
			);
			if (options.easeOut === undefined) options.easeOut = options.ease;
			if (options.returnDuration === undefined) options.returnDuration = options.duration;
		}

		let trackConfig;
		if (isKeyframe) {
			if (options.returnValues !== undefined && Array.isArray(options.returnValues)) {
				for (const entry of options.returnValues) {
					validateAlpha(entry && typeof entry === "object" && "v" in entry ? entry.v : entry);
				}
			}
			trackConfig = this._buildKeyframeTrack(
				"fadeTo",
				inAlpha.map((entry) => {
					if (entry && typeof entry === "object" && "v" in entry) {
						return { ...entry, v: validateAlpha(entry.v) };
					}
					return validateAlpha(entry);
				}),
				options,
				"alpha",
				"inAlpha"
			);
		} else {
			validateAlpha(inAlpha);
			trackConfig = this._buildSingleTrack(
				"fadeTo",
				{ alpha: inAlpha },
				options,
				"alpha"
			);
		}

		this._tracks.alpha.push(trackConfig);
		return this;
	}

	/**
	 * Shifts the sprite's opacity by the given amount, then (by default)
	 * fades back. The value is a signed change to the resting opacity:
	 * `.fadeBy(0.2)` brightens by 0.2 (a sprite resting at 0.2 ends at
	 * 0.4), `.fadeBy(-0.3)` dims by 0.3. The result stays between fully
	 * invisible and fully visible.
	 *
	 * This differs from `.fadeTo()`, which takes an absolute opacity
	 * target: `.fadeTo(0.5)` always ends at exactly 0.5, while
	 * `.fadeBy(-0.5)` ends half an opacity step below wherever the sprite
	 * rests.
	 *
	 * Accepts a single change, or an array of waypoint changes for a
	 * multi-segment path. Waypoints are numbers in `[-1, 1]`, or per-key
	 * objects `{v: number, duration?, hold?, inEase?, outEase?}` matching
	 * the `.moveTo()` keyframe form. End the array at `0` to land back at
	 * the resting opacity; a non-zero final waypoint snaps home when the
	 * motion ends.
	 *
	 * Single-value form options:
	 * Required: `duration` (ms).
	 * Optional: `ease`, `delay`, `return` (default `true`), `easeOut`,
	 * `returnDuration`. The return-leg defaults mirror the forward leg.
	 *
	 * Keyframe form accepts: `duration`, `ease`, `delay`, `return`,
	 * `returnValues`, `returnDuration`.
	 *
	 * @param {number|array} inDelta
	 * @param {object} [inOptions={}]
	 * @returns {MotionSection}
	 */
	fadeBy(inDelta, inOptions = {}) {
		if (inDelta === undefined || inDelta === null)
			throw this.sequence._customError(
				this,
				"fadeBy",
				"inDelta is required"
			);
		if (typeof inOptions !== "object" || inOptions === null)
			throw this.sequence._customError(
				this,
				"fadeBy",
				"inOptions must be of type object"
			);

		const validateDelta = (value) => {
			if (!lib.is_real_number(value) || value < -1 || value > 1)
				throw this.sequence._customError(
					this,
					"fadeBy",
					"the opacity change must be a real number in [-1, 1]"
				);
			return value;
		};

		const isKeyframe = Array.isArray(inDelta);
		let options;
		if (isKeyframe) {
			if ("easeOut" in inOptions)
				this.sequence._showWarning(
					this,
					"fadeBy",
					"`easeOut` has no effect on keyframe tracks; use per-key `inEase` / `outEase` on the keyframes themselves."
				);
			options = foundry.utils.mergeObject(
				{
					returnValues: undefined,
					duration: undefined,
					returnDuration: undefined,
					ease: "linear",
					delay: 0,
					return: true,
				},
				inOptions
			);
		} else {
			options = foundry.utils.mergeObject(
				{
					duration: undefined,
					ease: "linear",
					delay: 0,
					return: true,
					easeOut: undefined,
					returnDuration: undefined,
				},
				inOptions
			);
			if (options.easeOut === undefined) options.easeOut = options.ease;
			if (options.returnDuration === undefined) options.returnDuration = options.duration;
		}

		let trackConfig;
		if (isKeyframe) {
			if (options.returnValues !== undefined && Array.isArray(options.returnValues)) {
				for (const entry of options.returnValues) {
					validateDelta(entry && typeof entry === "object" && "v" in entry ? entry.v : entry);
				}
			}
			trackConfig = this._buildKeyframeTrack(
				"fadeBy",
				inDelta.map((entry) => {
					if (entry && typeof entry === "object" && "v" in entry) {
						return { ...entry, v: validateDelta(entry.v) };
					}
					return validateDelta(entry);
				}),
				options,
				"alpha",
				"inDelta"
			);
			trackConfig.absolute = false;
		} else {
			validateDelta(inDelta);
			trackConfig = this._buildSingleTrack(
				"fadeBy",
				{ alpha: inDelta },
				options,
				"alpha"
			);
			trackConfig.absolute = false;
			trackConfig.from = 0;
		}

		this._tracks.alpha.push(trackConfig);
		return this;
	}

	/**
	 * Scales the sprite relative to its resting size, then (by default)
	 * scales back. Scaling to `1.5` ends at 1.5 times how the sprite looks
	 * at rest; mirrored sprites stay mirrored. Compare `.scaleBy()`, which
	 * grows or shrinks by a signed change to the document's scale.
	 *
	 * Accepts:
	 * - A single positive number, scaling both axes uniformly
	 * - A `{x, y}` object of positive numbers; a missing axis is left
	 *   unscaled, so `{x: 2}` stretches only horizontally
	 * - An array of waypoints for a multi-segment path, where each
	 *   waypoint is a positive number, a full `{x, y}` pair, or a per-key
	 *   object `{v: number|{x, y}, duration?, hold?, inEase?, outEase?}`
	 *   matching the `.moveTo()` keyframe form. The keyframe form always
	 *   drives both axes (numbers apply to both).
	 *
	 * Single-target form options:
	 * Required: `duration` (ms).
	 * Optional: `ease`, `delay`, `return` (default `true`), `easeOut`,
	 * `returnDuration`. The return-leg defaults mirror the forward leg.
	 *
	 * Keyframe form accepts: `duration`, `ease`, `delay`, `return`,
	 * `returnValues`, `returnDuration`.
	 *
	 * Multiple `.scaleTo()` calls compose by multiplication, and compose
	 * the same way with `.oscillate()`'s scale axis.
	 *
	 * @param {number|object|array} inScale
	 * @param {object} [inOptions={}]
	 * @returns {MotionSection}
	 */
	scaleTo(inScale, inOptions = {}) {
		return this._buildScaleTracks("scaleTo", inScale, inOptions);
	}

	/**
	 * Grows or shrinks the sprite by a signed change to the document's
	 * scale, then (by default) returns. `.scaleBy(0.1)` grows a token
	 * resting at scale 1 to 1.1 (one resting at 0.8 to 0.9), and
	 * `.scaleBy(-0.2)` shrinks it, never below zero size. Mirrored sprites
	 * stay mirrored. Drawings have no scale field, so for them the change
	 * is a fraction of the resting size: `0.1` grows a drawing by 10%.
	 * Compare `.scaleTo()`, which scales to a multiple of the resting
	 * size.
	 *
	 * Accepts:
	 * - A single number, changing both axes uniformly
	 * - A `{x, y}` object; a missing axis is left unchanged, so `{x: 0.5}`
	 *   stretches only horizontally
	 * - An array of waypoints for a multi-segment path, where each
	 *   waypoint is a number, a full `{x, y}` pair, or a per-key object
	 *   `{v: number|{x, y}, duration?, hold?, inEase?, outEase?}` matching
	 *   the `.moveTo()` keyframe form. `0` means the resting size; the
	 *   keyframe form always drives both axes (numbers apply to both).
	 *
	 * Single-value form options:
	 * Required: `duration` (ms).
	 * Optional: `ease`, `delay`, `return` (default `true`), `easeOut`,
	 * `returnDuration`. The return-leg defaults mirror the forward leg.
	 *
	 * Keyframe form accepts: `duration`, `ease`, `delay`, `return`,
	 * `returnValues`, `returnDuration`.
	 *
	 * @param {number|object|array} inScale
	 * @param {object} [inOptions={}]
	 * @returns {MotionSection}
	 */
	scaleBy(inScale, inOptions = {}) {
		return this._buildScaleTracks("scaleBy", inScale, inOptions);
	}

	/**
	 * @private
	 *
	 * Waits for the target token's mesh to draw, resolves any snapshot-mode
	 * `towards` / `awayFrom` tracks and named `.moveTo()` targets against
	 * play-time positions, then registers any `.name()` entry on the
	 * sequence's nameOffsetMap.
	 * Runs once per repetition, so each repetition re-snapshots its
	 * direction.
	 */
	async preRun() {
		if (this._deserializedData) return;
		await this._waitForTokenMesh(this._originObject);

		const placeable = this._originObject?.object ?? this._originObject;
		const moverUuid = placeable?.document?.uuid ?? placeable?.uuid ?? null;
		if (placeable && moverUuid) {
			this._resolvedTracks = this._resolveNamedTargetsForRun(
				this._resolveTowardsForRun(placeable, moverUuid)
			);
		} else {
			this._resolvedTracks = this._tracks;
		}

		if (this._name) {
			this.sequence.nameOffsetMap ||= {};
			this.sequence.nameOffsetMap[this._name] = {
				source: this._originObject,
				target: null,
			};
		}
	}

	/**
	 * @private
	 */
	async _waitForTokenMesh(target) {
		const Token = foundry.canvas.placeables.Token;
		const TokenDocument = foundry.documents.TokenDocument;
		let token = null;
		if (target instanceof Token) token = target;
		else if (target instanceof TokenDocument) token = target.object;
		if (token === null || token.mesh != null) return;
		return new Promise((resolve) => {
			let safetyTimeout;
			const finish = () => {
				Hooks.off("refreshToken", hookId);
				clearTimeout(safetyTimeout);
				resolve();
			};
			const hookId = Hooks.on("refreshToken", (tokenDoc) => {
				if (tokenDoc.document.actorId !== token.document.actorId || !token.mesh) return;
				finish();
			});
			safetyTimeout = setTimeout(finish, 5000);
		});
	}

	/**
	 * @private
	 *
	 * Cross-method validation that depends on the section's final state
	 * after all chained methods have run. Builder methods (`.moveTo()`,
	 * `.tintTo()`, etc.) and persistence methods (`.persist()`,
	 * `.persistUntilUpdate()`) can be called in any order, so checks
	 * that span multiple methods belong here rather than at build time.
	 * Called from `run()` so a thrown error surfaces as both a UI
	 * notification and a console unhandled rejection; `_initialize()`
	 * swallows throws via `Promise.allSettled` in the play loop and is
	 * unsuitable for hard validation.
	 */
	_expressWarnings() {
		if (this._persistUntilUpdate) {
			for (const propertyName of ["x", "y", "rotation", "scale", "alpha", "tint"]) {
				for (const track of this._tracks[propertyName]) {
					if (track.form === "single" && track.return) {
						throw this.sequence._customError(
							this,
							"motion",
							"`.persistUntilUpdate()` is incompatible with `return: true` tracks; the document update is the return. Pass `return: false` on the track."
						);
					}
					if (track.form === "keyframe" && (track.returnFrames || track.defaultReturn)) {
						throw this.sequence._customError(
							this,
							"motion",
							"`.persistUntilUpdate()` is incompatible with returning keyframe tracks; the document update is the return. Pass `return: false` on the track."
						);
					}
				}
			}
		}
	}

	/**
	 * @private
	 */
	async run() {
		const data = this._deserializedData
			? {
				...this._deserializedData,
				_id: foundry.utils.randomID(),
				creationTimestamp: Date.now(),
				seed: this._deserializedData.creationTimestamp
					+ this._currentRepetition * this._deserializedData.noise.length,
			}
			: this._buildMotionData();

		const push = !this.sequence.local && !this.sequence.remote;
		const { finished } = SequencerMotionManager.startMotion(data, push);

		const persistent = data.persist || data.persistUntilUpdate;
		if (persistent) {
			await finished;
			if (this._currentWaitTime > 0) {
				await new Promise((resolve) => setTimeout(resolve, this._currentWaitTime));
			}
			return;
		}
		return new Promise((resolve) => {
			setTimeout(resolve, data.overallDuration + this._currentWaitTime);
		});
	}

	/**
	 * @private
	 *
	 * Validates the section and builds the motion payload for one
	 * repetition. Expects `preRun()` to have resolved the tracks first.
	 */
	_buildMotionData() {
		this._expressWarnings();

		const placeable = this._originObject?.object ?? this._originObject;
		const target = canvaslib.getMotionTarget(placeable);
		if (!target) {
			throw this.sequence._customError(
				this,
				"motion",
				`requires a Token, Tile, or Drawing target; got ${placeable?.constructor?.name ?? "null"}`
			);
		}

		const uuid = placeable?.document?.uuid ?? placeable?.uuid ?? null;
		if (!uuid) {
			throw this.sequence._customError(
				this,
				"motion",
				"target has no uuid; motions require a placeable with a document"
			);
		}

		const motionId = foundry.utils.randomID();
		const creationTimestamp = Date.now();

		const overallDuration = this._computeOverallDuration();
		const resolvedNoise = this._resolveNoiseForRun(placeable);
		const resolvedOscillate = this._resolveOscillateForRun(placeable);
		const resolvedTracks = this._resolvedTracks;
		this._resolvedTracks = null;

		return {
			_id: motionId,
			flagVersion: flagManager.latestMotionFlagVersion,
			sceneId: game.user.viewedScene,
			uuid,
			sequenceId: this.sequence.id,
			creatorUserId: game.userId,
			moduleName: this.sequence.moduleName,
			users: this._users ? [...this._users] : false,
			name: this._name || null,
			persist: this._persist,
			persistUntilUpdate: this._persistUntilUpdate,
			tiedDocuments: Array.from(new Set(this._tiedDocuments)),
			zIndex: this._zIndex,
			tracks: resolvedTracks,
			noise: resolvedNoise,
			oscillate: resolvedOscillate,
			overallDuration,
			creationTimestamp,
		};
	}

	async _serialize() {
		const data = await super._serialize();
		await this.preRun();
		const sectionData = this._buildMotionData();
		return {
			...data,
			type: "motion",
			sectionData,
		};
	}

	async _deserialize(data) {
		this._deserializedData = data.sectionData;
		return super._deserialize(data);
	}

}
