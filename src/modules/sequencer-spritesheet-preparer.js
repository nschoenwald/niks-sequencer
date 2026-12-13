import CONSTANTS from "../constants.js";
import { debug, effects_hidden_on_client } from "../lib/lib.js";
import SequencerFileCache from "./sequencer-file-cache.js";

/**
 * Background preparation of spritesheets (Nik's Sequencer).
 *
 * Persistent video effects are turned into compressed GPU spritesheets the first time they play
 * (SequencerFileCache.requestCompiledSpritesheet), which costs a lot of CPU right when the spell is cast, often in
 * combat. This prepares those spritesheets ahead of time, in quiet moments, so the browser cache already holds them:
 *
 * - Which files: the persistent effect files this world has played before (recorded by the active GM in a hidden world
 *   setting), plus files that other modules add through the "sequencer.collectSpritesheetFiles" hook (for example
 *   the animations of the spells on the user's character).
 * - When: per client setting "Off", "Outside combat" (default) or "Always". It waits after a scene loads, while other
 *   effects start playing and while a spritesheet is being made for an effect on screen. When a combat starts on the
 *   viewed scene, the file in progress is stopped at once (its worker is terminated) and tried again later.
 * - How: its own generator with a single worker, so the game stays smooth. The worker only fills the cache (no GPU
 *   transcoding, no textures). Files done are remembered in localStorage with their ETag / size and date, so later
 *   sessions skip them without downloading them.
 *
 * Nothing is prepared on clients that keep looping effects as videos (setting "Convert Looping Effects to
 * Spritesheets" off, for computers with little graphics memory), that don't draw effects (Sequencer's "Enable Effects" off, Photosensitive Mode), or
 * where the browser can't make spritesheets (no https, no VideoDecoder).
 */

/**
 * Background preparation is switched off for now (4.3.2.n7), its code is kept. While this is false nothing is prepared
 * or recorded, the "sequencer.collectSpritesheetFiles" hook isn't called and the setting is hidden (each player's choice
 * stays stored). Set it to true to bring everything back. Nik's Animation Dedupe has its own switch for the files it adds.
 * Converting looping effects when they play (conversionEnabled) doesn't depend on it.
 */
const PREPARATION_ENABLED = false;

const SETTING_CONVERSION = "spritesheet-conversion";
const SETTING_MODE = "spritesheet-preparation";
const SETTING_HISTORY = "spritesheet-preparation-history";
const INDEX_KEY = "sequencer.preparedSpritesheets";
// Bump together with the cache version in lib/spritesheets/ktx2FileCache.js
const INDEX_VERSION = 5;

const MODES = Object.freeze({ OFF: "off", OUTSIDE_COMBAT: "outside-combat", ALWAYS: "always" });

const WAIT = Object.freeze({
	AFTER_CANVAS_READY: 20000,
	AFTER_COMBAT: 30000,
	AFTER_EFFECT: 5000,
	BETWEEN_FILES: 2000,
	POLL: 5000,
	JOB_TIMEOUT: 300000,
	HISTORY_SAVE: 10000,
	COLLECT_TIMEOUT: 15000,
});

/** Most files kept in the world's list; the oldest are dropped */
const HISTORY_LIMIT = 400;

const SpritesheetPreparer = {
	MODES,

	/** @type {Promise<import("../lib/spritesheets/SpritesheetGenerator.js").SpritesheetGenerator | undefined> | null} */
	_generator: null,
	/** @type {Array<{ file: string, priority: number }>} */
	_queue: [],
	/** Files handled this session (prepared, skipped or failed) */
	_done: new Set(),
	_failed: new Set(),
	_current: null,
	_running: false,
	_wasInCombat: false,
	/** @type {boolean | undefined} whether this browser can make spritesheets, once known */
	_supported: undefined,
	_queueBuilt: false,
	_canvasReadyAt: 0,
	_combatEndedAt: 0,
	_lastEffectAt: 0,
	_timer: null,
	/** @type {Map<string, number>} files noted by the GM since the last save */
	_pendingHistory: new Map(),
	_historyTimer: null,

	registerSettings() {
		game.settings.register(CONSTANTS.MODULE_NAME, SETTING_CONVERSION, {
			name: "SEQUENCER.Setting.SpritesheetConversion.Title",
			hint: "SEQUENCER.Setting.SpritesheetConversion.Label",
			scope: "client",
			config: true,
			type: Boolean,
			default: true,
			onChange: () => this._evaluate(),
		});

		game.settings.register(CONSTANTS.MODULE_NAME, SETTING_MODE, {
			name: "SEQUENCER.Setting.SpritesheetPreparation.Title",
			hint: "SEQUENCER.Setting.SpritesheetPreparation.Label",
			scope: "client",
			config: PREPARATION_ENABLED,
			type: String,
			choices: {
				[MODES.OFF]: "SEQUENCER.Setting.SpritesheetPreparation.Off",
				[MODES.OUTSIDE_COMBAT]: "SEQUENCER.Setting.SpritesheetPreparation.OutsideCombat",
				[MODES.ALWAYS]: "SEQUENCER.Setting.SpritesheetPreparation.Always",
			},
			default: MODES.OUTSIDE_COMBAT,
			onChange: () => this._evaluate(),
		});

		game.settings.register(CONSTANTS.MODULE_NAME, SETTING_HISTORY, {
			scope: "world",
			config: false,
			type: Object,
			default: {},
			onChange: () => {
				this._queueBuilt = false;
			},
		});
	},

	/** Called once on ready. */
	setup() {
		if (!PREPARATION_ENABLED) return;
		Hooks.on("canvasReady", () => {
			this._canvasReadyAt = Date.now();
			this._queueBuilt = false;
			this._evaluate();
		});
		Hooks.on("canvasTearDown", () => this._stop("scene change"));
		Hooks.on("combatStart", () => this._evaluate());
		Hooks.on("updateCombat", () => this._onCombatChange());
		Hooks.on("deleteCombat", () => this._onCombatChange());
		Hooks.on("createSequencerEffect", (effect) => {
			// Persistent effects replay on every scene load; only new, short effects mean something is happening.
			if (!effect?.data?.persist) this._lastEffectAt = Date.now();
		});
		if (canvas.ready) this._canvasReadyAt = Date.now();
		this._timer = setInterval(() => this._evaluate(), WAIT.POLL);
	},

	/* -------------------------------------------- */
	/*  Public API                                  */
	/* -------------------------------------------- */

	/**
	 * What the preparation is doing on this client.
	 * @returns {{ mode: string, supported: boolean | null, running: boolean, current: string | null, queued: number, done: number, failed: string[], blockedBy: string | null }}
	 */
	status() {
		return {
			mode: this._mode(),
			supported: this._supported ?? null,
			running: this._running,
			current: this._current,
			queued: this._queue.length,
			done: this._done.size,
			failed: [...this._failed],
			blockedBy: this._blockedBy(),
			// Unused spritesheets kept in RAM for the next effect with the same file
			warm: {
				files: SequencerFileCache._warmSpritesheets.size,
				megabytes: Math.round(SequencerFileCache._warmSpritesheetBytes / 104857.6) / 10,
			},
		};
	},

	/**
	 * The files of the world's list, newest first. GM only for changes; readable by everyone.
	 * @returns {string[]}
	 */
	history() {
		const history = game.settings.get(CONSTANTS.MODULE_NAME, SETTING_HISTORY) ?? {};
		return Object.entries(history)
			.sort((a, b) => b[1] - a[1])
			.map(([file]) => file);
	},

	/** Empties the world's list (GM). */
	async clearHistory() {
		if (!game.user.isGM) return;
		this._pendingHistory.clear();
		await game.settings.set(CONSTANTS.MODULE_NAME, SETTING_HISTORY, {});
	},

	/** Forgets which files this browser prepared, so they are checked again (the cache itself is kept). */
	resetIndex() {
		localStorage.removeItem(INDEX_KEY);
		this._done.clear();
		this._failed.clear();
		this._queueBuilt = false;
	},

	/**
	 * Called by SequencerFileCache when a spritesheet is requested for an effect on screen. The active GM records the
	 * file in the world's list so that every client prepares it in future.
	 * @param {string} file
	 */
	noteUsed(file) {
		if (!PREPARATION_ENABLED) return;
		if (!file || !game.users?.activeGM?.isSelf) return;
		this._pendingHistory.set(file, Date.now());
		if (this._historyTimer) return;
		this._historyTimer = setTimeout(() => this._saveHistory(), WAIT.HISTORY_SAVE);
	},

	/**
	 * Whether this client turns looping video effects into spritesheets. Not when the client setting is off (keeps
	 * them as videos: more CPU for decoding, but only the current frame in GPU memory instead of all frames), and not
	 * when this client doesn't draw effects at all (Sequencer's "Enable Effects" off, Photosensitive Mode): the effects
	 * still run there, invisibly, and a spritesheet would only cost CPU and graphics memory.
	 * @returns {boolean}
	 */
	conversionEnabled() {
		if (this._effectsHidden()) return false;
		try {
			return game.settings.get(CONSTANTS.MODULE_NAME, SETTING_CONVERSION) !== false;
		} catch {
			return true;
		}
	},

	/* -------------------------------------------- */
	/*  Scheduling                                  */
	/* -------------------------------------------- */

	_mode() {
		if (!PREPARATION_ENABLED) return MODES.OFF;
		try {
			return game.settings.get(CONSTANTS.MODULE_NAME, SETTING_MODE);
		} catch {
			return MODES.OFF;
		}
	},

	_inCombat() {
		return !!game.combat?.started;
	},

	_effectsHidden() {
		return effects_hidden_on_client();
	},

	/**
	 * Why preparation can't run right now, or null if it can.
	 * @returns {string | null}
	 */
	_blockedBy() {
		const mode = this._mode();
		if (mode === MODES.OFF) return "off";
		if (this._effectsHidden()) return "effects hidden";
		if (!this.conversionEnabled()) return "conversion off";
		if (this._supported === false) return "unsupported";
		if (!canvas.ready) return "no scene";
		const now = Date.now();
		if (now - this._canvasReadyAt < WAIT.AFTER_CANVAS_READY) return "scene just loaded";
		if (mode === MODES.OUTSIDE_COMBAT) {
			if (this._inCombat()) return "combat";
			if (now - this._combatEndedAt < WAIT.AFTER_COMBAT) return "combat just ended";
		}
		if (SequencerFileCache._activeSpritesheetJobs > 0) return "spritesheet for an effect on screen";
		if (now - this._lastEffectAt < WAIT.AFTER_EFFECT) return "effects playing";
		return null;
	},

	_onCombatChange() {
		this._evaluate();
	},

	/** Checks whether to start, keep going or stop. Cheap; runs on hooks and every few seconds. */
	_evaluate() {
		const inCombat = this._inCombat();
		if (this._wasInCombat && !inCombat) this._combatEndedAt = Date.now();
		this._wasInCombat = inCombat;

		const blocked = this._blockedBy();
		// A combat or a setting change stops the file in progress at once; everything else waits for it to finish.
		if (["off", "conversion off", "combat", "effects hidden"].includes(blocked)) {
			this._stop(blocked);
			return;
		}
		if (blocked || this._running) return;
		this._run();
	},

	/**
	 * Terminates the worker, also in the middle of a file. The file is tried again later.
	 * @param {string} reason
	 */
	_stop(reason) {
		if (!this._generator) return;
		const generator = this._generator;
		this._generator = null;
		generator.then((g) => g?.terminate()).catch(() => {});
		if (this._running) debug(`Spritesheet preparation | stopped (${reason})`);
	},

	_getGenerator() {
		if (!this._generator) {
			this._generator = import("../lib/spritesheets/SpritesheetGenerator.js")
				.then((m) => m.SpritesheetGenerator.create({ workerCount: 1 }))
				.catch((err) => {
					console.warn("Sequencer | Spritesheet preparation unavailable", err);
					return undefined;
				});
		}
		return this._generator;
	},

	async _run() {
		this._running = true;
		try {
			if (!this._queueBuilt) {
				await this._buildQueue();
			}
			while (this._queue.length && !this._blockedBy()) {
				const { file } = this._queue.shift();
				if (this._done.has(file)) continue;
				const outcome = await this._prepareFile(file);
				if (outcome === "retry") {
					this._queue.unshift({ file, priority: Infinity });
					break;
				}
				this._done.add(file);
				if (outcome === "failed") this._failed.add(file);
				if (outcome === "unsupported") break;
				// Checking a file that is already prepared costs almost nothing; only pause after real work.
				if (outcome !== "skipped") await new Promise((resolve) => setTimeout(resolve, WAIT.BETWEEN_FILES));
			}
			if (!this._queue.length && this._queueBuilt) {
				// Everything known is done: let the worker go until something new comes up.
				this._stop("queue empty");
			}
		} catch (err) {
			console.warn("Sequencer | Spritesheet preparation failed", err);
		} finally {
			this._current = null;
			this._running = false;
		}
	},

	/**
	 * @param {string} file
	 * @returns {Promise<"prepared" | "skipped" | "failed" | "retry" | "unsupported">}
	 */
	async _prepareFile(file) {
		this._current = file;
		const generatorPromise = this._getGenerator();
		const generator = await generatorPromise;
		if (!generator) {
			this._supported = false;
			this._queue = [];
			return "unsupported";
		}
		this._supported = true;

		const signature = await fileSignature(file);
		if (!signature) return "failed"; // missing file
		const index = readIndex();
		if (index[file] === `fail:${signature}`) return "skipped";
		if (index[file] === `ok:${signature}` && (await generator.isCached(file))) return "skipped";
		if (this._blockedBy() || this._generator !== generatorPromise) return "retry";

		let buffer;
		try {
			const response = await fetch(file, { mode: "cors", credentials: "same-origin" });
			if (!response.ok) return "failed";
			buffer = await response.arrayBuffer();
		} catch {
			return "failed";
		}
		if (this._blockedBy() || this._generator !== generatorPromise) return "retry";

		const started = Date.now();
		let timeout;
		const timedOut = new Promise((resolve) => {
			timeout = setTimeout(() => resolve({ prepared: false, message: "timeout" }), WAIT.JOB_TIMEOUT);
		});
		const result = await Promise.race([generator.prepareFromBuffer({ buffer, id: file }), timedOut]);
		clearTimeout(timeout);

		if (result.prepared) {
			writeIndex(file, `ok:${signature}`);
			debug(
				`Spritesheet preparation | ${file} ${result.cached ? "was already cached" : "prepared"} in ${Math.round((Date.now() - started) / 100) / 10}s (scale ${result.scale})`
			);
			return "prepared";
		}
		if (result.message === generator.constructor.STOPPED) return "retry";
		if (result.message === "timeout") {
			// A worker that crashed or ran out of memory never answers.
			this._stop("timeout");
		}
		writeIndex(file, `fail:${signature}`);
		debug(`Spritesheet preparation | ${file} can't be prepared: ${result.message}`);
		return "failed";
	},

	/**
	 * Collects the files to prepare: the world's list plus what other modules add, highest priority first.
	 */
	async _buildQueue() {
		/** @type {Map<string, number>} */
		const files = new Map();
		const add = (pathOrDbPath, priority = 0) => {
			for (const file of resolveFiles(pathOrDbPath)) {
				if (!files.has(file) || files.get(file) < priority) files.set(file, priority);
			}
		};
		const waits = [];
		const collector = {
			/**
			 * @param {string} pathOrDbPath   A .webm file path or a Sequencer database path
			 * @param {number} [priority]      Higher is prepared first. The world's list uses 0.
			 */
			add,
			/** @param {Promise<unknown>} promise   Lets an async provider finish adding before the queue is built */
			wait: (promise) => waits.push(Promise.resolve(promise).catch((err) => console.warn("Sequencer |", err))),
		};

		this.history().forEach((file, i, all) => add(file, -i / Math.max(all.length, 1)));
		Hooks.callAll("sequencer.collectSpritesheetFiles", collector);
		if (waits.length) {
			await Promise.race([
				Promise.allSettled(waits),
				new Promise((resolve) => setTimeout(resolve, WAIT.COLLECT_TIMEOUT)),
			]);
		}

		this._queue = [...files.entries()]
			.filter(([file]) => !this._done.has(file))
			.sort((a, b) => b[1] - a[1])
			.map(([file, priority]) => ({ file, priority }));
		this._queueBuilt = true;
		debug(`Spritesheet preparation | ${this._queue.length} files to check`);
	},

	async _saveHistory() {
		this._historyTimer = null;
		if (!this._pendingHistory.size || !game.users?.activeGM?.isSelf) return;
		const history = { ...(game.settings.get(CONSTANTS.MODULE_NAME, SETTING_HISTORY) ?? {}) };
		let changed = false;
		for (const [file, time] of this._pendingHistory) {
			// Only re-save a known file once a day, so playing it doesn't write the setting every time.
			if (history[file] && time - history[file] < 86400000) continue;
			history[file] = time;
			changed = true;
		}
		this._pendingHistory.clear();
		if (!changed) return;
		const entries = Object.entries(history).sort((a, b) => b[1] - a[1]).slice(0, HISTORY_LIMIT);
		await game.settings.set(CONSTANTS.MODULE_NAME, SETTING_HISTORY, Object.fromEntries(entries));
	},
};

/**
 * The .webm files behind a file path or database path. Spritesheets are only made from WebM videos.
 * @param {string} pathOrDbPath
 * @returns {string[]}
 */
function resolveFiles(pathOrDbPath) {
	if (typeof pathOrDbPath !== "string" || !pathOrDbPath.trim()) return [];
	const path = pathOrDbPath.trim();
	if (path.toLowerCase().endsWith(".webm")) return [path];
	const database = window.Sequencer?.Database;
	if (!database?.entryExists(path)) return [];
	const files = database.getAllFileEntries(path);
	return Array.isArray(files) ? files.filter((f) => typeof f === "string" && f.toLowerCase().endsWith(".webm")) : [];
}

/**
 * Identifies the file's current version without downloading it.
 * @param {string} file
 * @returns {Promise<string | null>} null if the file doesn't exist
 */
async function fileSignature(file) {
	try {
		const response = await fetch(file, { method: "HEAD", mode: "cors", credentials: "same-origin" });
		if (!response.ok) return null;
		const etag = response.headers.get("etag");
		if (etag) return etag;
		return `${response.headers.get("content-length") ?? "?"}|${response.headers.get("last-modified") ?? "?"}`;
	} catch {
		return null;
	}
}

/** @returns {Record<string, string>} file -> "ok:<signature>" or "fail:<signature>" */
function readIndex() {
	try {
		const data = JSON.parse(localStorage.getItem(INDEX_KEY) ?? "null");
		return data?.version === INDEX_VERSION ? (data.files ?? {}) : {};
	} catch {
		return {};
	}
}

function writeIndex(file, value) {
	const files = readIndex();
	files[file] = value;
	try {
		localStorage.setItem(INDEX_KEY, JSON.stringify({ version: INDEX_VERSION, files }));
	} catch {
		// Storage full or blocked: files are checked again next session.
	}
}

export default SpritesheetPreparer;
