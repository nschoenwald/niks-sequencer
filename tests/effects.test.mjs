import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { sequencer, stubs } from "./helpers/load.mjs";
import { clearRunning, createDatabase, store, storedIds } from "./helpers/world.mjs";

const { CanvasEffect, CONSTANTS, EffectManager, SequenceManager } = sequencer;
const { hookCalls, settings, wait } = stubs;

const errors = [];
console.error = (...args) => errors.push(args);

/** An effect without its display objects: `values` replace what would need a canvas. */
function makeEffect(data = {}, values = {}) {
	const effect = Object.create(CanvasEffect.prototype);
	for (const [key, value] of Object.entries({ _timeouts: new Set(), ...values })) {
		Object.defineProperty(effect, key, { value, writable: true, configurable: true });
	}
	effect.data = { _id: "e1", sceneId: "s1", creatorUserId: "u1", ...data };
	return effect;
}

const collisions = [];
let blocked = false;
CONFIG.Canvas = {
	polygonBackends: { sight: { testCollision: (...args) => { collisions.push(args); return blocked; } } },
};
const ended = [];
const endEffects = EffectManager.endEffects;

beforeEach(() => {
	clearRunning();
	errors.length = collisions.length = ended.length = hookCalls.length = 0;
	blocked = false;
	EffectManager.endEffects = async (filter) => ended.push(filter);
});

const stretched = (options) => makeEffect(
	{ stretchTo: { attachTo: true, requiresLineOfSight: true, ...options } },
	{ sourcePosition: { x: 0, y: 0 }, targetPosition: { x: 100, y: 0 }, _resolveWallSweepLevel: () => null,
		source: { elevation: 10 }, target: { elevation: 0 } }
);

test("an effect stays while its target can be seen", () => {
	assert.equal(stretched()._checkWallCollisions(), true);
	assert.equal(ended.length, 0);
	assert.equal(collisions[0][0].elevation, 10);
	assert.equal(collisions[0][2].type, "sight");
});

test("an effect ends once when a wall blocks the line of sight", () => {
	blocked = true;
	const effect = stretched();
	assert.equal(effect._checkWallCollisions(), false);
	effect._checkWallCollisions();
	assert.equal(ended.length, 1);
});

test("with hideLineOfSight, an effect is only hidden", () => {
	blocked = true;
	assert.equal(stretched({ hideLineOfSight: true })._checkWallCollisions(), false);
	assert.equal(ended.length, 0);
	assert.equal(makeEffect()._checkWallCollisions(), true);
});

test("every kind of custom animation converts its values the same way", () => {
	canvas.screenDimensions = [1000, 500];
	const effect = makeEffect({}, { sprite: {}, spriteContainer: {}, _counterAnimateRotation: (animation) => animation });
	const prepare = (animation) => effect._prepareAnimation(animation)[0];
	assert.deepEqual(prepare({ target: "sprite", propertyName: "position.y", values: [0, 1], screenSpace: true }).values, [0, 500]);
	assert.equal(prepare({ target: "sprite", propertyName: "width", from: 1, to: 2, gridUnits: true }).to, 200);
	assert.equal(prepare({ target: "spriteContainer", propertyName: "rotation", to: 180 }).to, Math.PI);
	const alpha = prepare({ target: "alphaFilter", propertyName: "alpha", from: 0, to: 1 });
	assert.equal(alpha.target, effect);
	assert.equal(alpha.propertyName, "effectAlpha");
	assert.deepEqual(effect._prepareAnimation({ target: "missing", propertyName: "x" }), []);
});

test("an animation at the end can animate the whole effect", () => {
	const effect = makeEffect({ animations: [
		{ target: "effect", propertyName: "effectAlpha", from: 1, to: 0, duration: 200, delay: 0, fromEnd: true },
	] }, { _totalDuration: 1000, _counterAnimateRotation: (animation) => animation });
	const [animation] = effect._getFromEndCustomAnimations();
	assert.equal(animation.target, effect);
	assert.equal(animation.delay, 800);
	assert.equal(effect._getFromEndCustomAnimations(300)[0].delay, 100);
});

test("effects for other users keep their opacity", () => {
	settings["user-effect-opacity"] = 50;
	assert.equal(makeEffect({ users: ["someone"] })._userAlpha, 0.5);
	assert.equal(makeEffect({ users: ["u1"] })._userAlpha, 1);
	assert.equal(makeEffect()._userAlpha, 1);
});

test("an effect that can't be shown ends, and stays stored", async () => {
	const database = createDatabase();
	const data = { _id: "e1", sceneId: "s1", persist: true, file: "a.webm" };
	store(database, CONSTANTS.EFFECTS_FLAG, { "Scene-s1": [["e1", data]] });
	const effect = makeEffect(data, {
		_initializeVariables() { throw new Error("broken"); }, destroyed: false, _ended: false, destroy() { this._ended = true; },
	});
	const { duration, promise } = effect.play();
	SequenceManager.VisibleEffects.add("e1", effect);
	await Promise.all([duration, promise]);
	await wait(300);
	assert.equal(errors.length, 1);
	assert.equal(EffectManager.effects.length, 0);
	assert.deepEqual(storedIds(database, CONSTANTS.EFFECTS_FLAG), { "Scene-s1": ["e1"] });
});

test("updating an effect that isn't attached keeps it on the scene", async () => {
	const database = createDatabase();
	const data = { _id: "e1", sceneId: "s1", persist: true, source: "Scene.s1.Token.t1", attachTo: { active: false }, opacity: 1 };
	store(database, CONSTANTS.EFFECTS_FLAG, { "Scene-s1": [["e1", data]] });
	await makeEffect(data, { userCanUpdate: true }).update({ opacity: 0.5 });
	await wait(300);
	assert.deepEqual(storedIds(database, CONSTANTS.EFFECTS_FLAG), { "Scene-s1": ["e1"] });
	assert.equal(database.flags.sequencer.effects["Scene-s1"][0][1].opacity, 0.5);
	EffectManager.endEffects = endEffects;
});
