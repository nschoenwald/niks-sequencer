import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { sequencer, stubs } from "./helpers/load.mjs";
import { addActor, addToken, clearRunning, createDatabase, store, storedIds } from "./helpers/world.mjs";

const { CONSTANTS, EffectManager, flagManager, persistence, SequenceManager, SoundManager } = sequencer;
const { documents, wait } = stubs;
console.error = () => {};

const { actor, tokens: [t1, t2] } = addActor("a1", { tokens: ["t1", "t2"] });
const actorEffect = (id, source, extra = {}) => ({
	_id: id, source, sceneId: "s1", persist: true, flagVersion: flagManager.latestEffectFlagVersion,
	attachTo: { active: true }, persistOptions: { persistTokenPrototype: true, id: `shared-${id}` }, ...extra,
});
const played = [];
EffectManager._playEffectMap = async (entries, doc) => {
	played.push([doc.uuid, entries.map(([id]) => id)]);
};

let database;
beforeEach(() => {
	database = createDatabase();
	clearRunning();
	played.length = 0;
});

test("changes made while a save is running aren't lost", async () => {
	database.latency = 450;
	for (const id of ["A", "B", "C"]) {
		flagManager._addFlags(t1.uuid, [{ _id: id }], [], []);
		await wait(260);
	}
	await wait(1300);
	assert.deepEqual(storedIds(database), { "Scene-s1-Token-t1": ["A", "B", "C"] });
});

test("a failed save is tried again", async () => {
	database.failures = 1;
	flagManager._addFlags(t1.uuid, [{ _id: "A" }], [], []);
	await wait(700);
	assert.deepEqual(storedIds(database), { "Scene-s1-Token-t1": ["A"] });
});

test("a save that keeps failing is given up", async () => {
	database.failures = 100;
	flagManager._addFlags(t1.uuid, [{ _id: "A" }], [], []);
	await wait(1200);
	assert.equal(database.updates, 3);
	assert.equal(flagManager.pendingChanges.length, 0);
});

test("effects of two tokens of one actor are both stored on the actor", async () => {
	flagManager._addFlags(t1.uuid, [actorEffect("E1", t1.uuid)], [], []);
	flagManager._addFlags(t2.uuid, [actorEffect("E2", t2.uuid)], [], []);
	await wait(350);
	assert.deepEqual(storedIds(database), { "Actor-a1": ["E1", "E2"] });
});

test("removing everything works after an earlier change in the same save", async () => {
	store(database, CONSTANTS.EFFECTS_FLAG, { "Scene-s1": [["A", { _id: "A" }], ["B", { _id: "B" }]] });
	flagManager._removeFlags("Scene.s1", { effects: ["A"] });
	flagManager._removeFlags("Scene.s1", { removeAllEffects: true });
	await wait(350);
	assert.deepEqual(storedIds(database), {});
});

test("changes of a document apply in order", async () => {
	flagManager._addFlags("Scene.s1", [{ _id: "A", v: 1 }], [], []);
	flagManager._removeFlags("Scene.s1", { effects: ["A"] });
	flagManager._addFlags("Scene.s1", [{ _id: "A", v: 2 }], [], []);
	flagManager._addFlags("Scene.s1", [], [{ _id: "M" }], [{ _id: "S" }]);
	await wait(350);
	assert.deepEqual(storedIds(database), { "Scene-s1": ["A"] });
	assert.deepEqual(storedIds(database, CONSTANTS.MOTIONS_FLAG), { "Scene-s1": ["M"] });
	assert.deepEqual(storedIds(database, CONSTANTS.SOUNDS_FLAG), { "Scene-s1": ["S"] });
});

test("a change without effect doesn't update the database", async () => {
	flagManager._removeFlags("Scene.s1", { effects: ["unknown"] });
	await wait(350);
	assert.equal(database.updates, 0);
});

for (const order of ["token first", "actor first"]) {
	test(`a scene loads a token's own effects and those of its actor (${order})`, async () => {
		const entries = [
			["Scene-s1-Token-t1", [["OWN", { _id: "OWN", source: t1.uuid }]]],
			["Actor-a1", [["FX", actorEffect("FX", t1.uuid)]]],
		];
		if (order === "actor first") entries.reverse();
		store(database, CONSTANTS.EFFECTS_FLAG, Object.fromEntries(entries));
		await EffectManager.initializePersistentEffects();
		const byToken = Object.fromEntries(played);
		assert.deepEqual([...byToken[t1.uuid]].sort(), ["FX", "OWN"]);
		assert.equal(byToken[t2.uuid].length, 1);
		assert.notEqual(byToken[t2.uuid][0], "FX", "each token needs its own id");
	});
}

test("an actor's effect has the same id on every client", () => {
	const entries = [["FX", actorEffect("FX", t1.uuid)]];
	const [[first, data]] = persistence.entriesForToken(entries, t2.uuid);
	const [[second]] = persistence.entriesForToken(entries, t2.uuid);
	assert.equal(first, second);
	assert.match(first, /^[a-z0-9]{16}$/);
	assert.equal(data.source, t2.uuid);
	assert.equal(entries[0][1].source, t1.uuid, "the stored entry isn't changed");
});

test("a changed copy is stored as the actor's entry", () => {
	const original = actorEffect("FX", t1.uuid, { masks: [t1.uuid] });
	const [[, copy]] = persistence.entriesForToken([["FX", original]], t2.uuid);
	assert.deepEqual(copy.masks, [t2.uuid]);
	assert.deepEqual(persistence.toStoredData(copy), original);
});

test("entries of deleted documents are removed on load", async () => {
	store(database, CONSTANTS.EFFECTS_FLAG, { "Scene-s1-Token-gone": [["X", { _id: "X" }]] });
	await EffectManager.initializePersistentEffects();
	await wait(350);
	assert.deepEqual(storedIds(database), {});
});

test("ending an actor's effect ends it on all tokens and removes it from the actor", async () => {
	const stored = actorEffect("FX", t1.uuid);
	store(database, CONSTANTS.EFFECTS_FLAG, { "Actor-a1": [["FX", stored]] });
	const ended = [];
	for (const token of [t1, t2]) {
		const [[id, data]] = persistence.entriesForToken([["FX", stored]], token.uuid);
		SequenceManager.VisibleEffects.add(id, {
			id, data, context: token, userCanDelete: true, endEffect: () => ended.push(token.id),
		});
	}
	const [onT2] = EffectManager.effects.filter((effect) => effect.context === t2);
	await EffectManager.endEffects({ effects: onT2.id });
	await wait(350);
	assert.deepEqual(ended.sort(), ["t1", "t2"]);
	assert.deepEqual(storedIds(database), {});
});

test("deleting one token keeps the actor's effect", async () => {
	const token = addToken("t3", { actor });
	const stored = actorEffect("FX", token.uuid);
	store(database, CONSTANTS.EFFECTS_FLAG, { "Actor-a1": [["FX", stored]] });
	SequenceManager.VisibleEffects.add("FX", { id: "FX", data: stored, context: token, endEffect() {} });
	documents.delete(token.uuid);
	await EffectManager.objectDeleted(token.uuid);
	await wait(350);
	assert.deepEqual(storedIds(database), { "Actor-a1": ["FX"] });
	assert.equal(EffectManager.effects.length, 0);
});

const addEffect = (id, data) =>
	SequenceManager.VisibleEffects.add(id, { id, data: { sceneId: "s1", ...data }, userCanDelete: true, endEffect() {} });

test("effect filters", async () => {
	addEffect("aura", { name: "aura_1", source: t1.uuid });
	addEffect("fog", { name: "fog", sceneId: "s2" });
	const ids = (filter) => EffectManager.getEffects(filter).map((effect) => effect.id);
	assert.deepEqual(ids(), ["aura"]);
	assert.deepEqual(ids({ sceneId: "s2" }), ["fog"]);
	assert.deepEqual(ids({ name: "aura_*" }), ["aura"]);
	assert.deepEqual(ids({ name: "fog" }), ["fog"], "a name matches wherever the effect is");
	assert.deepEqual(ids({ name: "fog", sceneId: "s1" }), []);
	assert.throws(() => EffectManager.getEffects({ name: undefined }), /Incorrect or incomplete/);
	await assert.rejects(EffectManager.endEffects({ name: undefined }), /Incorrect or incomplete/);
	await assert.rejects(EffectManager.endEffects(), /Incorrect or incomplete/);
	assert.equal(EffectManager.effects.length, 2);

	const filter = Object.freeze({ name: "aura_1" });
	await EffectManager.endEffects(filter);
	assert.deepEqual(EffectManager.effects.map((effect) => effect.id), ["fog"]);
	await EffectManager.endAllEffects("s2");
	assert.equal(EffectManager.effects.length, 0);
});

test("sound filters", () => {
	const add = (id, data) => SequenceManager.RunningSounds.add(id, { id, data: { _id: id, sceneId: "s1", ...data } });
	add("rain", { name: "rain" });
	add("wind", { name: "wind" });
	assert.deepEqual(SoundManager.getSounds({ name: "r*" }).map((sound) => sound.id), ["rain"]);
	assert.equal(SoundManager.getSounds().length, 2);
	assert.throws(() => SoundManager.endSounds({ name: undefined }), /Incorrect or incomplete/);
	assert.throws(() => SoundManager.endSounds(), /Incorrect or incomplete/);
});
