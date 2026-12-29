import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { sequencer, stubs } from "./helpers/load.mjs";
import { addToken, clearRunning, createDatabase, store, storedIds } from "./helpers/world.mjs";

const { CONSTANTS, SequenceManager, SoundManager, sounds: { bumpSoundGeometryEpoch, SequencerSound, SOUND_STATES } } = sequencer;
const { documents, hookCalls, outcome, tickCanvas, user, wait } = stubs;
console.error = () => {};

const FRAME = 10;
let loaded = 0;
let fileDuration = 0.1;
let failing = false;

/** Records what was played, and what was audible over time. */
class FakeSound {
	effects = [];
	plays = [];
	context = {};
	constructor(src) { this.src = src; }
	async load() { loaded++; this.failed = failing; if (!failing) this.duration = fileDuration; return this; }
	async play(options) {
		this.gain = {};
		this.playing = true;
		this.volume = options.volume;
		this.plays.push({ time: performance.now(), ...options });
	}
	applyEffects(effects) { this.effects = effects; }
	async stop() { this.playing = false; }
}
foundry.audio = { Sound: FakeSound };
game.audio.environment = game.audio.interface = {};
CONFIG.Canvas = {
	soundSourceClass: class { initialize(data) { Object.assign(this, data); } getVolumeMultiplier() { return 1; } },
};
let muffled = false;
canvas.sounds = {
	getListenerPositions: () => [{ x: 0, y: 0, elevation: 0 }],
	_configurePlayback(config) { config.muffled = muffled; },
};
class FakeEffect {
	constructor(_context, { type }) { this.type = type; }
	disconnect() {}
}
CONFIG.soundEffects = { lowpass: { effectClass: FakeEffect }, reverb: { effectClass: FakeEffect } };

let ticking;
let tick = () => {};
foundry.canvas.animation = { CanvasAnimation: { ticker: { elapsedMS: FRAME, deltaMS: FRAME, add: (callback) => { tick = callback; } } } };
ticking = setInterval(() => { tick(); tickCanvas(); }, FRAME);
ticking.unref();

let nextId = 0;
const soundData = (extra = {}) => ({
	_id: `sound${nextId++}`, file: "a.ogg", source: false, sceneId: "s1", creatorUserId: "u1", creationTimestamp: Date.now(),
	loopOptions: {}, volume: 0.4, attachTo: false, duration: false, seed: "seed", nameOffsetMap: {}, ...extra,
});
const fade = (duration) => ({ duration, delay: 0, ease: "linear" });

async function play(data) {
	const duration = await SoundManager._playSound(data, false);
	return { sound: SequenceManager.RunningSounds.get(data._id), duration };
}
const near = (actual, expected, tolerance, message) =>
	assert.ok(Math.abs(actual - expected) <= tolerance, `${message ?? "value"}: ${actual}, expected about ${expected}`);

let database;
beforeEach(() => {
	database = createDatabase();
	clearRunning();
	loaded = hookCalls.length = 0;
	fileDuration = 0.1;
	failing = muffled = false;
	user.id = "u1";
});

test("leaving a scene silences persistent sounds but keeps them stored", async () => {
	const data = soundData({ persist: true, fadeOut: fade(500) });
	store(database, CONSTANTS.SOUNDS_FLAG, { "Scene-s1": [[data._id, data]] });
	const { sound } = await play(data);
	await wait(20);
	SoundManager.tearDownPersistentSounds();
	assert.equal(sound.sound.playing, false);
	assert.equal(SoundManager.sounds.length, 0);
	await wait(350);
	assert.deepEqual(storedIds(database, CONSTANTS.SOUNDS_FLAG), { "Scene-s1": [data._id] });
});

test("a sound fades in to its own volume", async () => {
	fileDuration = 1;
	const { sound } = await play(soundData({ fadeIn: fade(150) }));
	await wait(10);
	assert.ok(sound.sound.volume < 0.2);
	await wait(300);
	near(sound.sound.volume, 0.4, 0.001, "volume");
	sound.tearDown();
});

test("a persistent sound with a fade-in stays audible after the first loop", async () => {
	const { sound } = await play(soundData({ persist: true, fadeIn: fade(50) }));
	await wait(290);
	assert.ok(sound.sound.plays.length >= 2);
	near(sound.sound.plays.at(-1).volume, 0.4, 0.001, "volume of the last loop");
	sound.tearDown();
});

test("a persistent sound only fades out when it is ended", async () => {
	const { sound } = await play(soundData({ persist: true, fadeOut: fade(150) }));
	await wait(250);
	near(sound.sound.volume, 0.4, 0.001, "volume while playing");
	SoundManager._endSounds([sound.id]);
	await wait(80);
	assert.ok(sound.sound.playing && sound.sound.volume < 0.35 && sound.sound.volume > 0, `fading: ${sound.sound.volume}`);
	await wait(150);
	assert.equal(sound.state, SOUND_STATES.ENDED);
	assert.equal(sound.sound.playing, false);
});

test("a placed persistent sound fades out too", async () => {
	const { sound } = await play(soundData({ persist: true, source: { x: 0, y: 0 }, fadeOut: fade(150) }));
	await wait(50);
	near(sound.sound.volume, 0.4, 0.001, "volume while playing");
	SoundManager._endSounds([sound.id]);
	await wait(80);
	assert.ok(sound.sound.volume < 0.35, `fading: ${sound.sound.volume}`);
	sound.tearDown();
});

test("loops play the given number of times, with the delay between them", async () => {
	const data = soundData({ loopOptions: { loops: 3, loopDelay: 60 } });
	const { sound, duration } = await play(data);
	near(duration, 420, 1, "duration");
	assert.equal(await outcome(new Promise((resolve) => Hooks.on("endedSequencerSound", (ended) => ended === data && resolve()))), "settled");
	const times = sound.sound.plays.map((entry) => entry.time);
	assert.equal(times.length, 3);
	near(times[1] - times[0], 160, 30, "time between loops");
	assert.ok(sound.sound.plays.every((entry) => !entry.loop));
});

test("a single loop fades in", async () => {
	const { sound } = await play(soundData({ loopOptions: { loops: 1 }, fadeIn: fade(50) }));
	await wait(80);
	near(sound.sound.volume, 0.4, 0.001, "volume");
});

test("a duration longer than the file repeats it", async () => {
	const { sound, duration } = await play(soundData({ duration: 300 }));
	assert.equal(duration, 300);
	await wait(10);
	assert.equal(sound.sound.plays[0].loop, true);
	assert.equal(sound.sound.plays[0].loopEnd, 0.1);
	sound.tearDown();
});

test("a sound that can't be loaded ends, and stays stored", async () => {
	failing = true;
	const data = soundData({ persist: true });
	store(database, CONSTANTS.SOUNDS_FLAG, { "Scene-s1": [[data._id, data]] });
	const { duration } = await play(data);
	await wait(20);
	assert.equal(duration, 0);
	assert.equal(SoundManager.sounds.length, 0);
	await wait(300);
	assert.deepEqual(storedIds(database, CONSTANTS.SOUNDS_FLAG), { "Scene-s1": [data._id] });
});

test("clients a sound isn't meant for don't load it", async () => {
	await play(soundData({ users: ["someone"], creatorUserId: "other" }));
	assert.equal(loaded, 0);
	await wait(10);
	assert.equal(SoundManager.sounds.length, 0);
	const { duration } = await play(soundData({ users: ["someone"] }));
	assert.equal(loaded, 1, "whoever played it waits for its duration");
	assert.equal(duration, 100);
});

test("ending a sound before its next loop starts doesn't bring it back", async () => {
	const { sound } = await play(soundData({ persist: true }));
	await wait(20);
	SoundManager._endSounds([sound.id]);
	const { length } = sound.sound.plays;
	await wait(250);
	assert.equal(sound.sound.plays.length, length);
});

test("attached sounds follow the visibility and deletion of their token", async () => {
	const token = addToken("loud", { hidden: true });
	const attachTo = { active: true, bindVisibility: true };
	const { sound } = await play(soundData({ persist: true, source: token.uuid, attachTo }));
	const position = { x: 0, y: 0, elevation: 0 };
	Object.defineProperty(sound, "sourcePosition", { get: () => position });
	await wait(30);
	assert.equal(sound.sound.volume, 0);
	sound.data.attachTo = { active: true, bindVisibility: false };
	await wait(30);
	near(sound.sound.volume, 0.4, 0.001, "volume without bindVisibility");
	documents.delete(token.uuid);
	Hooks.callAll("deleteToken", token);
	assert.equal(sound.state, SOUND_STATES.ENDED);
	assert.equal(SoundManager.sounds.length, 0);
});

test("a sound with loop markers plays its last part when it ends", async () => {
	fileDuration = 0.4;
	const data = soundData({ persist: true });
	const sound = SequencerSound.make(data);
	Object.defineProperty(sound, "file", {
		value: { markers: { loop: { start: 100, end: 200 }, forcedEnd: 300 }, getFile: () => "a.ogg" },
	});
	await sound.load();
	const finished = sound.startPlay();
	await wait(250);
	assert.equal(sound.sound.plays.length, 2);
	assert.equal(sound.sound.plays[1].offset, 0.1);
	sound.stop();
	await wait(30);
	assert.equal(sound.sound.plays.at(-1).offset, 0.3);
	assert.equal(await outcome(finished, 200), "settled");
});

test("a looping sound has its base effect once, and gets it back after being muffled", async () => {
	const source = { x: 0, y: 0 };
	const { sound } = await play(soundData({ persist: true, source, locationOptions: { baseEffect: { type: "reverb" } } }));
	const effects = () => sound.sound.effects.map((effect) => effect.type);
	await wait(250);
	assert.ok(sound.sound.plays.length >= 2);
	assert.deepEqual(effects(), ["reverb"]);
	muffled = true;
	bumpSoundGeometryEpoch();
	await wait(250);
	assert.deepEqual(effects(), ["lowpass"]);
	muffled = false;
	bumpSoundGeometryEpoch();
	await wait(30);
	assert.deepEqual(effects(), ["reverb"]);
	sound.tearDown();
});

test("a placed sound reaches 5 grid squares unless it has a radius", async () => {
	const source = { x: 0, y: 0 };
	const { distancePixels } = canvas.dimensions;
	const { sound } = await play(soundData({ persist: true, source }));
	await wait(20);
	assert.equal(sound.soundSource.radius, distancePixels * canvas.grid.distance * 5);
	sound.tearDown();
	const { sound: small } = await play(soundData({ persist: true, source, locationOptions: { radius: 10 } }));
	await wait(20);
	assert.equal(small.soundSource.radius, distancePixels * 10);
	small.tearDown();
});

test("a placed sound nobody can hear yet plays silently and ends on time", async () => {
	const { getListenerPositions } = canvas.sounds;
	canvas.sounds.getListenerPositions = () => [];
	try {
		const { sound } = await play(soundData({ source: { x: 0, y: 0 } }));
		await wait(20);
		assert.equal(sound.sound.plays.length, 1);
		assert.equal(sound.sound.volume, 0);
		canvas.sounds.getListenerPositions = getListenerPositions;
		await wait(30);
		near(sound.sound.volume, 0.4, 0.001, "volume once someone is in range");
		await wait(120);
		assert.equal(sound.state, SOUND_STATES.ENDED);
	} finally {
		canvas.sounds.getListenerPositions = getListenerPositions;
	}
});
