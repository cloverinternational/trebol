/** Entry point for the detached /claw daemon: `node --experimental-strip-types daemon-main.ts <workspace>`. */
import { HojaClient } from "./hoja.ts";
import { computeClawFingerprint } from "./fingerprint.ts";
import { ternExec } from "./launcher.ts";
import { ternUsable } from "./prereqs.ts";
import { workerLaunchPlan } from "./launch-plan.ts";
import { ClawStore } from "./store.ts";
import { claimLock, pidAlive, releaseLock, runDaemon } from "./daemon.ts";
import { bootedAtMs, readProcessIdentity } from "./process.ts";

const workspace = process.argv[2];
if (!workspace) throw new Error("usage: daemon-main.ts <workspace>");
const store = ClawStore.forWorkspace(workspace);
const log = (line: string) => process.stderr.write(`${new Date().toISOString()} ${line}\n`);

// The code this process runs is stamped in the lock, and the loop stops as soon as the code on disk differs: a reload,
// a branch switch or a merge can never leave a stale supervisor running.
const stamp = computeClawFingerprint();
if (!stamp) log("warning: the Claw sources cannot be fingerprinted; this daemon cannot prove it is current, so it will not restart itself on a code change");
if (!claimLock(store, pidAlive, stamp?.key)) {
	log("another claw daemon owns the lock; exiting");
	process.exit(0);
}
const stop = () => { releaseLock(store); process.exit(0); };
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
process.on("exit", () => releaseLock(store));
log(`claw daemon ${process.pid} started for ${workspace}${stamp ? ` at code ${stamp.key}` : ""}`);
// A board is optional: Claw runs and reports through its own store when Hoja is unconfigured, and only a spawn that
// names a project (or a parent) needs one. `configured` decides that here, once, instead of every call site sniffing
// the environment — and it is the only place a client is constructed.
const hoja = new HojaClient();
if (!hoja.configured) log("Hoja is not configured (HOJA_API_URL/HOJA_TOKEN); Claw runs local-only, and a spawn that names a project will be refused");
runDaemon({
	store,
	hoja: hoja.configured ? hoja : undefined,
	tern: ternExec,
	workspace,
	now: () => new Date(),
	alive: pidAlive,
	// Liveness after a reboot is decided by process identity and the boot instant, never by PID existence alone
	// (TREBOL-388): a worker recorded before this boot cannot be running, and a live number may be somebody else's.
	identity: readProcessIdentity,
	bootedAt: bootedAtMs(),
	signal: (pid, sig) => process.kill(pid, sig),
	planLaunch: (cwd) => workerLaunchPlan(cwd),
	// A run's Hoja issue is created before its tab, and the tab needs the Tern CLI: refuse first, so a machine without
	// it never accumulates issues for workers that could not start.
	prereqs: () => ternUsable(),
}, { log, codeKey: () => computeClawFingerprint()?.key }).then((reason) => { log(`claw daemon exiting (${reason})`); process.exit(0); });
