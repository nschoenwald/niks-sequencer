/**
 * Whether the document shows on the viewed level, including via
 * cross-visibility. Foundry's `Token.includedInLevel` already follows
 * cross-visibility, but the generic `CanvasDocument.includedInLevel`
 * used by Region, Tile, Drawing, etc. does not, so we walk the viewed
 * level's `visibility.levels` against the document's level set ourselves.
 *
 * @param {foundry.abstract.Document|null|undefined} doc
 * @param {foundry.documents.Level|null|undefined} viewedLevel
 * @returns {boolean}
 */
export function isDocOnViewedLevel(doc, viewedLevel) {
	if (!doc || !viewedLevel) return false;
	if (doc.includedInLevel?.(viewedLevel.id) === true) return true;
	const cross = viewedLevel.visibility?.levels;
	if (!cross?.size) return false;
	if (doc.levels?.size) {
		for (const id of doc.levels) {
			if (cross.has(id)) return true;
		}
	} else if (typeof doc.level === "string") {
		if (cross.has(doc.level)) return true;
	}
	return false;
}

/**
 * Whether an attached effect's source/target placeable should let the
 * effect render. Only Tokens are gated on visibility, since their
 * `isVisible` reflects per-perception culling and line of sight; other
 * placeables (Region, Tile, Drawing, Note) have `isVisible` getters
 * that return false for permission and layer-state reasons unrelated
 * to whether the placeable is rendered.
 *
 * @param {foundry.canvas.placeables.PlaceableObject|null|undefined} placeable
 * @returns {boolean}
 */
export function isAttachedPlaceableVisible(placeable) {
	if (!placeable) return false;
	const Token = foundry.canvas.placeables.Token;
	if (!(placeable instanceof Token)) return true;
	return placeable.isVisible !== false;
}

/**
 * Whether the given scene position is hidden from the viewed level by a
 * `defineSurface` Region with `culling: true`. Mirrors what Foundry's
 * `Token#testCulled` does, generalised to an arbitrary `(x, y)` and
 * elevation range.
 *
 * @param {foundry.documents.Scene} scene
 * @param {foundry.documents.Level} viewedLevel
 * @param {number} x
 * @param {number} y
 * @param {number} zMin
 * @param {number} zMax
 * @returns {boolean}
 */
export function isPositionCulled(scene, viewedLevel, x, y, zMin, zMax) {
	const { bottom, top } = viewedLevel.elevation;
	let lo, hi;
	if (zMax < bottom) {
		lo = Math.nextUp(zMax);
		hi = bottom;
	} else if (zMin >= top) {
		lo = top;
		hi = zMin;
	} else {
		return false;
	}
	const probe = { x, y };
	for (const surface of scene.getSurfaces({ culling: true, level: viewedLevel })) {
		if (surface.elevation > hi) break;
		if (surface.elevation < lo) continue;
		if (surface.region.polygonTree.testPoint(probe)) return true;
	}
	return false;
}

/**
 * Does an effect's vertical extent `[a0, a1]` overlap a Level's
 * elevation range `[b0, b1]`? Bottoms always count as part of their
 * interval. The effect's top counts when `aTopInclusive` is set,
 * matching Foundry Region `elevation.topInclusive`. The level's top is
 * never inclusive: adjacent levels share that boundary, and it belongs
 * to the upper level.
 *
 * @returns {boolean}
 */
export function intervalsOverlap(a0, a1, b0, b1, aTopInclusive = false) {
	const aIsRange = a0 < a1;
	const bIsRange = b0 < b1;
	const lo = Math.max(a0, b0);
	const hi = Math.min(a1, b1);
	if (lo > hi) return false;
	if (lo < hi) return true;
	if (bIsRange && (hi === b1)) return false;
	if (aIsRange && (hi === a1)) return aTopInclusive;
	return true;
}
