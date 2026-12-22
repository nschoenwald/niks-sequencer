import { hooksManager } from "../effect-hooks.js";
import { intervalsOverlap } from "../effect-levels.js";
import CONSTANTS from "../../constants.js";
import * as canvaslib from "../../lib/canvas-lib.js";
import * as lib from "../../lib/lib.js";
import SequencerEffectManager from "../../modules/sequencer-effect-manager.js";

/**
 * How walls affect an effect: `.constrainedByWalls()` and the line of sight of `.stretchTo()`.
 */
export const WallAwareEffect = (Base) => class extends Base {
	/**
	 * Builds the initial wall-constrained mask graphic and wires hooks that recompute
	 * the sweep when walls change or when the attached source moves.
	 *
	 * @param {MaskFilter} maskFilter
	 * @private
	 */
	_setupWallMask(maskFilter) {
		const shape = this._computeWallPolygon();
		if (!shape) return;

		const graphics = new PIXI.LegacyGraphics().beginFill().drawShape(shape).endFill();
		graphics.cullable = true;
		graphics.custom = true;
		graphics.renderable = false;
		graphics.uuid = "__constrainedByWalls";
		canvas.stage.addChild(graphics);
		this._stageMasks.push(graphics);
		maskFilter.masks.push(graphics);
		this._wallMaskGraphics = graphics;

		const recompute = () => {
			if (!this._wallMaskGraphics || this._ended) return;
			const next = this._computeWallPolygon();
			if (!next) return;
			this._wallMaskGraphics.clear().beginFill().drawShape(next).endFill();
		};

		const debouncedRecompute = () => {
			if (this._wallMaskDirty) return;
			this._wallMaskDirty = true;
			this._setTimeout(() => {
				this._wallMaskDirty = false;
				recompute();
			}, 100);
		};

		for (const hook of ["createWall", "updateWall", "deleteWall"]) {
			hooksManager.addHook(this.uuid, hook, debouncedRecompute);
		}

		if (CONSTANTS.IS_V14) {
			for (const hook of ["createLevel", "updateLevel", "deleteLevel"]) {
				hooksManager.addHook(this.uuid, hook, (level) => {
					if (level?.parent?.id !== this.data.sceneId) return;
					debouncedRecompute();
				});
			}
		}

		const attachedToSource = this.data.attachTo?.active && lib.is_UUID(this.data.source);
		const sourceRefreshHook = attachedToSource && this.getSourceHook("refresh");
		if (sourceRefreshHook) {
			hooksManager.addHook(this.uuid, sourceRefreshHook, (placeable) => {
				if (placeable?.document?.uuid !== this.data.source) return;
				recompute();
			}, { documentUuid: this.data.source });
		}
	}

	/**
	 * Computes the wall-constrained polygon for this effect from the source position.
	 *
	 * @returns {PIXI.Polygon|null}
	 * @private
	 */
	_computeWallPolygon() {
		const cfg = this.data.constrainedByWalls;
		if (!cfg) return null;

		const origin = cfg.origin ?? this.sourcePosition;
		if (!origin || !lib.is_real_number(origin.x) || !lib.is_real_number(origin.y)) return null;

		const elevation = lib.is_real_number(origin.elevation)
			? origin.elevation
			: canvaslib.get_object_elevation(this.source ?? this.sourceDocument ?? {});

		return canvaslib.computeWallPolygon({ ...origin, elevation }, {
			type: cfg.type,
			radius: cfg.radius,
			level: cfg.level ?? this._resolveWallSweepLevel(),
		});
	}

	/**
	 * Resolves which scene Level the wall sweep should consult on Foundry v14.
	 * Returns null on v13 (where Levels do not exist) and when no clear
	 * affinity is available, in which case the polygon backend falls back to
	 * `canvas.level` (the currently viewed level).
	 *
	 * Priority: an attached source's `document.level`, then a single-entry
	 * `.onLevels()` selection, then the lowest-elevation Level whose vertical
	 * range overlaps the effect.
	 *
	 * @returns {foundry.documents.Level|null}
	 * @private
	 */
	_resolveWallSweepLevel() {
		if (!CONSTANTS.IS_V14) return null;
		const sceneLevels = canvas.scene?.levels;
		if (!sceneLevels?.size) return null;

		const sourceDoc = this.sourceDocument;
		const attachedLevelId = this.data.attachTo?.active ? sourceDoc?.level : null;
		if (attachedLevelId) {
			const fromSource = sceneLevels.get(attachedLevelId);
			if (fromSource) return fromSource;
		}

		if (this.data.levels?.length === 1) {
			const entry = this.data.levels[0];
			const fromSection = sceneLevels.get(entry) ?? sceneLevels.getName?.(entry);
			if (fromSection) return fromSection;
		}

		const [zMin, zMax, topInclusive] = this._getEffectiveVerticalExtent();
		let best = null;
		for (const level of sceneLevels) {
			const ext = level.elevation;
			if (!ext) continue;
			if (intervalsOverlap(zMin, zMax, ext.bottom, ext.top, topInclusive)) {
				if (!best || (ext.bottom ?? -Infinity) < (best.elevation.bottom ?? -Infinity)) {
					best = level;
				}
			}
		}
		return best;
	}

	get _needsLineOfSight() {
		return !!(this.data.stretchTo?.attachTo && this.data.stretchTo?.requiresLineOfSight);
	}

	/**
	 * Whether nothing blocks the line of sight between the source and the target. Ends the effect if something does,
	 * unless it should only be hidden.
	 *
	 * @returns {boolean}
	 * @private
	 */
	_checkWallCollisions() {
		if (!this._needsLineOfSight) return true;

		const source = this.sourcePosition;
		const target = this.targetPosition;
		if (!source || !target) return true;

		const withElevation = (position, object) => ({
			x: position.x,
			y: position.y,
			elevation: position.elevation ?? canvaslib.get_object_elevation(object ?? {}),
		});
		const level = this._resolveWallSweepLevel();
		const blocked = CONFIG.Canvas.polygonBackends.sight.testCollision(
			withElevation(source, this.source ?? this.sourceDocument),
			withElevation(target, this.target ?? this.targetDocument),
			{ type: "sight", mode: "any", ...(level && { level }) }
		);

		if (blocked && !this.data.stretchTo.hideLineOfSight && !this._endedByLineOfSight) {
			this._endedByLineOfSight = true;
			SequencerEffectManager.endEffects({ effects: this });
		}

		return !blocked;
	}
};
