import * as lib from "../../lib/lib.js";
import { easeFunctions } from "../../canvas-effects/ease.js";

/**
 * Checks the options of motions, and turns them into the tracks that the motion manager plays.
 */
export const MotionTracks = (Base) => class extends Base {
	/**
	 * @private
	 *
	 * Shared implementation for `scaleTo` / `scaleBy`. `methodName` threads
	 * into every validator and error message so the user sees the method
	 * they called, and selects the value semantics: `scaleTo` values are
	 * multipliers of the rest size, `scaleBy` values are signed additive
	 * scale changes (tagged `scaleAdditive` for conversion at motion start).
	 */
	_buildScaleTracks(methodName, inScale, inOptions) {
		if (inScale === undefined || inScale === null)
			throw this.sequence._customError(
				this,
				methodName,
				"inScale is required"
			);
		if (typeof inOptions !== "object" || inOptions === null)
			throw this.sequence._customError(
				this,
				methodName,
				"inOptions must be of type object"
			);

		const additive = methodName === "scaleBy";
		const isKeyframe = Array.isArray(inScale);
		let options;
		if (isKeyframe) {
			if ("easeOut" in inOptions)
				this.sequence._showWarning(
					this,
					methodName,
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
			const normalizedEntries = inScale.map((entry) => {
				if (entry && typeof entry === "object" && "v" in entry) {
					return { ...entry, v: this._normalizeScaleValue(methodName, entry.v, true, additive) };
				}
				return this._normalizeScaleValue(methodName, entry, true, additive);
			});
			const normalizedReturnValues = options.returnValues?.map((entry) => {
				if (entry && typeof entry === "object" && "v" in entry) {
					return { ...entry, v: this._normalizeScaleValue(methodName, entry.v, true, additive) };
				}
				return this._normalizeScaleValue(methodName, entry, true, additive);
			});
			const axisOptions = normalizedReturnValues
				? { ...options, returnValues: normalizedReturnValues }
				: options;
			for (const axis of ["x", "y"]) {
				const config = this._buildKeyframeTrack(
					methodName,
					normalizedEntries,
					axisOptions,
					axis,
					"inScale"
				);
				config.absolute = false;
				config.scaleAxis = axis;
				if (additive) config.scaleAdditive = true;
				this._tracks.scale.push(config);
			}
		} else {
			const normalized = this._normalizeScaleValue(methodName, inScale, false, additive);
			for (const axis of ["x", "y"]) {
				if (normalized[axis] === undefined) continue;
				const config = this._buildSingleTrack(
					methodName,
					{ scale: normalized[axis] },
					options,
					"scale"
				);
				config.absolute = false;
				config.from = 1;
				config.scaleAxis = axis;
				if (additive) config.scaleAdditive = true;
				this._tracks.scale.push(config);
			}
		}

		return this;
	}

	/**
	 * @private
	 *
	 * Normalizes a `.scaleTo()` / `.scaleBy()` value to a `{x, y}` pair. A
	 * number becomes `{x: v, y: v}`. An object keeps its provided axes.
	 * Multiplier values must be positive real numbers; in `additive` mode
	 * the values are signed scale changes, so any real number is accepted.
	 * When `requireBothAxes` is true (keyframe form), an object must
	 * provide both axes so every waypoint drives both tracks; when false
	 * (single-target form), a missing axis stays undefined and no track is
	 * built for it.
	 */
	_normalizeScaleValue(methodName, value, requireBothAxes, additive = false) {
		const validAxisValue = (axisValue) =>
			lib.is_real_number(axisValue) && (additive || axisValue > 0);
		const valueDescription = additive
			? "a real number"
			: "a positive number";
		if (lib.is_real_number(value)) {
			if (!validAxisValue(value))
				throw this.sequence._customError(
					this,
					methodName,
					`scale must be ${valueDescription}`
				);
			return { x: value, y: value };
		}
		if (value && typeof value === "object" && !Array.isArray(value)) {
			const hasX = value.x !== undefined;
			const hasY = value.y !== undefined;
			if (!hasX && !hasY)
				throw this.sequence._customError(
					this,
					methodName,
					"a {x, y} scale must provide at least one axis"
				);
			if (requireBothAxes && (!hasX || !hasY))
				throw this.sequence._customError(
					this,
					methodName,
					"keyframe scale waypoints must provide both axes; use a number to scale both uniformly"
				);
			for (const axis of ["x", "y"]) {
				if (value[axis] === undefined) continue;
				if (!validAxisValue(value[axis]))
					throw this.sequence._customError(
						this,
						methodName,
						`scale ${axis} must be ${valueDescription}`
					);
			}
			return { x: value.x, y: value.y };
		}
		throw this.sequence._customError(
			this,
			methodName,
			`scale must be ${valueDescription} or a {x, y} object of such numbers`
		);
	}

	/**
	 * Validates a normalized single-track options object (defaults already
	 * merged by the caller) and builds the per-axis TrackConfig for `moveTo`.
	 * `target` is `{x, y}` (or a placeable resolved to one); `axis` is "x" or
	 * "y". The target's value on the named axis becomes the track's `to`;
	 * the `from` is resolved later (at motion start) from the rest state.
	 *
	 * @private
	 */
	_buildSingleTrack(methodName, target, options, axis) {
		if (!lib.is_real_number(options.duration) || options.duration <= 0)
			throw this.sequence._customError(
				this,
				methodName,
				"options.duration must be a positive real number"
			);
		if (typeof options.ease !== "string" || !(options.ease in easeFunctions))
			throw this.sequence._customError(
				this,
				methodName,
				"options.ease must be a registered ease function name"
			);
		if (!lib.is_real_number(options.delay) || options.delay < 0)
			throw this.sequence._customError(
				this,
				methodName,
				"options.delay must be a non-negative real number"
			);
		if (typeof options.return !== "boolean")
			throw this.sequence._customError(
				this,
				methodName,
				"options.return must be of type boolean"
			);
		if (
			typeof options.easeOut !== "string" ||
			!(options.easeOut in easeFunctions)
		)
			throw this.sequence._customError(
				this,
				methodName,
				"options.easeOut must be a registered ease function name"
			);
		if (
			!lib.is_real_number(options.returnDuration) ||
			options.returnDuration <= 0
		)
			throw this.sequence._customError(
				this,
				methodName,
				"options.returnDuration must be a positive real number"
			);

		return {
			form: "single",
			to: target[axis],
			ease: options.ease,
			duration: options.duration,
			delay: options.delay,
			return: options.return,
			easeOut: options.easeOut,
			returnDuration: options.returnDuration,
			absolute: true,
		};
	}

	/**
	 * Validates a keyframe track and builds the per-axis TrackConfig.
	 * `outwardValues` is the waypoint array the builder received;
	 * `options` are the (already-defaults-merged) tween options.
	 * `parameterName` is the builder's first-parameter name, used in
	 * error messages so they reference the argument the user passed.
	 *
	 * @private
	 */
	_buildKeyframeTrack(methodName, outwardValues, options, axis, parameterName = "inTarget") {
		if (outwardValues.length < 2)
			throw this.sequence._customError(
				this,
				methodName,
				`${parameterName} must have at least 2 elements (one segment)`
			);
		if (typeof options.ease !== "string" || !(options.ease in easeFunctions))
			throw this.sequence._customError(
				this,
				methodName,
				"options.ease must be a registered ease function name"
			);
		if (!lib.is_real_number(options.delay) || options.delay < 0)
			throw this.sequence._customError(
				this,
				methodName,
				"options.delay must be a non-negative real number"
			);
		if (typeof options.return !== "boolean")
			throw this.sequence._customError(
				this,
				methodName,
				"options.return must be of type boolean"
			);
		if (options.return === false && options.returnValues !== undefined)
			throw this.sequence._customError(
				this,
				methodName,
				"`return: false` and `returnValues` are contradictory; pick one."
			);
		if (options.return === false && options.returnDuration !== undefined)
			throw this.sequence._customError(
				this,
				methodName,
				"`return: false` and `returnDuration` are contradictory; pick one."
			);
		if (
			options.returnDuration !== undefined &&
			(!lib.is_real_number(options.returnDuration) || options.returnDuration <= 0)
		)
			throw this.sequence._customError(
				this,
				methodName,
				"options.returnDuration must be a positive real number when specified"
			);

		const outwardFrames = this._normalizeKeyframes(
			methodName,
			outwardValues,
			options.duration,
			options.ease,
			axis,
			parameterName
		);

		const outwardDuration = outwardFrames.reduce(
			(sum, frame) => sum + frame.segmentDuration,
			0
		);
		const returnDuration = options.returnDuration ?? outwardDuration;

		let returnFrames;
		let defaultReturn = false;
		if (options.return) {
			if (options.returnValues !== undefined) {
				if (!Array.isArray(options.returnValues) || options.returnValues.length < 1) {
					throw this.sequence._customError(
						this,
						methodName,
						"inOptions.returnValues must be an array with at least 1 element"
					);
				}
				const returnValuesHavePerKeyDurations = options.returnValues.some(
					(entry) =>
						entry &&
						typeof entry === "object" &&
						"v" in entry &&
						entry.duration !== undefined
				);
				const returnTrackLevelDuration =
					options.returnDuration !== undefined
						? options.returnDuration
						: returnValuesHavePerKeyDurations
							? undefined
							: outwardDuration;
				returnFrames = this._normalizeKeyframes(
					methodName,
					options.returnValues,
					returnTrackLevelDuration,
					options.ease,
					axis,
					"inOptions.returnValues",
					true
				);
			} else {
				defaultReturn = true;
			}
		}

		return {
			form: "keyframe",
			frames: outwardFrames,
			returnFrames,
			defaultReturn,
			returnDuration,
			defaultReturnEase: options.ease,
			delay: options.delay,
			absolute: true,
		};
	}

	/**
	 * Normalizes a user-supplied array (`{x, y}` pairs or keyframe objects)
	 * into the internal `frames` array of `{v, segmentDuration, segmentEase}`
	 * entries. Enforces shape homogeneity, per-key duration consistency, and
	 * ease validation.
	 *
	 * `axis` is the property being extracted ("x" or "y" for moveTo).
	 * `fieldPath` is the user-facing path (e.g. "inTarget" or
	 * "inOptions.returnValues") used in error messages.
	 *
	 * `hasIncomingSegment` distinguishes the two array roles. An outward
	 * array's first element is the starting value: no segment ends there,
	 * so it gets `segmentDuration: 0` and per-key `duration` on it is
	 * rejected. A `returnValues` array is played as
	 * `[lastOutwardFrame, ...returnFrames]`, so EVERY element is a
	 * destination with an incoming segment: the first element takes a
	 * duration (per-key or an even share of the track-level total) and
	 * resolves its own ease.
	 *
	 * @private
	 */
	_normalizeKeyframes(
		methodName,
		rawValues,
		trackLevelDuration,
		trackLevelEase,
		axis,
		fieldPath,
		hasIncomingSegment = false
	) {
		const valueShape =
			axis === "tint" || axis === "rotation" || axis === "alpha"
				? "scalar"
				: "coord";
		const isLiteralValue = valueShape === "coord"
			? (candidate) =>
				candidate
				&& typeof candidate === "object"
				&& lib.is_real_number(candidate.x)
				&& lib.is_real_number(candidate.y)
			: (candidate) => lib.is_real_number(candidate);
		const isKeyframeObject = (candidate) =>
			candidate
			&& typeof candidate === "object"
			&& "v" in candidate
			&& !isLiteralValue(candidate);
		const literalShapeError = valueShape === "coord"
			? `${fieldPath}[0] must be a {x, y} coordinate pair or a keyframe object {v: {x, y}, ...}`
			: `${fieldPath}[0] must be a number or a keyframe object {v: number, ...}`;
		const literalMixedError = valueShape === "coord"
			? `${fieldPath} is mixed; either every element is a {x, y} coordinate pair or every element is a keyframe object.`
			: `${fieldPath} is mixed; either every element is a number or every element is a keyframe object.`;

		const firstElement = rawValues[0];
		let shape;
		if (isLiteralValue(firstElement)) {
			shape = "literal";
		} else if (isKeyframeObject(firstElement)) {
			shape = "keyframe";
		} else {
			throw this.sequence._customError(
				this,
				methodName,
				literalShapeError
			);
		}

		for (let keyframeIndex = 0; keyframeIndex < rawValues.length; keyframeIndex++) {
			const keyframeInput = rawValues[keyframeIndex];
			if (shape === "literal" && !isLiteralValue(keyframeInput)) {
				throw this.sequence._customError(
					this,
					methodName,
					literalMixedError
				);
			}
			if (shape === "keyframe" && !isKeyframeObject(keyframeInput)) {
				throw this.sequence._customError(
					this,
					methodName,
					literalMixedError
				);
			}
		}

		const perKeyDurationKeys = [];
		if (shape === "keyframe") {
			for (let keyframeIndex = 0; keyframeIndex < rawValues.length; keyframeIndex++) {
				if ("duration" in rawValues[keyframeIndex] && rawValues[keyframeIndex].duration !== undefined) {
					perKeyDurationKeys.push(keyframeIndex);
				}
			}
			if (!hasIncomingSegment && perKeyDurationKeys.includes(0)) {
				throw this.sequence._customError(
					this,
					methodName,
					"keyframe `duration` on the first key is meaningless; no segment ends at the first key. Set `duration` on every key after the first instead."
				);
			}
		}

		const perKeyHolds = rawValues.map((keyframeInput) => {
			if (shape !== "keyframe" || keyframeInput.hold === undefined) return 0;
			if (!lib.is_real_number(keyframeInput.hold) || keyframeInput.hold < 0) {
				throw this.sequence._customError(
					this,
					methodName,
					`${fieldPath} keyframe \`hold\` must be a non-negative real number`
				);
			}
			return keyframeInput.hold;
		});

		const segmentCount = hasIncomingSegment
			? rawValues.length
			: rawValues.length - 1;

		const hasAnyPerKeyDuration = perKeyDurationKeys.length > 0;
		if (hasAnyPerKeyDuration) {
			if (perKeyDurationKeys.length !== segmentCount) {
				throw this.sequence._customError(
					this,
					methodName,
					hasIncomingSegment
						? "keyframe per-key `duration` must be set on every key, or on none."
						: "keyframe per-key `duration` must be set on every key after the first, or on none."
				);
			}
			if (trackLevelDuration !== undefined) {
				throw this.sequence._customError(
					this,
					methodName,
					"keyframe `duration` is ambiguous; specify the track-level `duration` (divided evenly) OR per-key `duration` (absolute ms), not both."
				);
			}
		}

		let segmentDurations;
		if (hasAnyPerKeyDuration) {
			segmentDurations = rawValues.map((keyframeInput, keyframeIndex) => {
				if (keyframeIndex === 0 && !hasIncomingSegment) return 0;
				if (!lib.is_real_number(keyframeInput.duration) || keyframeInput.duration <= 0) {
					throw this.sequence._customError(
						this,
						methodName,
						`${fieldPath}[${keyframeIndex}].duration must be a positive real number`
					);
				}
				return keyframeInput.duration;
			});
		} else {
			if (
				trackLevelDuration === undefined ||
				!lib.is_real_number(trackLevelDuration)
			) {
				throw this.sequence._customError(
					this,
					methodName,
					"keyframe track requires either a track-level `duration` or per-key durations on every key after the first."
				);
			}
			if (trackLevelDuration <= 0) {
				throw this.sequence._customError(
					this,
					methodName,
					"track-level `duration` must be > 0"
				);
			}
			const perSegmentDuration = trackLevelDuration / segmentCount;
			segmentDurations = rawValues.map((_, keyframeIndex) =>
				keyframeIndex === 0 && !hasIncomingSegment ? 0 : perSegmentDuration
			);
		}

		return rawValues.flatMap((keyframeInput, keyframeIndex) => {
			let axisValue;
			if (shape === "literal") {
				axisValue = valueShape === "coord" ? keyframeInput[axis] : keyframeInput;
			} else {
				if (valueShape === "coord") {
					if (!isLiteralValue(keyframeInput.v)) {
						throw this.sequence._customError(
							this,
							methodName,
							`${fieldPath}[${keyframeIndex}].v must be a {x, y} coordinate pair for ${methodName}`
						);
					}
					axisValue = keyframeInput.v[axis];
				} else {
					if (!lib.is_real_number(keyframeInput.v)) {
						throw this.sequence._customError(
							this,
							methodName,
							`${fieldPath}[${keyframeIndex}].v must be a number for ${methodName}`
						);
					}
					axisValue = keyframeInput.v;
				}
			}

			let segmentEase;
			if (keyframeIndex === 0 && !hasIncomingSegment) {
				// An outward array's first frame has no incoming segment.
				segmentEase = trackLevelEase;
			} else {
				const thisFrame = shape === "keyframe" ? keyframeInput : null;
				const previousFrame =
					shape === "keyframe" && keyframeIndex > 0
						? rawValues[keyframeIndex - 1]
						: null;
				const easeCandidate =
					thisFrame?.inEase
					?? thisFrame?.ease
					?? previousFrame?.outEase
					?? trackLevelEase;
				if (typeof easeCandidate !== "string")
					throw this.sequence._customError(
						this,
						methodName,
						`${fieldPath}[${keyframeIndex}] ease must be a string`
					);
				if (!(easeCandidate in easeFunctions))
					throw this.sequence._customError(
						this,
						methodName,
						`${fieldPath}[${keyframeIndex}] ease "${easeCandidate}" is not a registered ease function`
					);
				segmentEase = easeCandidate;
			}

			const frame = {
				v: axisValue,
				segmentDuration: segmentDurations[keyframeIndex],
				segmentEase,
			};

			// A per-key `hold` dwells at the waypoint after arriving, so we add a synthetic key to replicate the hold
			if (perKeyHolds[keyframeIndex] > 0) {
				return [
					frame,
					{
						v: axisValue,
						segmentDuration: perKeyHolds[keyframeIndex],
						segmentEase: "linear",
					},
				];
			}
			return frame;
		});
	}
};
