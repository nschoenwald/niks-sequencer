import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { sequencer, stubs } from "./helpers/load.mjs";

const { sockets: { sequencerSocket, SOCKET_HANDLERS } } = sequencer;
const { documents, emitted, user } = stubs;

const updates = [];
const add = (documentName, uuid) =>
	documents.set(uuid, { uuid, documentName, update: async (...args) => updates.push(args) });
add("Token", "Scene.s1.Token.t1");
add("Actor", "Actor.a1");

const animate = (uuid, changes, options = {}) =>
	sequencerSocket.executeAsGM(SOCKET_HANDLERS.UPDATE_DOCUMENT, uuid, changes, options);

beforeEach(() => {
	emitted.length = updates.length = 0;
	user.isActiveGM = true;
});

test("a GM who isn't the active GM passes requests on", async () => {
	user.isActiveGM = false;
	await animate("Scene.s1.Token.t1", { x: 1 });
	assert.equal(emitted.length, 1);
	assert.equal(updates.length, 0);
});

test("the active GM animates tokens", async () => {
	await animate("Scene.s1.Token.t1", { x: 1, "texture.tint": "#fff" }, { animate: true, animation: { duration: 5 }, teleport: false });
	assert.deepEqual(updates, [[{ x: 1, "texture.tint": "#fff" }, { animate: true, animation: { duration: 5 }, teleport: false }]]);
});

test("other documents and fields can't be changed through animations", async () => {
	await animate("Actor.a1", { "ownership.default": 3 });
	await animate("Scene.s1.Token.t1", { actorId: "x" });
	assert.equal(updates.length, 0);
	await animate("Scene.s1.Token.t1", { y: 2, name: "x" }, { animate: false, noHook: true });
	assert.deepEqual(updates, [[{ y: 2 }, { animate: false, animation: undefined, teleport: undefined }]]);
});
