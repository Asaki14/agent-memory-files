import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendMemories, changeEntry, entriesOf, LIMITS, MEMORY_FILE, memoryContext, memoryScopes, MemoryConflictError, readMemory } from "../src/memory-file";
import { reviewPrompt } from "../src/review";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
function root(): string {
	const path = realpathSync(mkdtempSync(join(tmpdir(), "file-memory-test-")));
	cleanups.push(() => rmSync(path, { recursive: true, force: true }));
	return path;
}

function git(cwd: string, ...args: string[]): void {
	const result = spawnSync("git", args, { cwd, encoding: "utf8" });
	if (result.status !== 0) throw new Error(result.stderr);
}

test("Appending keeps user text verbatim, dates new lines, skips duplicates, and stops at the entry limit", () => {
	const base = root();
	const [global] = memoryScopes(join(base, "agent"), base);
	mkdirSync(global.root, { recursive: true });
	writeFileSync(global.path, "# My notes\n\nFree text the user wrote.\n- [2026-01-01] Existing rule\n");
	const filler = Array.from({ length: LIMITS.global.entries - 1 }, (_, index) => `Rule ${index}`);
	const rejected = appendMemories(global, ["Existing rule", "New rule", ...filler], "2026-11-10");
	expect(rejected).toEqual([filler.at(-1)!]);
	const text = readFileSync(global.path, "utf8");
	expect(text.startsWith("# My notes\n\nFree text the user wrote.\n- [2026-01-01] Existing rule\n- [2026-11-10] New rule\n")).toBe(true);
	expect(entriesOf(text)).toHaveLength(LIMITS.global.entries);
	expect(appendMemories(global, ["One more"])).toEqual(["One more"]);
});

test("The character budget also limits appends, and a new file starts with its header", () => {
	const base = root();
	const [, project] = memoryScopes(join(base, "agent"), base);
	const long = "x".repeat(250);
	const rejected = appendMemories(project, Array.from({ length: 30 }, (_, index) => `${index} ${long}`), "2026-11-10");
	expect(rejected.length).toBeGreaterThan(0);
	const text = readMemory(project.path);
	expect(text.startsWith("# Project memory")).toBe(true);
	expect(entriesOf(text).reduce((sum, entry) => sum + entry.length, 0)).toBeLessThanOrEqual(LIMITS.project.chars);
});

test("Editing one memory keeps the others, refuses a memory changed meanwhile, and reclaims a stale lock", () => {
	const base = root();
	const [, project] = memoryScopes(join(base, "agent"), base);
	appendMemories(project, ["First", "Second", "Third"]);
	const [first, second, third] = entriesOf(readMemory(project.path));
	changeEntry(project, second!, "Second,\nedited", "2026-01-02");
	expect(entriesOf(readMemory(project.path))).toEqual([first!, "[2026-01-02] Second, edited", third!]);
	expect(() => changeEntry(project, second!, "Stale edit")).toThrow(MemoryConflictError);
	const lock = `${project.path}.lock`;
	mkdirSync(lock);
	const old = (Date.now() - 60_000) / 1000;
	utimesSync(lock, old, old);
	changeEntry(project, first!, undefined);
	expect(entriesOf(readMemory(project.path))).toEqual(["[2026-01-02] Second, edited", third!]);
});

test("Linked Git worktrees share matching scopes with the main checkout", () => {
	const base = root();
	const main = join(base, "app");
	mkdirSync(main);
	git(main, "init", "-q", "--initial-branch=main");
	git(main, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-q", "--allow-empty", "-m", "fixture");
	const tree = join(base, "tree");
	git(main, "worktree", "add", "-q", "-b", "tree", tree);
	const agent = join(base, "agent");
	const primaryScope = join(main, "feature", MEMORY_FILE);
	mkdirSync(join(main, "feature"));
	mkdirSync(join(tree, "feature", "notes"), { recursive: true });
	writeFileSync(primaryScope, "# Feature\n");
	writeFileSync(join(tree, "feature", MEMORY_FILE), "# Worktree copy\n");
	const [, scope, parent] = memoryScopes(agent, join(tree, "feature", "notes"));
	appendMemories(scope, ["The feature uses local time."]);
	expect(readMemory(primaryScope)).toContain("The feature uses local time.");
	expect(readMemory(join(tree, "feature", MEMORY_FILE))).toBe("# Worktree copy\n");
	expect(parent?.path).toBe(join(main, MEMORY_FILE));
	mkdirSync(join(tree, "branch-only"));
	writeFileSync(join(tree, "branch-only", MEMORY_FILE), "# Branch only\n");
	expect(memoryScopes(agent, join(tree, "branch-only"))[1].path).toBe(join(tree, "branch-only", MEMORY_FILE));
});

test("Session context and review include both files but never credential lines or unrelated projects", () => {
	const base = root();
	const agent = join(base, "agent");
	const project = join(base, "project");
	mkdirSync(project);
	const [global, current] = memoryScopes(agent, project);
	appendMemories(global, ["The user prefers concise answers."]);
	appendMemories(current, ["Releases need manual approval.", "Service password=hunter2"]);
	appendMemories(memoryScopes(agent, join(base, "other"))[1], ["Unrelated private constraint."]);
	const context = memoryContext(agent, project);
	expect(context).toContain("The user prefers concise answers.");
	expect(context).toContain("Releases need manual approval.");
	expect(context).not.toContain("hunter2");
	expect(context).not.toContain("Unrelated private constraint.");
	const prompt = reviewPrompt(agent, project)!;
	expect(prompt).toContain("Releases need manual approval.");
	expect(prompt).not.toContain("hunter2");
	expect(prompt).not.toContain("Unrelated private constraint.");
	expect(reviewPrompt(join(base, "empty-agent"), join(base, "empty"))).toBeUndefined();
});

test("Nested sessions inherit only their own Git ancestry and write to the nearest opted-in directory", () => {
	const base = root();
	const agent = join(base, "agent");
	const repo = join(base, "repo");
	const area = join(repo, "area");
	const feature = join(area, "feature");
	const sibling = join(area, "sibling");
	const notes = join(feature, "notes");
	mkdirSync(notes, { recursive: true });
	mkdirSync(sibling);
	git(repo, "init", "-q");
	writeFileSync(join(base, MEMORY_FILE), "- Outside this repository\n");
	writeFileSync(join(repo, MEMORY_FILE), "- Repository constraint\n");
	writeFileSync(join(area, MEMORY_FILE), "- Area constraint\n");
	writeFileSync(join(feature, MEMORY_FILE), "# Feature\n");
	writeFileSync(join(sibling, MEMORY_FILE), "- Sibling constraint\n");
	const [, target] = memoryScopes(agent, notes);
	appendMemories(target, ["Feature constraint"]);
	const context = memoryContext(agent, notes);
	for (const expected of ["Repository constraint", "Area constraint", "Feature constraint"]) {
		expect(context).toContain(expected);
		expect(reviewPrompt(agent, notes)).toContain(expected);
	}
	expect(context).not.toContain("Sibling constraint");
	expect(context).not.toContain("Outside this repository");
	expect(memoryContext(agent, repo)).not.toContain("Feature constraint");
	expect(memoryContext(agent, sibling)).not.toContain("Feature constraint");
	expect(readMemory(join(feature, MEMORY_FILE))).toContain("Feature constraint");
	expect(readMemory(join(area, MEMORY_FILE))).toBe("- Area constraint\n");
	expect(readMemory(join(repo, MEMORY_FILE))).toBe("- Repository constraint\n");
});
