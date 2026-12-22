import * as lib from "../lib/lib.js";

/**
 * Animates tiles on each client. Foundry animates token updates itself, but applies tile updates at once. So the
 * document is updated once to where it ends up, and every client shows the way there on its own copy of the data.
 */

/** What can be animated, and what Foundry has to refresh to show it */
const REFRESH_FLAGS = {
	x: "refreshPosition",
	y: "refreshPosition",
	rotation: "refreshRotation",
	alpha: "refreshMesh",
	"video.volume": "refreshVideo",
};

/** Foundry draws these from the tile's shape, which only gets the document's values when its data is prepared */
const SHAPE_PROPERTIES = new Set(["x", "y", "rotation"]);

/** @type {Map<string, Map<string, object>>} Running animations by tile UUID and property */
const running = new Map();

/**
 * @param {string} uuid
 * @param {Object<string, {from: number, to: number}>} properties
 * @param {object} options
 * @param {number} options.duration
 * @param {string} [options.ease]
 */
export function animateTile(uuid, properties, { duration, ease = "linear" }) {
	const doc = fromUuidSync(uuid);
	// Only tiles that are shown here
	if (doc?.documentName !== "Tile" || !doc.object || !(duration > 0)) return;
	if (!running.size) canvas.app.ticker.add(updateTileAnimations);
	if (!running.has(uuid)) running.set(uuid, new Map());
	for (const [property, { from, to }] of Object.entries(properties)) {
		if (!(property in REFRESH_FLAGS) || !lib.is_real_number(from) || !lib.is_real_number(to)) continue;
		running.get(uuid).set(property, { from, to, duration, ease, start: performance.now(), stored: false });
	}
	step(uuid, performance.now());
}

export function registerTileAnimationHooks() {
	Hooks.on("updateTile", (doc, changed) => {
		const animations = running.get(doc.uuid);
		if (!animations) return;
		for (const [property, animation] of animations) {
			const value = foundry.utils.getProperty(changed, property);
			if (value === undefined) continue;
			// Someone else changed it, so leave it there
			if (isSameValue(property, value, animation.to)) animation.stored = true;
			else animations.delete(property);
		}
		// The update has set everything to the stored values
		step(doc.uuid, performance.now());
	});
	Hooks.on("canvasTearDown", () => {
		for (const uuid of [...running.keys()]) step(uuid, Infinity);
	});
}

function isSameValue(property, a, b) {
	if (property === "rotation") return Math.abs(Math.normalizeDegrees(a) - Math.normalizeDegrees(b)) % 360 < 0.01;
	// Positions are stored as whole pixels
	return Math.abs(a - b) < (property === "x" || property === "y" ? 1 : 0.001);
}

/** Shows every running animation as far as it is now. Runs each frame. */
export function updateTileAnimations() {
	const now = performance.now();
	for (const uuid of [...running.keys()]) step(uuid, now);
}

/** Shows where the tile is now, and ends the animations that are done. */
function step(uuid, now) {
	const animations = running.get(uuid);
	const doc = fromUuidSync(uuid);
	const flags = {};
	const shape = {};
	if (doc) {
		for (const [property, animation] of animations) {
			const progress = Math.min(Math.max(now - animation.start, 0) / animation.duration, 1);
			let value = lib.interpolate(animation.from, animation.to, progress, animation.ease);
			if (progress >= 1) {
				value = animation.stored ? foundry.utils.getProperty(doc._source, property) : animation.to;
				animations.delete(property);
			}
			foundry.utils.setProperty(doc, property, value);
			if (SHAPE_PROPERTIES.has(property)) shape[property] = value;
			flags[REFRESH_FLAGS[property]] = true;
		}
		if (!foundry.utils.isEmpty(shape)) doc.shape?.updateSource(shape);
		const tile = doc.object;
		if (tile && !tile.destroyed) tile.renderFlags?.set(flags);
	}
	if (doc && animations.size) return;
	running.delete(uuid);
	if (!running.size) canvas.app?.ticker?.remove(updateTileAnimations);
}
