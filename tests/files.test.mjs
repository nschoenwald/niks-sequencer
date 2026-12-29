import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { sequencer, stubs } from "./helpers/load.mjs";

const { FileCache, Preloader, SpritesheetPreparer } = sequencer;
const { wait } = stubs;
console.error = console.warn = () => {};
SpritesheetPreparer.conversionEnabled = () => true;
SpritesheetPreparer.noteUsed = () => {};

stubs.settings.photosensitiveMode = false;

let requests = 0;
let running = 0;
let mostAtOnce = 0;
let response;
globalThis.fetch = async () => {
	requests++;
	mostAtOnce = Math.max(mostAtOnce, ++running);
	await wait(5);
	running--;
	return response;
};
const video = { ok: true, blob: async () => ({ type: "video/webm", size: 10, arrayBuffer: async () => new ArrayBuffer(1) }) };

beforeEach(() => {
	requests = mostAtOnce = 0;
	response = video;
	FileCache._videos.clear();
	FileCache._totalCacheSize = 0;
	FileCache._generateSpritesheetJobs.clear();
});

test("a video needed twice at the same time is downloaded and counted once", async () => {
	const [a, b] = await Promise.all([FileCache.loadVideo("a.webm"), FileCache.loadVideo("a.webm")]);
	assert.equal(a, b);
	assert.equal(requests, 1);
	assert.equal(FileCache._totalCacheSize, 10);
});

test("an error page isn't kept as a video", async () => {
	response = { ...video, ok: false, status: 404 };
	assert.equal(await FileCache.loadVideo("b.webm"), false);
	response = video;
	assert.ok(await FileCache.loadVideo("b.webm"));
});

test("preloading loads a few files at a time", async () => {
	const files = Array.from({ length: 30 }, (_, i) => `${i}.webm`);
	assert.equal(await Preloader._preloadLocal(files, false), 0);
	assert.equal(requests, 30);
	assert.equal(mostAtOnce, 8);
	response = { ...video, ok: false };
	assert.equal(await Preloader._preloadLocal(["x.webm", "y.webm"], false), 2);
});

const newSheet = () => ({ baseTexture: { width: 1, height: 1, dispose() {}, destroy() {}, resource: { _levelBuffers: [{ levelBuffer: { byteLength: 5 } }] } } });

test("a spritesheet whose video can't be loaded is tried again next time", async () => {
	FileCache._spritesheetGenerator = { spritesheetFromBuffer: async () => ({ spritesheet: newSheet(), scale: 1 }) };
	response = { ...video, ok: false };
	assert.equal(await FileCache.requestCompiledSpritesheet("c.webm", { minimumScale: 1 }), undefined);
	assert.equal(FileCache._activeSpritesheetJobs, 0);
	response = video;
	assert.ok(await FileCache.requestCompiledSpritesheet("c.webm", { minimumScale: 1 }));
});

test("a spritesheet that is too small for everyone isn't kept in GPU memory", async () => {
	FileCache._spritesheetGenerator = { spritesheetFromBuffer: async () => ({ spritesheet: newSheet(), scale: 0.5 }) };
	assert.equal(await FileCache.requestCompiledSpritesheet("d.webm", { minimumScale: 1 }), undefined);
	await wait(5);
	assert.equal(FileCache._generateSpritesheetJobs.has("d.webm"), false);
	assert.ok(FileCache._warmSpritesheets.has("d.webm"));
	const [small, large] = await Promise.all([0.5, 1].map((minimumScale) =>
		FileCache.requestCompiledSpritesheet("e.webm", { minimumScale })));
	await wait(5);
	assert.ok(small && !large);
	assert.ok(FileCache._generateSpritesheetJobs.has("e.webm"), "in use, so it stays");
});

test("a spritesheet stays loaded while a second effect is still waiting for it", async () => {
	FileCache._spritesheetGenerator = { spritesheetFromBuffer: async () => ({ spritesheet: newSheet(), scale: 1 }) };
	const first = FileCache.requestCompiledSpritesheet("f.webm", { minimumScale: 1 })
		.then(() => FileCache.unloadSpritesheet("f.webm"));
	const sheet = await FileCache.requestCompiledSpritesheet("f.webm", { minimumScale: 1 });
	await first;
	assert.equal(FileCache._spritesheets.get("f.webm")?.[0], sheet);
	assert.equal(FileCache._spritesheets.get("f.webm")[1], 1);
	FileCache.unloadSpritesheet("f.webm");
	assert.equal(FileCache._spritesheets.has("f.webm"), false);
});
