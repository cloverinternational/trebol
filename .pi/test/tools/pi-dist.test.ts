import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));

function put(file: string, text: string, mode = 0o644) {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, text, { mode });
}

function sdk(root: string, name: string, from: string) {
	put(join(root, "package.json"), JSON.stringify({ name, version: "1.0.4", type: "module", exports: { ".": "./dist/index.js" } }));
	put(join(root, "dist", "index.js"), `export const from = ${JSON.stringify(from)};\n`);
}

// A clone as `pi install` leaves it (no SDK in node_modules) beside a globally installed Pi.
function fixture() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-dist-test-")));
	roots.push(root);
	const clone = join(root, "clone");
	for (const file of [".pi/lib/tools/pi-dist.ts", "tools/install/pi-host.mjs"]) cpSync(join(process.cwd(), file), join(clone, file));
	// npm leaves the empty scope directory behind when it omits dev dependencies.
	mkdirSync(join(clone, "node_modules", "@earendil-works"), { recursive: true });
	const pi = join(root, "lib", "node_modules", "@earendil-works", "pi-coding-agent");
	sdk(pi, "@earendil-works/pi-coding-agent", "host");
	sdk(join(pi, "node_modules", "@earendil-works", "pi-tui"), "@earendil-works/pi-tui", "host");
	put(join(pi, "dist", "extensions", "index.js"), "");
	put(join(pi, "dist", "cli.js"), "#!/usr/bin/env node\n", 0o755);
	mkdirSync(join(root, "bin"));
	symlinkSync(join(pi, "dist", "cli.js"), join(root, "bin", "pi"));
	return { root, clone, pi };
}

function run(clone: string, path: string, body: string) {
	const entry = join(clone, ".pi", "lib", "entry.ts");
	put(entry, `import { piDistUrl, registerHostSdkFallback } from ${JSON.stringify(join(clone, ".pi/lib/tools/pi-dist.ts"))};\nregisterHostSdkFallback();\n${body}\n`);
	const { PI_EXECUTABLE: _ignored, ...env } = process.env;
	return spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", entry], { encoding: "utf8", env: { ...env, PATH: path } });
}

const load = `const a = await import("@earendil-works/pi-coding-agent"), b = await import("@earendil-works/pi-tui");
console.log(a.from, b.from, piDistUrl("extensions/index.js"));`;

describe("Pi SDK for code Node loads directly", () => {
	it("uses the installed Pi when the clone has no SDK", () => {
		const { root, clone, pi } = fixture();
		const result = run(clone, join(root, "bin"), load);
		expect(result.stderr).toBe("");
		expect(result.stdout.trim()).toBe(`host host ${pathToFileURL(join(pi, "dist", "extensions", "index.js")).href}`);
	});

	it("prefers the checkout's own SDK", () => {
		const { root, clone } = fixture();
		const local = join(clone, "node_modules", "@earendil-works");
		sdk(join(local, "pi-coding-agent"), "@earendil-works/pi-coding-agent", "local");
		sdk(join(local, "pi-tui"), "@earendil-works/pi-tui", "local");
		put(join(local, "pi-coding-agent", "dist", "extensions", "index.js"), "");
		const result = run(clone, join(root, "bin"), load);
		expect(result.stdout.trim()).toBe(`local local ${pathToFileURL(join(local, "pi-coding-agent", "dist", "extensions", "index.js")).href}`);
	});

	it("says what is missing when there is no installed Pi", () => {
		const { root, clone } = fixture();
		expect(run(clone, join(root, "empty"), load).stderr).toContain("Pi executable not found");
	});

	it("leaves other missing packages alone", () => {
		const { root, clone } = fixture();
		expect(run(clone, join(root, "bin"), `await import("not-a-package");`).stderr).toContain("Cannot find package 'not-a-package'");
	});
});
