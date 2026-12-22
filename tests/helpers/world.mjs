import { sequencer, stubs } from "./load.mjs";

const { CONSTANTS, flagManager, SequenceManager } = sequencer;
const { Actor, ForcedDeletion, TokenDocument, documents, scenes, utils, wait } = stubs;

export function addActor(id, { tokens = [], sceneId = "s1" } = {}) {
	const actor = Object.assign(new Actor(), {
		uuid: `Actor.${id}`, documentName: "Actor", prototypeToken: { actorLink: true },
	});
	documents.set(actor.uuid, actor);
	const tokenDocuments = tokens.map((tokenId) => addToken(tokenId, { actor, sceneId }));
	actor.getActiveTokens = (linked, asDocument) => tokenDocuments
		.filter((token) => documents.has(token.uuid) && (!linked || token.actorLink))
		.map((token) => (asDocument ? token : { document: token }));
	return { actor, tokens: tokenDocuments };
}

export function addToken(id, { actor = null, sceneId = "s1", ...data } = {}) {
	const token = Object.assign(new TokenDocument(), {
		uuid: `Scene.${sceneId}.Token.${id}`, id, documentName: "Token", actorLink: !!actor, actor,
		parent: scenes.get(sceneId), ...data,
	});
	documents.set(token.uuid, token);
	return token;
}

/** The hidden journal entry Sequencer stores persistent data in. Updates take `latency` ms, like a server round trip. */
export function createDatabase({ latency = 0 } = {}) {
	const database = {
		id: "database",
		flags: {},
		latency,
		failures: 0,
		updates: 0,
		async update(changes) {
			const update = utils.deepClone(changes);
			await wait(database.latency);
			database.updates++;
			if (database.failures > 0) {
				database.failures--;
				throw new Error("update failed");
			}
			for (const [flag, entries] of Object.entries(update)) {
				const current = utils.getProperty(database, flag) ?? {};
				for (const [key, value] of Object.entries(entries)) {
					if (value instanceof ForcedDeletion) delete current[key];
					else current[key] = value;
				}
				utils.setProperty(database, flag, current);
			}
			flagManager._clearDatabaseCache();
		},
	};
	game.journal = { get: () => database, getName: () => database };
	flagManager._clearDatabaseCache();
	return database;
}

export function store(database, flag, entries) {
	utils.setProperty(database, flag, entries);
	flagManager._clearDatabaseCache();
}

/** `{ "Scene-s1-Token-t1": ["idA", "idB"] }` */
export function storedIds(database, flag = CONSTANTS.EFFECTS_FLAG) {
	return Object.fromEntries(
		Object.entries(utils.getProperty(database, flag) ?? {}).map(([key, entries]) => [key, entries.map(([id]) => id)])
	);
}

export function clearRunning() {
	for (const kind of ["VisibleEffects", "RunningSounds", "RunningMotions", "RunningSequences"]) {
		SequenceManager[kind].set({});
	}
	stubs.emitted.length = 0;
}
