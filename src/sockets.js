import CONSTANTS from "./constants.js";
import * as lib from "./lib/lib.js";
import FlagManager from "./utils/flag-manager.js";
import SequencerSoundManager from "./modules/sequencer-sound-manager.js";
import SequencerEffectManager from "./modules/sequencer-effect-manager.js";
import SequencerFoundryReplicator from "./modules/sequencer-foundry-replicator.js";
import SequencerPreloader from './modules/sequencer-preloader.js'
import SequencerMotionManager from "./modules/sequencer-motion-manager.js";
import { animateTile } from "./modules/sequencer-tile-animation.js";


/**
 * Pending document updates per UUID. Animation sections send fades, moves and rotations of a token as separate
 * updates from timers that aren't awaited; run in parallel, each one is diffed against the document's state before
 * the previous one was applied, and Foundry drops a later update that looks unchanged (e.g. a fade-in to alpha 1
 * sent while the fade-out to 0 is still in flight). Running them one after another per document keeps the order.
 * @type {Map<string, Promise>}
 */
const documentUpdateQueues = new Map();

/**
 * Run `fn` after the previous queued update of the same document has finished.
 * @param {string} uuid
 * @param {() => Promise} fn
 * @returns {Promise}
 */
function queueDocumentUpdate(uuid, fn) {
	const previous = documentUpdateQueues.get(uuid) ?? Promise.resolve();
	const next = previous.catch(() => {}).then(fn);
	documentUpdateQueues.set(uuid, next);
	next.catch(() => {}).finally(() => {
		if (documentUpdateQueues.get(uuid) === next) documentUpdateQueues.delete(uuid);
	});
	return next;
}

/**
 * What animation sections change on tokens and tiles. The active GM applies these for everyone, so anything else in a
 * message is ignored: otherwise any connected user could change any document in the world through it.
 */
const ANIMATED_DOCUMENTS = ["Token", "Tile"];
const ANIMATED_FIELDS = new Set([
	"x", "y", "elevation", "rotation", "alpha", "texture.tint", "hidden", "video.volume",
]);

async function updateAnimatedDocument(documentUuid, updates, options = {}) {
	const document = await fromUuid(documentUuid);
	if (!document) return;
	if (!ANIMATED_DOCUMENTS.includes(document.documentName)) {
		lib.custom_warning("Sequencer", `Ignored an animation of ${documentUuid}, only tokens and tiles can be animated`);
		return;
	}
	const allowed = Object.fromEntries(Object.entries(updates ?? {}).filter(([key]) => ANIMATED_FIELDS.has(key)));
	if (!Object.keys(allowed).length) return;
	const { animate, animation, teleport } = options;
	return document.update(allowed, { animate, animation, teleport });
}

const RECIPIENT_TYPES = {
	GM: 0,
	SUPERUSER: 1,
	ALL: 2,
	USER: 3
};

export const SOCKET_HANDLERS = {
  PLAY_EFFECT: "playEffect",
  END_EFFECTS: "endEffects",
  UPDATE_EFFECT: "updateEffects",
  ADD_EFFECT_ANIMATIONS: "addEffectAnimations",
  PLAY_SOUND: "playSound",
  END_SOUNDS: "endSounds",
  PRELOAD: "preload",
  PRELOAD_RESPONSE: "preloadResponse",
  PING: "ping",
  PONG: "pong",
  UPDATE_DOCUMENT: "updateDocument",
  ANIMATE_TILE: "animateTile",
  ADD_FLAGS: "addFlags",
  REMOVE_FLAGS: "removeFlags",
  UPDATE_EFFECT_POSITION: "updateEffectPosition",
  ADD_SOUND_FLAGS: "addSoundFlags",
  REMOVE_SOUND_FLAGS: "removeSoundFlags",
  UPDATE_SOUND_POSITION: "updateSoundPosition",
  CREATE_SCROLLING_TEXT: "createScrollingText",
  CREATE_LIGHT_SOURCE: "createLightSource",
  PAN_CANVAS: "panCanvas",
  RUN_SEQUENCE_LOCALLY: "runSequenceLocally",
	START_MOTION: "startMotion",
	END_MOTION: "endMotion",
};

const SOCKET_CALLBACKS = {
	[SOCKET_HANDLERS.PLAY_EFFECT]: (data) => {
		return SequencerEffectManager._playEffect(...data.payload);
	},
	[SOCKET_HANDLERS.END_EFFECTS]: (data) => {
		return SequencerEffectManager._endManyEffects(...data.payload);
	},
	[SOCKET_HANDLERS.UPDATE_EFFECT]: (data) => {
		return SequencerEffectManager._updateEffect(...data.payload)
	},
	[SOCKET_HANDLERS.ADD_EFFECT_ANIMATIONS]: (data) => {
		return SequencerEffectManager._addEffectAnimations(...data.payload)
	},
	[SOCKET_HANDLERS.PLAY_SOUND]: (data) => {
		return SequencerSoundManager._playSound(...data.payload)
	},
	[SOCKET_HANDLERS.END_SOUNDS]: (data) => {
		return SequencerSoundManager._endSounds(...data.payload)
	},
	[SOCKET_HANDLERS.PRELOAD]: (data) => {
		return SequencerPreloader.respond(...data.payload)
	},
	[SOCKET_HANDLERS.PRELOAD_RESPONSE]: (data) => {
		return SequencerPreloader.handleResponse(...data.payload)
	},
	[SOCKET_HANDLERS.PING]: (data) => {
		return SequencerPreloader.respondToPing(...data.payload)
	},
	[SOCKET_HANDLERS.PONG]: (data) => {
		return SequencerPreloader.handlePong(...data.payload)
	},
	[SOCKET_HANDLERS.UPDATE_DOCUMENT]: (data) => {
		const [documentUuid, updates, animate] = data.payload;
		return queueDocumentUpdate(documentUuid, () => updateAnimatedDocument(documentUuid, updates, animate));
	},
	[SOCKET_HANDLERS.ANIMATE_TILE]: (data) => {
		return animateTile(...data.payload);
	},
	[SOCKET_HANDLERS.ADD_FLAGS]: (data) => {
		return FlagManager._addFlags(...data.payload)
	},
	[SOCKET_HANDLERS.REMOVE_FLAGS]: (data) => {
		return FlagManager._removeFlags(...data.payload)
	},
	[SOCKET_HANDLERS.UPDATE_EFFECT_POSITION]: (data) => {
		return SequencerEffectManager._updatePosition(...data.payload)
	},
	[SOCKET_HANDLERS.ADD_SOUND_FLAGS]: (data) => {
		return FlagManager._addFlags(...data.payload)
	},
	[SOCKET_HANDLERS.REMOVE_SOUND_FLAGS]: (data) => {
		return FlagManager._removeFlags(...data.payload)
	},
	[SOCKET_HANDLERS.CREATE_SCROLLING_TEXT]: (data) => {
		return SequencerFoundryReplicator._playScrollingText(...data.payload)
	},
	[SOCKET_HANDLERS.PAN_CANVAS]: (data) => {
		return SequencerFoundryReplicator._panCanvas(...data.payload)
	},
	[SOCKET_HANDLERS.RUN_SEQUENCE_LOCALLY]: (data) => {
		lib.debug("Playing remote Sequence");
		new Sequence().fromJSON(...data.payload).play({ local: true });
	},
	[SOCKET_HANDLERS.START_MOTION]: (data) => {
		return SequencerMotionManager._startMotion(...data.payload);
	},
	[SOCKET_HANDLERS.END_MOTION]: (data) => {
		return SequencerMotionManager._endMotions(...data.payload);
	}
}

export class SequencerSocket {

	constructor() {
		game.socket.on(`module.${CONSTANTS.MODULE_NAME}`, this._executeSocket.bind(this));
	}

	executeAsGM(type, ...args) {
		let data = { senderId: game.user.id, sendType: RECIPIENT_TYPES.GM, type, payload: args };
		// _executeSocket only lets the active GM through, so another GM has to send this on like everyone else
		if(game.user.isActiveGM){
			return this._executeSocket(data);
		}
		if(!game.users.activeGM){
			lib.custom_warning("Sequencer", "executeAsGM | No active GM is connected to handle this request");
			return data;
		}
		game.socket.emit(`module.${CONSTANTS.MODULE_NAME}`, data);
		return data;
	}

	executeForOthers(type, ...args) {
		let data = { senderId: game.user.id, sendType: RECIPIENT_TYPES.ALL, type, payload: args };
		game.socket.emit(`module.${CONSTANTS.MODULE_NAME}`, data);
		return data;
	}

	executeForEveryone(type, ...args) {
		let data = { senderId: game.user.id, sendType: RECIPIENT_TYPES.ALL, type, payload: args };
		game.socket.emit(`module.${CONSTANTS.MODULE_NAME}`, data);
		return this._executeSocket(data);
	}

	executeAsUser(type, receiverId, ...args) {
		let data = { senderId: game.user.id, receiverId, sendType: RECIPIENT_TYPES.USER, type, payload: args };
		if(receiverId === game.user.id){
			return this._executeSocket(data);
		}
		game.socket.emit(`module.${CONSTANTS.MODULE_NAME}`, data);
		return data;
	}

	executeAsMainUser(type, ...args) {
		let data = { senderId: game.user.id, sendType: RECIPIENT_TYPES.SUPERUSER, type, payload: args };
		let targetUser = game.users.getDesignatedUser((user) => user.active);
		if(!targetUser){
			lib.custom_warning("Sequencer", "executeAsMainUser | No active user is eligible to handle this request");
			return data;
		}
		if(game.user.id === targetUser.id){
			return this._executeSocket(data);
		}
		game.socket.emit(`module.${CONSTANTS.MODULE_NAME}`, data);
		return data;
	}

	_executeSocket(data) {
		const handler = SOCKET_CALLBACKS[data.type];
		if (!handler) {
			return false;
		}

		switch(data.sendType){
			case RECIPIENT_TYPES.SUPERUSER:
				let user = game.users.getDesignatedUser((user) => user.active);
				if(user !== game.user){
					return;
				}
				break;
			case RECIPIENT_TYPES.GM:
				if(data.sendType === RECIPIENT_TYPES.GM && !game.user.isActiveGM){
					return;
				}
				break;
			case RECIPIENT_TYPES.USER:
				if(data.sendType === RECIPIENT_TYPES.USER && game.user.id !== data.receiverId){
					return;
				}
				break;
		}

		return handler(data);
	}
}


export let sequencerSocket = false;

export function registerSocket() {
  sequencerSocket = new SequencerSocket();
}
