/** @import { CompressedSpritesheet, SpritesheetMessageFromWorker } from './decodeWorker' */
import DecodeWorker from "./decodeWorker.js?worker";
const BASIS_TO_PIXI_FORMAT = {
	ASTC: PIXI.INTERNAL_FORMATS.COMPRESSED_RGBA_ASTC_4x4_KHR,
	BC7: PIXI.INTERNAL_FORMATS.COMPRESSED_RGBA_BPTC_UNORM_EXT,
	BC3: PIXI.INTERNAL_FORMATS.COMPRESSED_RGBA_S3TC_DXT5_EXT,
};

export class SpritesheetGenerator {
	/** @type {Record<string, Worker>} */
	#workers = {};
	/** @type {WorkerId[]} */
	#freeWorkers = [];
	/** @type {Map<JobId, (message: SpritesheetMessageFromWorker) => void>} */
	#jobMessageCallbacks = new Map();
	/** @type {WorkerId[]} */
	#workerFreeCallbacks = [];
	/** Set by terminate(): the workers are gone and every job is answered with STOPPED. */
	#terminated = false;
	#nextJobNumber = 0;

	/** Cancel message of jobs ended by terminate() */
	static STOPPED = "Stopped";

	/**
	 * @static
	 * @param {{ workerCount?: number }} [options]   workerCount: fixed number of workers (default: half the free cores)
	 * @return {SpritesheetGenerator | undefined}
	 */
	static create(options = {}) {
		if (!window.isSecureContext) {
			console.warn(
				"Cannot initialize Spritesheet Generator. Secure Context Required. Serve Foundry VTT over a https connection to enable Spritesheet Generator"
			);
			return undefined;
		}
		if (VideoDecoder == null || typeof VideoDecoder !== "function") {
			console.warn(
				"Cannot initialize Spritesheet Generator. Required VideoDecoder API is not implemented by your browser. All current version of Firefox, Chrome, Edge and Safari support this API. Please make sure your browser is up to date."
			);
			return undefined;
		}
		return new SpritesheetGenerator(options);
	}

	/**
	 * @param {{ workerCount?: number }} [options]
	 */
	constructor({ workerCount } = {}) {
		workerCount = Math.max(workerCount ?? Math.floor((navigator.hardwareConcurrency - 2) / 2), 1);
		for (let i = 0; i < workerCount; i++) {
			const workerId = String(i);
			const worker = new DecodeWorker();
			this.#workers[workerId] = worker;
			this.#freeWorkers.push(workerId);
			worker.onmessage = this.#getMessageHandler(workerId);
		}
	}
	/**
	 * @param {string} id
	 * @returns {(message: MessageEvent<SpritesheetMessageFromWorker>) => void}
	 */
	#getMessageHandler(id) {
		return (message) => {
			// remove the handler after message is received. There's only ever one of two
			// messages. Eithere success or error data
			const jobId = message.data.id;
			const callback = this.#jobMessageCallbacks.get(jobId);
			this.#jobMessageCallbacks.delete(jobId);
			callback?.(message.data);
			this.#markWorkerFree(id);
		};
	}
	/**
	 * @param {string} id
	 * @returns {void}
	 */
	#markWorkerFree(id) {
		const firstCallback = this.#workerFreeCallbacks.shift();
		if (firstCallback) {
			firstCallback?.(id);
		} else {
			this.#freeWorkers.push(id);
		}
	}
	/**
	 * @returns {Promise<Worker>}
	 */
	async #getWorker() {
		if (this.#terminated) {
			return null;
		}
		let workerId = this.#freeWorkers.pop();
		if (!workerId) {
			workerId = await new Promise((resolve) => {
				const workerFreeCallback = (id) => {
					resolve(id);
				};
				this.#workerFreeCallbacks.push(workerFreeCallback);
			});
		}
		return workerId == null ? null : this.#workers[workerId];
	}

	/**
	 * Stops all workers at once, also in the middle of a job. Pending jobs resolve as cancelled with
	 * SpritesheetGenerator.STOPPED. The generator can't be used afterwards.
	 */
	terminate() {
		if (this.#terminated) {
			return;
		}
		this.#terminated = true;
		for (const worker of Object.values(this.#workers)) {
			worker.terminate();
		}
		this.#workers = {};
		this.#freeWorkers = [];
		const callbacks = [...this.#jobMessageCallbacks.entries()];
		this.#jobMessageCallbacks.clear();
		for (const [id, callback] of callbacks) {
			callback({ id, type: "Cancel", payload: { message: SpritesheetGenerator.STOPPED } });
		}
		for (const waiting of this.#workerFreeCallbacks.splice(0)) {
			waiting(null);
		}
	}

	get terminated() {
		return this.#terminated;
	}

	/**
	 * Sends one message to a free worker and waits for its answer.
	 * @param {string} jobId
	 * @param {object} message
	 * @param {Transferable[]} [transfer]
	 * @returns {Promise<SpritesheetMessageFromWorker>}
	 */
	async #send(jobId, message, transfer = []) {
		const worker = await this.#getWorker();
		if (!worker) {
			return { id: jobId, type: "Cancel", payload: { message: SpritesheetGenerator.STOPPED } };
		}
		const finishedPromise = new Promise((resolve) => {
			this.#jobMessageCallbacks.set(jobId, (answer) => resolve(answer));
		});
		worker.postMessage({ id: jobId, ...message }, { transfer });
		return finishedPromise;
	}

	/**
	 * Background preparation: decodes, packs and encodes the video into the browser cache, without creating a
	 * texture. A file that is already cached only costs reading its cache entry.
	 * @param {{ buffer: ArrayBuffer; id: string }} params   id: the file path, as effects request it
	 * @returns {Promise<{ prepared: boolean; cached?: boolean; scale?: number; message?: string }>}
	 */
	async prepareFromBuffer({ buffer, id }) {
		const result = await this.#send(
			`prepare-${this.#nextJobNumber++}`,
			{ type: "CreateSpritesheet", payload: { buffer, minimumScale: 0, file: id, prepareOnly: true } },
			[buffer.buffer ?? buffer]
		);
		if (result.type === "Prepared") {
			return { prepared: true, cached: result.payload.cached, scale: result.payload.scale };
		}
		return { prepared: false, message: result.type === "Cancel" ? result.payload.message : "Unexpected answer" };
	}

	/**
	 * Whether the cache holds a spritesheet for this file (not checked against the file's current content).
	 * @param {string} id   the file path
	 * @returns {Promise<boolean>}
	 */
	async isCached(id) {
		const result = await this.#send(`check-${this.#nextJobNumber++}`, { type: "HasCachedSpritesheet", payload: { file: id } });
		return result.type === "CacheChecked" && !!result.payload.cached;
	}
	/**
	 * @param {string} id
	 * @param {ArrayBuffer} buffer
	 * @param {number} minimumScale
	 * @returns {Promise<SpritesheetMessageFromWorker>}
	 */
	async #postJob(id, buffer, minimumScale, cacheOnly = false) {
		return this.#send(id, { type: "CreateSpritesheet", payload: { buffer, minimumScale, cacheOnly } }, [buffer.buffer ?? buffer]);
	}
	/**
	 * @param {string} url
	 * @param {number} minimumScale
	 * @returns {Promise<PIXI.Spritesheet>}
	 */
	async spritesheetFromUrl(url, minimumScale) {
		const response = await fetch(url);
		const buffer = await response.arrayBuffer();
		return this.spritesheetFromBuffer({ buffer, id: url, minimumScale });
	}
	/**
	 * @param {{ buffer: ArrayBuffer; id: string, minimumScale: number, cacheOnly?: boolean }}
	 *   cacheOnly: only use a spritesheet that is already in the browser cache; throws "Not prepared" otherwise
	 * @returns {Promise<PIXI.Spritesheet>}
	 */
	async spritesheetFromBuffer({ buffer, id, minimumScale, cacheOnly = false }) {
		const result = await this.#postJob(id, buffer, minimumScale, cacheOnly);
		if (result.type === "Cancel") {
			throw result.payload.message;
		}
		return this.#createSpritesheet({ id, sheet: result.payload.sheet });
	}
	/**
	 * @param {{ id: string; sheet: CompressedSpritesheet }}
	 * @returns {Promise<PIXI.Spritesheet>}
	 */
	async #createSpritesheet({ id, sheet }) {
		const firstLevel = sheet.levelData[0];
		const resource = new PIXI.CompressedTextureResource(null, {
			format: BASIS_TO_PIXI_FORMAT[sheet.format],
			width: firstLevel.width,
			height: firstLevel.height,
			levels: sheet.levelData.length,
			levelBuffers: sheet.levelData.map((level, idx) => ({
				levelID: idx,
				levelWidth: level.width,
				levelHeight: level.height,
				levelBuffer: level.data,
			})),
		});
		const texture = new PIXI.BaseTexture(resource, {
			alphaMode: PIXI.ALPHA_MODES.PREMULTIPLIED_ALPHA,
			mipmap: PIXI.MIPMAP_MODES.OFF,
			scaleMode: PIXI.SCALE_MODES.LINEAR,
			width: firstLevel.width,
			height: firstLevel.height,
			wrapMode: PIXI.WRAP_MODES.CLAMP,
			format: PIXI.FORMATS.RGBA,
			type: PIXI.TYPES.UNSIGNED_BYTE,
			target: PIXI.TARGETS.TEXTURE_2D,
			pixiIdPrefix: id,
		});
		const numberPadding = Math.floor(Math.log10(sheet.sprites.length)) + 1;
		const frames = Object.fromEntries(
			sheet.sprites.map((sprite, idx) => [
				`frame-${String(idx).padStart(numberPadding, "0")}`,
				{
					frame: sprite.frame,
					rotated: sprite.rotated,
					trimmed: sprite.trimmed,
					spriteSourceSize: sprite.spriteSourceSize,
					sourceSize: sprite.sourceSize,
				},
			])
		);
		const spritesheetJson = {
			frames: frames,
			animations: { [id]: sheet.sprites.map((_, idx) => `frame-${String(idx).padStart(numberPadding, "0")}`) },
			meta: {
				app: "https://fantasycomputer.works/FoundryVTT-Sequencer",
				version: `INSERTVERSION`,
				image: id,
				format: sheet.format,
				size: { w: firstLevel.width, h: firstLevel.height },
				scale: "1",
				// @ts-expect-error additional info never hurt nobody
				frameRate: sheet.fps,
			},
		};
		const spritesheet = new PIXI.Spritesheet({
			texture,
			data: spritesheetJson,
			cachePrefix: id,
		});
		await spritesheet.parse();
		return { spritesheet, scale: sheet.scale };
	}
}
/** @typedef {string} JobId */
/** @typedef {string} WorkerId */
