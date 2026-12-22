import { isDocOnViewedLevel, isPositionCulled, intervalsOverlap } from "../effect-levels.js";
import CONSTANTS from "../../constants.js";
import * as canvaslib from "../../lib/canvas-lib.js";

/**
 * Whether an effect is shown, depending on the viewed level and everything else that can hide it.
 */
export const LevelAwareEffect = (Base) => class extends Base {
	/**
	 * Single place to write to this.renderable. Other code paths set their
	 * gate slot (e.g. _baseRenderable) and call this; don't bypass.
	 *
	 * @private
	 */
	_recomputeRenderable() {
		if (this._initializing) {
			this.renderable = false;
			return;
		}
		const base = this._baseRenderable ?? this.shouldPlayVisible;
		const paused = this._pauseRenderable !== false;
		this.renderable = base && paused && this._isOnViewedLevel();
	}

	/**
	 * Whether this effect is visible on the currently viewed scene level.
	 * Always true on Foundry v13, and on `.screenSpace()`,
	 * `.screenSpaceAboveUI()`, and `.aboveInterface()` effects.
	 *
	 * @returns {boolean}
	 * @private
	 */
	_isOnViewedLevel() {
		if (!CONSTANTS.IS_V14) return true;
		const currentLevel = canvas?.level;
		if (!currentLevel) return true;
		if (this.data.screenSpace || this.data.screenSpaceAboveUI || this.data.aboveInterface) {
			return true;
		}

		const crossLevels = currentLevel.visibility?.levels;
		const sceneLevels = canvas.scene?.levels;

		if (this.data.levels?.length) {
			for (const entry of this.data.levels) {
				let id = entry;
				if (sceneLevels && !sceneLevels.get(id)) {
					id = sceneLevels.getName?.(entry)?.id ?? entry;
				}
				if (id === currentLevel.id) return true;
				if (crossLevels?.has(id)) return true;
			}
			return false;
		}

		// An explicit `.elevation()` range or `absolute` wins over
		// the source's level membership.
		const hasExplicitSpatial = !!this.data.elevation
			&& (typeof this.data.elevation.top === "number" || this.data.elevation.absolute === true);
		const sourceAttached = !hasExplicitSpatial && this.data.attachTo?.active
			&& typeof this.sourceDocument?.viewed === "boolean";
		const targetAttached = !hasExplicitSpatial
			&& (this.data.stretchTo?.attachTo || this.data.rotateTowards?.attachTo)
			&& typeof this.targetDocument?.viewed === "boolean";
		if (sourceAttached || targetAttached) {
			if (sourceAttached && isDocOnViewedLevel(this.sourceDocument, currentLevel)) return true;
			if (targetAttached && isDocOnViewedLevel(this.targetDocument, currentLevel)) return true;
			return false;
		}

		if (sceneLevels?.size === 1 && sceneLevels.has(foundry.documents.BaseScene.metadata.defaultLevelId)) {
			return true;
		}

		const [zMin, zMax, topInclusive] = this._getEffectiveVerticalExtent();
		const viewed = currentLevel.elevation;
		let levelMatch = intervalsOverlap(zMin, zMax, viewed.bottom, viewed.top, topInclusive);
		if (!levelMatch && crossLevels?.size) {
			const allLevels = canvas.scene?.levels;
			for (const otherId of crossLevels) {
				const other = allLevels?.get(otherId)?.elevation;
				if (!other) continue;
				if (intervalsOverlap(zMin, zMax, other.bottom, other.top, topInclusive)) {
					levelMatch = true;
					break;
				}
			}
		}
		if (!levelMatch) return false;

		// Hide an unattached effect the same way Foundry hides tokens through its culling system
		const pos = this.sourcePosition;
		if (!pos || !canvas.scene) return true;
		return !isPositionCulled(canvas.scene, currentLevel, pos.x, pos.y, zMin, zMax);
	}

	/**
	 * The effect's vertical `[zMin, zMax, topInclusive]` in scene elevation
	 * units. Pinned by an explicit `.elevation()`; otherwise inherits the
	 * source/target's extent (Token depth, Region elevation range and its
	 * `topInclusive` flag).
	 *
	 * @returns {[number, number, boolean]}
	 * @private
	 */
	_getEffectiveVerticalExtent() {
		const out = this._verticalExtent;
		if (this.data.elevation) {
			out[0] = (typeof this.elevationBottom === "number") ? this.elevationBottom : this.elevation;
			out[1] = (typeof this.elevationTop === "number") ? this.elevationTop : out[0];
			out[2] = !!this.data.elevation.topInclusive;
			return out;
		}

		const sourceExtent = canvaslib.get_object_vertical_extent(this.sourceDocument);
		const targetExtent = canvaslib.get_object_vertical_extent(this.targetDocument);

		if (sourceExtent && targetExtent) {
			out[0] = Math.min(sourceExtent[0], targetExtent[0]);
			out[1] = Math.max(sourceExtent[1], targetExtent[1]);
			out[2] = !!(sourceExtent[1] >= targetExtent[1] ? sourceExtent[2] : false)
				|| !!(targetExtent[1] >= sourceExtent[1] ? targetExtent[2] : false);
			return out;
		}
		if (sourceExtent) { out[0] = sourceExtent[0]; out[1] = sourceExtent[1]; out[2] = !!sourceExtent[2]; return out; }
		if (targetExtent) { out[0] = targetExtent[0]; out[1] = targetExtent[1]; out[2] = !!targetExtent[2]; return out; }
		out[0] = this.elevation; out[1] = this.elevation; out[2] = false;
		return out;
	}
};
