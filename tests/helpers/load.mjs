import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild"; // Installed with vite
import * as stubs from "./foundry-stubs.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");

/** Interface code and workers don't load in Node and aren't under test. */
const skipped = /\.svelte$|formapplications|SpritesheetGenerator|\?/;

const plugin = {
	name: "sequencer-tests",
	setup(context) {
		context.onResolve({ filter: /^@\// }, (args) => ({ path: path.join(root, "src", args.path.slice(2)) }));
		context.onResolve({ filter: skipped }, (args) =>
			args.path.includes("effect-player-store") ? undefined : { path: args.path, namespace: "skipped" }
		);
		context.onLoad({ filter: /.*/, namespace: "skipped" }, () => ({
			contents:
				"module.exports = new Proxy(function () {}, { get: (t, key) => (key === '__esModule' ? false : function () {}) })",
			loader: "js",
		}));
	},
};

async function load() {
	const directory = mkdtempSync(path.join(tmpdir(), "sequencer-tests-"));
	const outfile = path.join(directory, "bundle.mjs");
	try {
		await build({
			entryPoints: [path.join(here, "entry.js")],
			outfile,
			bundle: true,
			format: "esm",
			platform: "browser",
			logLevel: "error",
			nodePaths: [path.join(root, "node_modules")],
			loader: { ".wasm": "empty", ".scss": "empty", ".css": "empty" },
			plugins: [plugin],
		});
		return await import(pathToFileURL(outfile).href);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

export const sequencer = await load();
export { stubs };

sequencer.CONSTANTS.IS_V14 = true;
globalThis.Sequencer = {
	SectionManager: { externalSections: {} },
	Database: sequencer.Database,
	EffectManager: sequencer.EffectManager,
	SoundManager: sequencer.SoundManager,
	Preloader: sequencer.Preloader,
};
sequencer.sockets.registerSocket();
