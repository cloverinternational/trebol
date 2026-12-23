// Where the Pi SDK comes from for code Node loads directly (the Tern runner), without Pi's own extension loader.
// A development checkout has the SDK in node_modules. A `pi install` clone does not: Pi installs packages with
// `npm install --omit=dev` and the SDK is a devDependency, so there the copy inside the installed Pi is used.
// It is not a dependency on purpose: that would load a second Pi, at another version than the `pi` on PATH.
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolvePiHost } from "../../../tools/install/pi-host.mjs";

const HOST_PACKAGE = /^(?:@earendil-works\/|typebox(?:\/|$))/;

let host: string | undefined;
/** Root of the installed Pi: `PI_EXECUTABLE`, else the first `pi` on PATH. Throws with what to do when there is none. */
function hostRoot(): string {
	return (host ??= resolvePiHost({ executable: process.env.PI_EXECUTABLE || undefined }).root);
}

/**
 * Lets `import "@earendil-works/…"` and `typebox` fall back to the installed Pi's copies. Normal resolution always
 * runs first, so a checkout with its own SDK is unaffected. Call before importing anything that needs the SDK.
 */
export function registerHostSdkFallback(): void {
	registerHooks({
		resolve(specifier, context, nextResolve) {
			if (!HOST_PACKAGE.test(specifier)) return nextResolve(specifier, context);
			try {
				return nextResolve(specifier, context);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ERR_MODULE_NOT_FOUND") throw error;
				return nextResolve(specifier, { ...context, parentURL: pathToFileURL(join(hostRoot(), "package.json")).href });
			}
		},
	});
}

/**
 * A file inside the Pi package that its root export does not expose (the built-in extension list, the `pi mcp` CLI).
 * Found the way the import above is: the nearest node_modules copy above this file, else the installed Pi.
 */
export function piDistUrl(relative: string): string {
	const pkg = join("node_modules", "@earendil-works", "pi-coding-agent");
	for (let dir = dirname(fileURLToPath(import.meta.url)); ; dir = dirname(dir)) {
		if (existsSync(join(dir, pkg, "package.json"))) return distFile(join(dir, pkg), relative);
		if (dirname(dir) === dir) return distFile(hostRoot(), relative);
	}
}

function distFile(root: string, relative: string): string {
	const file = join(root, "dist", relative);
	if (!existsSync(file)) throw new Error(`Pi's ${relative} was not found in ${root}`);
	return pathToFileURL(file).href;
}
