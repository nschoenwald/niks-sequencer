import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { sequencer } from "./helpers/load.mjs";

const { Database } = sequencer;
let warnings = [];
console.warn = (...args) => warnings.push(args.join(" "));

const paths = (entries) => [entries].flat().map((entry) => entry.dbPath);

Database.registerEntries("colors", {
	shell: { blue: ["blue.webm"], blue02: ["blue02.webm"], "blue-dark": ["bluedark.webm"], bluepink: ["bluepink.webm"] },
	smoke: { ring: { grey: "ring.webm" }, ring_double: { grey: "ringdouble.webm" } },
	arrow: { red: { "15ft": ["red15.webm"], "30ft": ["red30.webm"] }, red02: { "15ft": ["red0215.webm"] } },
	attack1: "attack1.webm",
	attack2: "attack2.webm",
});

beforeEach(() => {
	warnings = [];
});

test("a path only finds entries of its own segment, not of longer names", () => {
	assert.deepEqual(paths(Database.getEntry("colors.shell.blue")), ["colors.shell.blue.0"]);
	assert.deepEqual(paths(Database.getEntry("colors.smoke.ring")), ["colors.smoke.ring.grey"]);
	assert.deepEqual(Database.getAllFileEntries("colors.shell.blue"), ["blue.webm"]);
	assert.deepEqual(warnings, []);
});

test("distances still resolve", () => {
	assert.deepEqual(paths(Database.getEntry("colors.arrow.red")), ["colors.arrow.red"]);
	assert.deepEqual(paths(Database.getEntry("colors.arrow.red.15ft")), ["colors.arrow.red"]);
	assert.equal(Database.entryExists("colors.arrow.red.30ft"), true);
});

test("a partial last segment still works when nothing else matches, with a warning", () => {
	assert.deepEqual(paths(Database.getEntry("colors.attack")), ["colors.attack1", "colors.attack2"]);
	assert.ok(warnings.some((warning) => warning.includes("partial segment prefix")));
	assert.equal(Database.entryExists("colors.nothing"), false);
	assert.equal(Database.getEntry("colors.nothing", { softFail: true }), false);
});
