import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { sequencer, stubs } from "./helpers/load.mjs";
import { clearRunning } from "./helpers/world.mjs";

const { CONSTANTS: { STATUS }, Database, Preloader, SequenceManager, Sequence, SoundManager } = sequencer;
const { emitted, hookCalls, outcome, settings, wait } = stubs;

const errors = [];
console.error = (...args) => errors.push(args);
console.warn = () => {};
globalThis.Macro = class { ownership = {}; constructor(data) { this.data = data; } async execute() { this.data.ran(); } };

const newSequence = () => new Sequence({ quietError: true });
const ended = () => hookCalls.filter(([name]) => name === "endedSequencerSequence");

beforeEach(() => {
	clearRunning();
	errors.length = hookCalls.length = 0;
	delete settings["permissions-sound-create"];
});

test("a section that can't play doesn't stall the sequence", async () => {
	let after = false;
	const sequence = newSequence();
	sequence.effect().file("a.webm").waitUntilFinished().thenDo(() => { after = true; });
	assert.equal(await outcome(sequence.play()), "settled");
	assert.ok(after);
	assert.equal(errors.length, 1);
	assert.match(errors[0][1].message, /Could not determine where to play/);
	assert.equal(sequence.status, STATUS.COMPLETE);
});

test("the error of a section nobody waits for is reported", async () => {
	const sequence = newSequence();
	sequence.effect().file("a.webm");
	assert.equal(await outcome(sequence.play()), "settled");
	await wait(20);
	assert.equal(errors.length, 1);
});

test("a failing function rejects play(), but the sequence is cleaned up", async () => {
	let after = false;
	const sequence = newSequence();
	sequence.thenDo(async () => { throw new Error("boom"); }).thenDo(() => { after = true; });
	assert.equal(await outcome(sequence.play()), "rejected: boom");
	assert.equal(after, false);
	assert.equal(ended().length, 1);
	assert.equal(ended()[0][1].id, sequence.id);
	SequenceManager.RunningSequences.clearFinishedSequences();
	assert.equal(SequenceManager.RunningSequences.values().length, 0);
});

test("a sequence can be played again", async () => {
	let runs = 0;
	let fail = true;
	const sequence = newSequence();
	sequence.thenDo(async () => { runs++; if (fail) throw new Error("boom"); });
	assert.equal(await outcome(sequence.play()), "rejected: boom");
	fail = false;
	assert.equal(await outcome(sequence.play()), "settled");
	assert.equal(runs, 2);
	assert.equal(sequence.status, STATUS.COMPLETE);
});

test("aborting stops repeats and everything after them", async () => {
	let runs = 0;
	let conditions = 0;
	const sequence = newSequence();
	sequence.sound("a.ogg").repeats(20, 20).waitUntilFinished()
		.sound("b.ogg").playIf(() => { conditions++; return true; });
	sequence.sections[0].preRun = async () => {};
	sequence.sections[0].run = async () => { runs++; };
	const playing = sequence.play();
	await wait(70);
	sequence._abort();
	assert.equal(await outcome(playing), "settled");
	assert.ok(runs > 0 && runs < 8, `ran ${runs} times`);
	assert.equal(conditions, 0);
	assert.equal(sequence.status, STATUS.ABORTED);
});

test("a compendium macro runs each time", async () => {
	let runs = 0;
	const compendium = { getIndex: async () => [{ _id: "m", name: "Boom" }], getDocument: async () => ({ execute: async () => { runs++; } }) };
	game.packs.set("module.macros", compendium);
	const sequence = newSequence();
	sequence.macro("Compendium.module.macros.Boom");
	await sequence.play();
	await sequence.play();
	assert.equal(runs, 2);
});

test("preloading finds every file a section could play", async () => {
	Database.registerEntries("mod", { fire: ["a.webm", "b.webm"] });
	const requested = [];
	const preload = Preloader.preload;
	Preloader.preload = async (files) => { requested.push(...files); };
	const sequence = newSequence();
	sequence.sound(["one.ogg", "two.ogg"]).baseFolder("sounds").sound({ "05ft": "near.ogg", "30ft": "far.ogg" }).sound("mod.fire");
	for (const section of sequence.sections) section.run = async () => {};
	await sequence.play({ preload: true, local: true });
	Preloader.preload = preload;
	assert.deepEqual(requested, ["sounds/one.ogg", "sounds/two.ogg", "near.ogg", "far.ogg", "mod.fire"]);
});

test("conditions are decided before a sequence is sent to other clients", async () => {
	const sequence = newSequence();
	sequence.wait(5).sound("a.ogg").playIf(() => false).sound("b.ogg");
	const data = await sequence.toJSON();
	assert.deepEqual(data.sections.map((section) => section.type), ["wait", "sound"]);
	assert.equal(data.sections[1].sectionData.file, "b.ogg");
});

test("repeats of a received sequence are separate, with the same ids everywhere", async () => {
	const data = await newSequence().sound("a.ogg").repeats(3).toJSON();
	const receive = async () => {
		const played = [];
		const play = SoundManager.play;
		SoundManager.play = async (sound) => { played.push(sound); return 0; };
		await new Sequence().fromJSON(structuredClone(data)).play({ local: true });
		await wait(30);
		SoundManager.play = play;
		return played;
	};
	const [first, second] = [await receive(), await receive()];
	assert.equal(new Set(first.map((sound) => sound._id)).size, 3);
	assert.equal(new Set(first).size, 3);
	assert.equal(first[0]._id, data.sections[0].sectionData._id);
	assert.deepEqual(first.map((sound) => sound._id), second.map((sound) => sound._id));
});

test("random mirroring is decided again on each play", async () => {
	const section = newSequence().effect().text("x").atLocation({ x: 0, y: 0 }).randomizeMirrorX();
	const random = Math.random;
	Math.random = () => 0.1;
	await section._initialize().catch(() => {});
	assert.equal(section._flipX, true);
	Math.random = () => 0.9;
	await section._initialize().catch(() => {});
	assert.equal(section._flipX, false);
	Math.random = random;
});

test("players without permission can't play sounds", async () => {
	settings["permissions-sound-create"] = 5;
	assert.equal(await SoundManager.play({ _id: "x" }), 0);
	assert.equal(emitted.length, 0);
});
