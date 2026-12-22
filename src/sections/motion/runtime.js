import * as canvaslib from "../../lib/canvas-lib.js";

/**
 * Works out what is only known when a motion runs: how long it takes, where its targets are and its random values.
 */
export const MotionRuntime = (Base) => class extends Base {
	/**
	 * @private
	 *
	 * Longest `delay + outward (+ return)` across every track. Used only
	 * by the non-persistent wait path in `run()` and broadcast in the
	 * data payload for telemetry. Persistent motions ignore this number
	 * and wait on the manager's `finished` promise instead.
	 */
	_computeOverallDuration() {
		let longest = 0;
		for (const propertyName of ["x", "y", "rotation", "scale", "alpha", "tint"]) {
			for (const track of this._tracks[propertyName]) {
				const delay = track.delay ?? 0;
				let outwardDuration;
				let returnDuration;
				if (track.form === "single") {
					outwardDuration = track.duration;
					returnDuration = track.return ? track.returnDuration : 0;
				} else {
					outwardDuration = track.frames.reduce(
						(sum, frame) => sum + frame.segmentDuration,
						0
					);
					if (track.returnFrames) {
						returnDuration = track.returnFrames.reduce(
							(sum, frame) => sum + frame.segmentDuration,
							0
						);
					} else if (track.defaultReturn) {
						returnDuration = track.returnDuration;
					} else {
						returnDuration = 0;
					}
				}
				const trackEnd = delay + outwardDuration + returnDuration;
				if (trackEnd > longest) longest = trackEnd;
			}
		}
		for (const oscillate of this._oscillate) {
			const delay = oscillate.delay ?? 0;
			const oscillateEnd = delay + (oscillate.duration ?? canvaslib.MOTION_DEFAULT_DURATION);
			if (oscillateEnd > longest) longest = oscillateEnd;
		}
		for (const noise of this._noise) {
			const delay = noise.delay ?? 0;
			const noiseEnd = delay + (noise.duration ?? canvaslib.MOTION_DEFAULT_DURATION);
			if (noiseEnd > longest) longest = noiseEnd;
		}
		return longest;
	}

	/**
	 * @private
	 *
	 * Resolves snapshot-mode `towards` / `awayFrom` tracks into plain
	 * vector tracks at play time: the direction from the mover's rest
	 * center to the target is captured once, and the track's signed
	 * magnitude becomes a fixed per-axis offset. Returns a new tracks
	 * payload; `this._tracks` keeps the tagged originals so every
	 * repetition and re-play re-snapshots the direction at its own play
	 * time. Live (`attachTo: true`) tracks pass through untouched; the
	 * runtime resolves their direction per frame.
	 *
	 * Also rejects self-targeting for every directional track (the
	 * direction from an object to itself is undefined), which is only
	 * checkable here, where the mover has resolved.
	 */
	_resolveTowardsForRun(placeable, moverUuid) {
		let hasDirectionalTracks = false;
		for (const axis of ["x", "y"]) {
			for (const track of this._tracks[axis]) {
				if (!track.towardsUuid) continue;
				hasDirectionalTracks = true;
				if (track.towardsUuid === moverUuid) {
					throw this.sequence._customError(
						this,
						"moveBy",
						"`towards` / `awayFrom` cannot target the object being moved"
					);
				}
			}
		}
		if (!hasDirectionalTracks) return this._tracks;

		const moverPosition = canvaslib.get_object_position(placeable, {
			ignoreMotion: true,
		});

		const resolveSnapshotTrack = (track) => {
			if (!track.towardsSnapshot) return track;
			const targetPlaceable = fromUuidSync(track.towardsUuid)?.object ?? null;
			const targetPosition = targetPlaceable
				? canvaslib.get_object_position(targetPlaceable, {
					ignoreMotion: track.towardsIgnoreMotion,
				})
				: null;
			if (
				typeof targetPosition?.x !== "number" ||
				typeof targetPosition?.y !== "number" ||
				typeof moverPosition?.x !== "number" ||
				typeof moverPosition?.y !== "number"
			) {
				throw this.sequence._customError(
					this,
					"moveBy",
					"could not resolve the `towards` / `awayFrom` target's position at play time"
				);
			}
			const angle = Math.atan2(
				targetPosition.y - moverPosition.y,
				targetPosition.x - moverPosition.x
			);
			const component =
				track.towardsAxis === "y" ? Math.sin(angle) : Math.cos(angle);
			const resolved = { ...track, to: track.to * component };
			delete resolved.towardsSnapshot;
			delete resolved.towardsUuid;
			delete resolved.towardsAxis;
			delete resolved.towardsIgnoreMotion;
			return resolved;
		};

		return {
			...this._tracks,
			x: this._tracks.x.map(resolveSnapshotTrack),
			y: this._tracks.y.map(resolveSnapshotTrack),
		};
	}

	/**
	 * @private
	 *
	 * Resolves `.moveTo()` tracks whose target is a name given to an earlier
	 * section (or `Sequence.addNamedLocation()`) into plain position tracks.
	 * `.name()` entries only exist once the sequence plays, so this runs at
	 * play time. The name's offsets are added the same way an effect at that
	 * name adds them. Returns a new payload and leaves `tracks` tagged, so
	 * each repetition resolves the name again.
	 */
	_resolveNamedTargetsForRun(tracks) {
		let hasNamedTargets =
			tracks.x.some((track) => track.namedTarget)
			|| tracks.y.some((track) => track.namedTarget);
		if (!hasNamedTargets) return tracks;

		let resolveNamedTrack = (track, axis) => {
			if (!track.namedTarget) return track;

			let namedLocation = this._resolveNamedLocation(track.namedTarget);
			let { position, attachToUuid } = this._resolveMoveToTarget(
				namedLocation.anchor,
				{
					attachTo: track.attached,
					ignoreMotion: track.namedTargetIgnoreMotion,
				},
				{ pointIsCenter: true }
			);

			let resolved = { ...track, to: position[axis] + namedLocation.offset[axis] };
			if (track.attached) {
				resolved.attachToUuid = attachToUuid;
				resolved.attachOffset = namedLocation.offset[axis];
			}
			delete resolved.namedTarget;
			delete resolved.namedTargetIgnoreMotion;
			return resolved;
		};

		return {
			...tracks,
			x: tracks.x.map((track) => resolveNamedTrack(track, "x")),
			y: tracks.y.map((track) => resolveNamedTrack(track, "y")),
		};
	}

	/**
	 * @private
	 *
	 * Looks up a name on the sequence and returns the object or point it
	 * resolves to (`anchor`), and the summed offsets an effect at that name
	 * would add to it (`offset`). Leaves the sequence's name entry untouched.
	 */
	_resolveNamedLocation(name) {
		let entry = this.sequence.nameOffsetMap?.[name];
		if (!entry)
			throw this.sequence._customError(
				this,
				"moveTo",
				`could not find an object or named location called "${name}"`
			);

		let namedLocation = {
			...entry,
			...canvaslib.resolve_named_location(entry, {
				repetition: this._currentRepetition,
				sceneId: game.user.viewedScene,
			}),
		};
		let anchor = namedLocation.targetObj || namedLocation.sourceObj;
		if (!anchor)
			throw this.sequence._customError(
				this,
				"moveTo",
				`could not resolve a position from the named location "${name}"`
			);

		return {
			anchor,
			offset: canvaslib.get_named_location_offset(namedLocation),
		};
	}

	/**
	 * @private
	 *
	 * Resolves each noise entry's `strengthScaledToObject` against the
	 * placeable's dimensions and rewrites it into a plain `strength` so
	 * the manager only ever sees one concrete shape.
	 */
	_resolveNoiseForRun(placeable) {
		if (this._noise.length === 0) return [];

		const dimensions = canvaslib.get_object_dimensions(placeable);
		return this._noise.map((noise) => {
			if (noise.strength !== undefined) return noise;
			const scaled = noise.strengthScaledToObject;
			let strength;
			if (typeof scaled === "object") {
				strength = {
					x: scaled.x * dimensions.width,
					y: scaled.y * dimensions.height,
				};
			} else {
				strength = {
					x: scaled * dimensions.width,
					y: scaled * dimensions.height,
				};
			}
			return { ...noise, strength, strengthScaledToObject: undefined };
		});
	}

	/**
	 * @private
	 *
	 * Resolves each oscillate entry's per-axis `strengthScaledToObject`
	 * against the placeable's dimensions and rewrites it into a plain
	 * `amplitude` so the manager only ever sees one concrete shape. Only
	 * the `x` and `y` axes carry the scaled form.
	 */
	_resolveOscillateForRun(placeable) {
		if (this._oscillate.length === 0) return [];

		const dimensions = canvaslib.get_object_dimensions(placeable);
		return this._oscillate.map((oscillate) => {
			const xNeedsResolve = oscillate.x?.strengthScaledToObject !== undefined;
			const yNeedsResolve = oscillate.y?.strengthScaledToObject !== undefined;
			if (!xNeedsResolve && !yNeedsResolve) return oscillate;

			const resolved = { ...oscillate };
			if (xNeedsResolve) {
				resolved.x = {
					...oscillate.x,
					amplitude: oscillate.x.strengthScaledToObject * dimensions.width,
					strengthScaledToObject: undefined,
				};
			}
			if (yNeedsResolve) {
				resolved.y = {
					...oscillate.y,
					amplitude: oscillate.y.strengthScaledToObject * dimensions.height,
					strengthScaledToObject: undefined,
				};
			}
			return resolved;
		});
	}
};
