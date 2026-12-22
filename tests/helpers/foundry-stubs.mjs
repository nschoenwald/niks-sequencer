/**
 * Just enough of Foundry's client globals to load Sequencer's source in Node.
 *
 * Unknown classes and namespaces resolve to empty stub classes, so `extends foundry.x.y.Z` and `instanceof` work.
 * Tests replace what they need (documents, sockets, tickers) with their own small fakes.
 */
const stubCache = {};

export function stub(path) {
	if (stubCache[path]) return stubCache[path];
	return (stubCache[path] = new Proxy(class {}, {
		get(target, key, receiver) {
			if (key in target || typeof key === "symbol" || key === "name" || key === "length") {
				return Reflect.get(target, key, receiver);
			}
			return stub(`${path}.${String(key)}`);
		},
	}));
}

const withStubs = (known, path) =>
	new Proxy(known, { get: (target, key) => (key in target ? target[key] : stub(`${path}.${String(key)}`)) });

const isPlain = (value) => !!value && typeof value === "object" && value.constructor === Object;

export const utils = {
	randomID: () => Array.from({ length: 16 }, () => Math.floor(Math.random() * 36).toString(36)).join(""),
	deepClone: (value) => {
		if (Array.isArray(value)) return value.map(utils.deepClone);
		if (isPlain(value)) {
			return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, utils.deepClone(entry)]));
		}
		return value;
	},
	duplicate: (value) => JSON.parse(JSON.stringify(value)),
	getProperty: (object, key) => key.split(".").reduce((value, part) => value?.[part], object),
	setProperty: (object, key, value) => {
		const parts = key.split(".");
		const last = parts.pop();
		let target = object;
		for (const part of parts) target = target[part] ??= {};
		target[last] = value;
		return true;
	},
	hasProperty: (object, key) => utils.getProperty(object, key) !== undefined,
	mergeObject: (original, other, { inplace = true } = {}) => {
		const target = inplace ? original : utils.deepClone(original);
		for (const [key, value] of Object.entries(other ?? {})) {
			if (isPlain(value) && isPlain(target[key])) utils.mergeObject(target[key], value);
			else target[key] = value;
		}
		return target;
	},
	diffObject: (original, other) =>
		Object.fromEntries(
			Object.entries(other).filter(([key, value]) => JSON.stringify(original[key]) !== JSON.stringify(value))
		),
	isNewerVersion: (a, b) => String(a).localeCompare(String(b), undefined, { numeric: true }) > 0,
	debounce: (callback, delay) => {
		let timeout;
		return (...args) => {
			clearTimeout(timeout);
			timeout = setTimeout(() => callback(...args), delay);
		};
	},
	srcExists: async () => true,
	isEmpty: (value) => !value || !Object.keys(value).length,
	fetchWithTimeout: async () => ({}),
	BitMask: { generateShaderBitMaskConstants: () => ({}) },
};

export class Document {}
export class Actor extends Document {}
export class TokenDocument extends Document {}
export class TileDocument extends Document {}
export class ForcedDeletion {}
export class Ray {
	constructor(A, B) {
		this.A = A;
		this.B = B;
		this.dx = B.x - A.x;
		this.dy = B.y - A.y;
		this.distance = Math.hypot(this.dx, this.dy);
		this.angle = Math.atan2(this.dy, this.dx);
	}
}

globalThis.foundry = withStubs({
	utils,
	abstract: withStubs({ Document }, "abstract"),
	documents: withStubs({ Actor, TokenDocument, TileDocument }, "documents"),
	data: withStubs({ operators: { ForcedDeletion } }, "data"),
	canvas: withStubs({ geometry: withStubs({ Ray }, "canvas.geometry") }, "canvas"),
}, "foundry");

Object.assign(globalThis, { Actor, TokenDocument, TileDocument });
for (const name of [
	"CONFIG", "Tile", "Token", "Macro", "MeasuredTemplate", "MeasuredTemplateDocument", "PlaceableObject",
	"Application", "DrawingDocument", "RegionDocument", "Region", "Drawing",
]) {
	globalThis[name] = stub(name);
}
globalThis.PIXI = withStubs({ SCALE_MODES: { NEAREST: 0, LINEAR: 1 } }, "PIXI");
globalThis.CONST = withStubs({
	FILE_CATEGORIES: { IMAGE: { webp: 1, png: 1 }, VIDEO: { webm: 1 }, AUDIO: { ogg: 1 } },
	DOCUMENT_OWNERSHIP_LEVELS: { OWNER: 3 },
	GRID_SNAPPING_MODES: { CENTER: 1, VERTEX: 2 },
}, "CONST");
globalThis.window = globalThis;
globalThis.document = { createElement: () => ({}), addEventListener() {} };
globalThis.ui = { notifications: { error() {}, warn() {}, info() {} } };

const hooks = new Map();
let nextHookId = 1;
export const hookCalls = [];
globalThis.Hooks = {
	on(name, callback) {
		const id = nextHookId++;
		if (!hooks.has(name)) hooks.set(name, new Map());
		hooks.get(name).set(id, callback);
		return id;
	},
	once(name, callback) {
		return this.on(name, callback);
	},
	off(name, id) {
		hooks.get(name)?.delete(id);
	},
	callAll(name, ...args) {
		hookCalls.push([name, ...args]);
		for (const callback of [...(hooks.get(name)?.values() ?? [])]) callback(...args);
		return true;
	},
	call(name, ...args) {
		return this.callAll(name, ...args);
	},
};

/** Every message sent through `game.socket.emit`, oldest first. */
export const emitted = [];

export const settings = { debug: false };

export const user = { id: "u1", isGM: true, isActiveGM: true, viewedScene: "s1", role: 4, active: true };
export const scenes = new Map([
	["s1", { id: "s1", uuid: "Scene.s1" }],
	["s2", { id: "s2", uuid: "Scene.s2" }],
]);

globalThis.game = {
	user,
	userId: user.id,
	users: { getDesignatedUser: () => game.user, activeGM: user, get: () => user },
	socket: { on() {}, emit: (...message) => emitted.push(message) },
	settings: { get: (_module, key) => settings[key] ?? true },
	i18n: { localize: (key) => key },
	scenes,
	audio: { locked: false },
	journal: new Map(),
	macros: new Map(),
	packs: new Map(),
	system: { id: "dnd5e" },
	modules: new Map(),
	version: "14.371",
	release: { generation: 14 },
};
game.settings.get = (_module, key) => (key.startsWith("permissions-") ? settings[key] ?? 0 : settings[key] ?? true);

/** Callbacks on the canvas ticker; `tickCanvas()` runs one frame. */
let canvasTicker = [];
export const tickCanvas = () => {
	for (const { callback, context } of [...canvasTicker]) callback.call(context);
};
globalThis.canvas = {
	ready: true,
	app: {
		ticker: {
			add: (callback, context) => canvasTicker.push({ callback, context }),
			remove: (callback, context) => {
				canvasTicker = canvasTicker.filter((entry) => entry.callback !== callback || entry.context !== context);
			},
		},
	},
	scene: scenes.get("s1"),
	grid: { size: 100, distance: 5, getSnappedPoint: (point) => ({ x: point.x, y: point.y }) },
	dimensions: { distancePixels: 20 },
};

/** Documents by UUID, looked up by `fromUuidSync` / `fromUuid`. */
export const documents = new Map([["Scene.s1", scenes.get("s1")], ["Scene.s2", scenes.get("s2")]]);
globalThis.fromUuidSync = (uuid) => documents.get(uuid) ?? null;
globalThis.fromUuid = async (uuid) => documents.get(uuid) ?? null;

Math.clamp ??= (value, min, max) => Math.min(Math.max(value, min), max);
Math.normalizeDegrees ??= (degrees) => ((degrees % 360) + 360) % 360;
Array.prototype.deepFlatten ??= function () {
	return this.flat(Infinity);
};

export const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Resolves to "settled", "rejected: ..." or "pending", so a hanging promise fails a test instead of the run. */
export const outcome = (promise, ms = 1500) =>
	Promise.race([
		promise.then(() => "settled", (error) => `rejected: ${error?.message}`),
		wait(ms).then(() => "pending"),
	]);
