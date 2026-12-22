import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { sequencer, stubs } from "./helpers/load.mjs";

const { AnimationEngine, AnimationSection, lib, PlaceableMotionAggregator, tileAnimation } = sequencer;
const { documents, emitted, TileDocument, tickCanvas, wait } = stubs;

let frame;
const ticker = { elapsedMS: 0, deltaMS: 0, add: (callback) => { frame = callback; } };
foundry.canvas.animation = { CanvasAnimation: { ticker } };
/** Browsers report the full time since the last frame, but limit what PIXI calls the delta */
const advance = (ms) => {
	ticker.elapsedMS = ms;
	ticker.deltaMS = Math.min(ms, 100);
	frame();
};

let nextTarget = 0;
const newTarget = (value = 0) => ({ id: `target${nextTarget++}`, value });
const loop = (extra) => ({ propertyName: "value", looping: true, duration: 100, delay: 0, ease: "linear", absolute: true, ...extra });

test("an animation ends on time after the tab was in the background", () => {
	const target = newTarget();
	AnimationEngine.addAnimation("a", { target, propertyName: "value", from: 0, to: 10, duration: 1000, delay: 0, absolute: true });
	advance(400);
	assert.equal(target.value, 4);
	advance(5000);
	assert.equal(target.value, 10);
	assert.equal(AnimationEngine.hasAnimations("a"), false);
});

test("a loop goes through all its values", () => {
	const target = newTarget();
	AnimationEngine.addAnimation("b", loop({ target, values: [0, 10, 30], indefinite: true }));
	const seen = [];
	for (let i = 0; i < 6; i++) { advance(50); seen.push(target.value); }
	assert.deepEqual(seen, [5, 10, 20, 0, 5, 10]);
	AnimationEngine.endAnimations("b");
});

test("pingPong leads back to the first value", () => {
	const target = newTarget();
	AnimationEngine.addAnimation("c", loop({ target, values: [0, 10], indefinite: true, pingPong: true }));
	const seen = [];
	for (let i = 0; i < 5; i++) { advance(50); seen.push(target.value); }
	assert.deepEqual(seen, [5, 10, 5, 0, 5]);
	AnimationEngine.endAnimations("c");
});

test("a loop plays the given number of times", async () => {
	const target = newTarget();
	let done = false;
	AnimationEngine.addAnimation("d", loop({ target, values: [0, 10], loops: 3 })).then(() => { done = true; });
	advance(250);
	assert.equal(target.value, 5);
	advance(60);
	assert.equal(target.value, 10);
	await wait(0);
	assert.ok(done);
});

test("a loop without a duration doesn't break the value", () => {
	const target = newTarget();
	AnimationEngine.addAnimation("e", loop({ target, values: [0, 10], duration: 0, indefinite: true }));
	advance(16);
	assert.ok(Number.isFinite(target.value));
	AnimationEngine.endAnimations("e");
});

test("ending animations settles whoever waits for them", async () => {
	let done = false;
	AnimationEngine.addAnimation("f", loop({ target: newTarget(), values: [0, 1], indefinite: true })).then(() => { done = true; });
	AnimationEngine.endAnimations("f");
	await wait(0);
	assert.ok(done);
});

test("shuffling uses the given random generator", () => {
	const twister = { value: 0.1, random() { return this.value; } };
	assert.deepEqual(lib.shuffle_array([1, 2, 3], twister), [2, 3, 1]);
});

test("what ends with an animation starts so that both end together", () => {
	const start = (overall, options) => AnimationSection.prototype._startOfEnding(overall, options);
	assert.equal(start(2000, { duration: 500, delay: 0 }), 1500);
	assert.equal(start(2000, { duration: 500, delay: -500 }), 1000);
	assert.equal(start(0, { duration: 500, delay: 300 }), 300);
});

test("snapping keeps the elevation", () => {
	const snap = AnimationSection.prototype._snapToVertex;
	assert.deepEqual(snap({ x: 1, y: 2, elevation: 0 }), { x: 1, y: 2, elevation: 0 });
	assert.deepEqual(snap({ x: 1, y: 2 }), { x: 1, y: 2 });
});

test("a motion that scaled, faded, tinted or raised a token leaves it as it was", () => {
	const makePoint = (x, y) => ({ x, y, set(a, b) { this.x = a; this.y = b; } });
	const mesh = { position: makePoint(0, 0), scale: makePoint(1, 1), angle: 0, alpha: 1, tint: 0xffffff, sort: 0 };
	const token = new foundry.canvas.placeables.Token();
	Object.assign(token, {
		mesh,
		document: { uuid: "t", x: 0, y: 0, rotation: 0, alpha: 1, width: 1, height: 1, texture: { scaleX: 1, scaleY: 1 }, object: token },
	});
	const aggregator = new PlaceableMotionAggregator("t", token, mesh);
	const still = {
		deltaX: 0, deltaY: 0, deltaAngle: 0, deltaAlpha: 0, scaleMultiplierX: 1, scaleMultiplierY: 1, alphaMultiplier: 1,
		tintR: 1, tintG: 1, tintB: 1,
	};
	const motion = (sample, zIndex = null) => ({ sampleAt: () => sample, zIndex, _finish() {}, _removeFlag() {} });
	const changing = motion({ ...still, scaleMultiplierX: 2, alphaMultiplier: 0.5, tintG: 0 }, 5);
	aggregator.addMotion(changing);
	aggregator.addMotion(motion(still));
	aggregator.tick();
	assert.deepEqual([mesh.scale.x, mesh.alpha, mesh.tint, mesh.sort], [2, 0.5, 0xff00ff, 5]);
	changing.sampleAt = () => null;
	aggregator.tick();
	assert.deepEqual([mesh.scale.x, mesh.alpha, mesh.tint, mesh.sort], [1, 1, 0xffffff, 0]);
});

/** Like Foundry's shape data: a copy of the document's values, made when its data is prepared */
const prepareShape = (tile) => {
	const values = { x: tile.x, y: tile.y, rotation: tile.rotation };
	tile.shape = { ...values, updateSource(changes) { Object.assign(this, changes); } };
};

/**
 * A tile whose updates are applied like Foundry does: all data is set to the stored values, then the hook is called.
 * `drawn` is what's visible. Foundry draws the position and rotation from the shape, not from the document.
 */
function addTile(id, data) {
	const tile = Object.assign(new TileDocument(), {
		uuid: `Scene.s1.Tile.${id}`, documentName: "Tile", _source: { ...data }, ...data, updates: 0,
		drawn: {},
		object: { renderFlags: { set(flags) {
			if (flags.refreshPosition) Object.assign(tile.drawn, { x: tile.shape.x, y: tile.shape.y });
			if (flags.refreshRotation) tile.drawn.rotation = tile.shape.rotation;
			if (flags.refreshMesh) tile.drawn.alpha = tile.alpha;
		} } },
		async update(changes) {
			await wait(5);
			tile.updates++;
			Object.assign(tile._source, changes);
			Object.assign(tile, tile._source);
			prepareShape(tile);
			tile.object.renderFlags.set({ refreshPosition: "x" in changes || "y" in changes, refreshRotation: "rotation" in changes });
			Hooks.callAll("updateTile", tile, changes);
		},
	});
	prepareShape(tile);
	documents.set(tile.uuid, tile);
	return tile;
}
const run = (ms) => new Promise((resolve) => {
	const start = performance.now();
	const interval = setInterval(() => {
		tickCanvas();
		if (performance.now() - start < ms) return;
		clearInterval(interval);
		resolve();
	}, 5);
});
tileAnimation.registerTileAnimationHooks();
beforeEach(() => { emitted.length = 0; });

test("a tile moves smoothly with a single update", async () => {
	const tile = addTile("t1", { x: 0, y: 0, rotation: 0 });
	const done = AnimationSection.prototype._animateTile.call(
		{ _originObject: tile, _updateObject: AnimationSection.prototype._updateObject },
		{ x: { from: 0, to: 100 }, rotation: { from: 0, to: 90 } }, { duration: 200, ease: "linear" }
	);
	await run(100);
	assert.ok(tile.x > 20 && tile.x < 80, `half way: ${tile.x}`);
	assert.equal(tile.drawn.x, tile.x);
	assert.ok(tile.drawn.rotation > 18 && tile.drawn.rotation < 72, `half way: ${tile.drawn.rotation}`);
	assert.equal(tile._source.x, 100);
	await done;
	assert.equal(tile.x, 100);
	assert.deepEqual(tile.drawn, { x: 100, y: 0, rotation: 90 });
	assert.equal(tile.updates, 1);
	assert.equal(emitted.length, 1);
});

test("moving a tile by hand stops its animation", async () => {
	const tile = addTile("t2", { x: 0, y: 0, rotation: 0 });
	tileAnimation.animateTile(tile.uuid, { x: { from: 0, to: 100 }, rotation: { from: 0, to: -90 } }, { duration: 200 });
	await tile.update({ rotation: 270 });
	await run(50);
	await tile.update({ x: 40 });
	await run(250);
	assert.equal(tile.x, 40);
	assert.equal(tile.rotation, 270);
	assert.equal(tile.drawn.x, 40);
	assert.equal(tile.drawn.rotation, 270);
});

test("a fade-in to the current opacity is still shown", async () => {
	const tile = addTile("t3", { alpha: 1 });
	tileAnimation.animateTile(tile.uuid, { alpha: { from: 0, to: 1 } }, { duration: 100 });
	assert.ok(tile.drawn.alpha < 0.2);
	await run(130);
	assert.equal(tile.alpha, 1);
});
