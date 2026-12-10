import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { dispatch } from "../src/worker-process";
import { LIMITS, MEMORY_FILE, memoryScopes } from "../src/memory-file";
import type { WorkerPayload } from "../src/queue";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture(): WorkerPayload {
	const root = mkdtempSync(join(tmpdir(), "memory-worker-"));
	roots.push(root);
	const scope = { global: false, root, path: join(root, "AGENTS.memory.md") };
	return { job: { global: { ...scope, global: true }, project: scope, cwd: root,
		sessionId: "session", sourceEntry: "entry", conversation: [{ role: "user", content: "记忆".repeat(524288) }] },
		attempts: 0, queueDir: join(root, "queue") };
}
function resultFrom(path: string): Promise<{ payload: WorkerPayload; mode: number; event: string }> {
	const { promise, resolve, reject } = Promise.withResolvers<{ payload: WorkerPayload; mode: number; event: string }>();
	const watcher = watch(dirname(path), () => {
		const text = existsSync(path) ? readFileSync(path, "utf8") : "";
		if (!text.endsWith("\n")) return;
		watcher.close();
		try { resolve(JSON.parse(text)); } catch (error) { reject(error); }
	});
	watcher.on("error", error => { watcher.close(); reject(error); });
	return promise;
}

test("A detached worker receives the complete conversation after its host exits immediately", async () => {
	const payload = fixture();
	const log = join(payload.job.cwd, "worker.log");
	const completed = resultFrom(log);
	const worker = `
		import { readFileSync, statSync, writeSync } from "node:fs";
		import { release } from ${JSON.stringify(join(import.meta.dir, "../src/queue.ts"))};
		const payload = JSON.parse(readFileSync(3, "utf8"));
		const mode = statSync(payload.claimed).mode & 0o777;
		release(payload.claimed);
		writeSync(2, JSON.stringify({ payload, mode }) + "\\n");
	`;
	const parent = `
		import { dispatch } from ${JSON.stringify(join(import.meta.dir, "../src/worker-process.ts"))};
		const root = ${JSON.stringify(payload.job.cwd)};
		const scope = { global: false, root, path: root + "/AGENTS.memory.md" };
		dispatch(root, { job: { global: { ...scope, global: true }, project: scope, cwd: root,
			sessionId: "session", sourceEntry: "entry", conversation: [{ role: "user", content: "记忆".repeat(524288) }] },
			attempts: 0, queueDir: root + "/queue" }, ${JSON.stringify(log)}, ["-e", ${JSON.stringify(worker)}]);
		process.exit(0);
	`;
	const parentResult = spawnSync(process.execPath, ["-e", parent], { env: { ...process.env, BUN_BE_BUN: "1" }, encoding: "utf8" });
	expect(parentResult.status, parentResult.stderr).toBe(0);
	const result = await completed;
	expect(result.payload.job).toEqual(payload.job);
	expect(result.payload.attempts).toBe(0);
	expect(result.mode).toBe(0o600);
	expect(existsSync(result.payload.claimed!)).toBe(false);
});

test("A failed worker launch retains the conversation for retry", async () => {
	const payload = fixture();
	const log = join(payload.job.cwd, "worker.log");
	const completed = resultFrom(log);
	dispatch(join(payload.job.cwd, "missing"), payload, log, ["-e", "process.exit(0)"]);
	const result = await completed;
	expect(result.event).toBe("memory_session_requeued");
	const queued = JSON.parse(readFileSync(join(payload.queueDir, "session-entry.json"), "utf8"));
	expect(queued.job).toEqual(payload.job);
	expect(queued.attempts).toBe(1);
});
test("Memory completion walks the configured models and only fails after exhausting them", () => {
	// Keep provider mocks in a subprocess so other test files see the real modules.
	const script = `
		import { mock } from "bun:test";
		import assert from "node:assert/strict";
		let scenario = "quota";
		let calls = [];
		const candidates = [
			{ model: { provider: "ollama", id: "local", api: "local-inference" } },
			{ model: { provider: "openai-codex", id: "primary", api: "test" } },
			{ model: { provider: "anthropic", id: "backup", api: "test" } }
		];
		mock.module("@oh-my-pi/pi-ai", () => ({ completeSimple: async model => {
			calls.push(model.id);
			if (model.id === "primary") {
				if (scenario === "throw") throw new Error("connection reset");
				if (scenario === "empty") return { stopReason: "stop", content: [] };
				return { stopReason: "error", errorMessage: "You have hit your ChatGPT usage limit", content: [] };
			}
			if (scenario === "all") throw new Error("backup unavailable");
			return { stopReason: "stop", content: [{ type: "text", text: '{"memories":[]}' }] };
		} }));
		mock.module("@oh-my-pi/pi-coding-agent", () => ({ Settings: { instance: {
			getProjectSettings: () => ({}),
			getGlobalSettings: () => ({ retry: { fallbackChains: { memory: ["local", "primary", "backup"] } } }),
			getModelRole: () => undefined
		} } }));
		// Static imports run before mock.module installs the isolated provider implementations.
		const { completeMemory } = await import(${JSON.stringify(join(import.meta.dir, "../src/worker.ts"))});
		const ctx = {
			sessionManager: { getSessionId: () => "session" },
			modelRegistry: { getApiKey: async () => "key", resolver: () => "key" },
			models: { resolve: selector => candidates.find(({ model }) => model.id === (selector === "@memory" ? "primary" : selector))?.model }
		};
		for (scenario of ["quota", "throw", "empty"]) {
			calls = [];
			assert.equal(await completeMemory(ctx, "system", "input"), '{"memories":[]}');
			assert.deepEqual(calls, ["primary", "backup"]);
		}
		scenario = "all";
		calls = [];
		await assert.rejects(() => completeMemory(ctx, "system", "input"), error =>
			error.message.includes("openai-codex/primary: error: You have hit your ChatGPT usage limit") &&
			error.message.includes("anthropic/backup: backup unavailable"));
		assert.deepEqual(calls, ["primary", "backup"]);
		console.log("memory fallback regression passed");
	`;
	const result = spawnSync(process.execPath, ["--no-install", "-e", script], { env: { ...process.env, BUN_BE_BUN: "1" }, encoding: "utf8" });
	expect(result.status, result.stderr).toBe(0);
	expect(result.stdout.trim()).toBe("memory fallback regression passed");
});

test("Extraction uses inherited entries as context but saves only to the demand's file", () => {
	const payload = fixture();
	const repo = payload.job.cwd;
	const demand = join(repo, "demand");
	const agent = join(repo, "test-agent");
	mkdirSync(demand);
	const initialized = spawnSync("git", ["init", "-q"], { cwd: repo, encoding: "utf8" });
	expect(initialized.status, initialized.stderr).toBe(0);
	const ancestorEntries = ["Review is mandatory before release.", ...Array.from({ length: LIMITS.project.entries - 1 }, (_, i) => `Shared rule ${i}`)];
	const ancestorText = ancestorEntries.map(line => `- ${line}\n`).join("");
	writeFileSync(join(repo, MEMORY_FILE), ancestorText);
	writeFileSync(join(demand, MEMORY_FILE), "# Demand\n");
	const [global, project, ...projectAncestors] = memoryScopes(agent, demand);
	const evidence = "This demand always verifies export with a reviewer.";
	payload.job = { ...payload.job, global, project, projectAncestors, cwd: demand, conversation: [
		{ role: "user", content: `${evidence} Review is mandatory before release.` },
		{ role: "assistant", content: "Noted." },
	] };
	const data = join(repo, "input.json");
	writeFileSync(data, JSON.stringify(payload));
	const script = `
		import { mock } from "bun:test";
		import assert from "node:assert/strict";
		mock.module("@oh-my-pi/pi-ai", () => ({ completeSimple: async (_model, request) => {
			const input = JSON.parse(request.messages[0].content);
			assert(input.project_memories.includes("Review is mandatory before release."));
			assert.equal(input.project_room, ${LIMITS.project.entries});
			const memories = [${JSON.stringify(evidence)}, "Review is mandatory before release."].map(content =>
				({ kind: "project_fact", scope: "project", from: "user", evidence: content, content }));
			return { stopReason: "stop", content: [{ type: "text", text: JSON.stringify({ memories }) }] };
		} }));
		mock.module("@oh-my-pi/pi-coding-agent", () => ({ Settings: { instance: {
			getProjectSettings: () => ({}), getGlobalSettings: () => ({}), getModelRole: () => undefined
		} } }));
		// Load the worker only after the isolated provider mocks are registered.
		const { default: worker } = await import(${JSON.stringify(join(import.meta.dir, "../src/worker.ts"))});
		await worker({ on: (_event, start) => start(null, {
			sessionManager: { getSessionId: () => "session" },
			modelRegistry: { getApiKey: async () => "fixture", resolver: () => "fixture" },
			models: { resolve: () => ({ provider: "fixture", id: "fixture", api: "test" }) }
		}) });
	`;
	const fd = openSync(data, "r");
	try {
		const result = spawnSync(process.execPath, ["--no-install", "-e", script], {
			env: { ...process.env, BUN_BE_BUN: "1" }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe", fd],
		});
		expect(result.status, result.stderr).toBe(0);
		expect(JSON.parse(result.stderr.trim()).stored).toBe(1);
		expect(readFileSync(join(demand, MEMORY_FILE), "utf8")).toContain(evidence);
		expect(readFileSync(join(demand, MEMORY_FILE), "utf8")).not.toContain(ancestorEntries[0]);
		expect(readFileSync(join(repo, MEMORY_FILE), "utf8")).toBe(ancestorText);
		expect(existsSync(global.path)).toBe(false);
	} finally { closeSync(fd); }
});
