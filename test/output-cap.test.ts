import assert from "node:assert/strict";
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync as mkdtemp, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import outputCap, { CAP_BYTES, applies, cap, fileName, outRoot, privateDir, sweep } from "../src/output-cap.ts";

const made: string[] = [];
/** A temp dir removed when the tests end. */
function mkdtempSync(prefix: string): string {
	const dir = mkdtemp(prefix);
	made.push(dir);
	return dir;
}
after(() => {
	for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

const root = mkdtempSync(join(tmpdir(), "pi-out-test-"));
process.env.PI_OUT_DIR = root;

function load(sessionId = "sess-1") {
	const handlers = new Map<string, (event: any, ctx?: any) => any>();
	outputCap({ on(name: string, handler: any) { handlers.set(name, handler); } } as any);
	const ctx = { sessionManager: { getSessionId: () => sessionId } };
	return (event: any) => handlers.get("tool_result")!({ input: {}, isError: false, details: undefined, ...event }, ctx);
}

const lines = (n: number, tag = "line") => Array.from({ length: n }, (_, i) => `${tag} ${i + 1} ${"x".repeat(40)}`).join("\n") + "\n";
const text = (t: string) => [{ type: "text", text: t }];

const MARKER = ".pi-output-cap";
const age = (path: string, days: number) => {
	const t = (Date.now() - days * 86_400_000) / 1000;
	utimesSync(path, t, t);
};

test("a long bash result keeps head and tail and saves the whole output", () => {
	const result = load();
	const full = lines(1000);
	const out = result({ toolName: "bash", toolCallId: "toolu_1", content: text(full) });
	const shown: string = out.content[0].text;
	assert.ok(Buffer.byteLength(shown) <= CAP_BYTES, `shown ${Buffer.byteLength(shown)} bytes`);
	assert.ok(shown.startsWith("line 1 "));
	assert.ok(shown.endsWith("line 1000 " + "x".repeat(40) + "\n"));
	assert.ok(!shown.includes("line 500 "));
	const path = join(root, "sess-1", "toolu_1.txt");
	assert.equal(readFileSync(path, "utf8"), full);
	assert.equal(statSync(path).mode & 0o777, 0o600);
	assert.match(shown, new RegExp(`lines (\\d+)-(\\d+) of 1,000\\. Full output \\([\\d,]+ bytes\\): ${path} \\.`));
	const [, first, last] = shown.match(/lines (\d+)-(\d+) of/)!;
	// The named lines are exactly the ones missing.
	assert.ok(shown.includes(`line ${Number(first) - 1} `) && !shown.includes(`line ${first} `));
	assert.ok(shown.includes(`line ${Number(last) + 1} `) && !shown.includes(`line ${last} `));
	assert.equal(out.details.outputCap.path, path);
});

test("results at or under the cap, other tools, nested calls and images stay whole", () => {
	const result = load();
	assert.equal(result({ toolName: "bash", toolCallId: "a", content: text("x".repeat(CAP_BYTES)) }), undefined);
	assert.equal(result({ toolName: "read", toolCallId: "b", content: text(lines(1000)) }), undefined);
	assert.equal(result({ toolName: "mcp__example__slack", toolCallId: "c", content: text(lines(1000)) }), undefined);
	assert.equal(result({ toolName: "bash", toolCallId: "d/1", parentToolCallId: "d", content: text(lines(1000)) }), undefined);
	assert.equal(result({ toolName: "codemode", toolCallId: "e", content: [...text(lines(1000)), { type: "image", data: "", mimeType: "image/png" }] }), undefined);
});

test("codemode API lookups and scripts with their own budget stay whole", () => {
	const big = text(lines(1000));
	assert.equal(applies({ toolName: "codemode", input: { code: 'return await api("github")' }, content: big } as any), false);
	assert.equal(applies({ toolName: "codemode", input: { code: '// @options: {"max_output_tokens": 20000}\nreturn x' }, content: big } as any), false);
	assert.equal(applies({ toolName: "codemode", input: { code: "return x" }, content: big } as any), true);
});

test("codemode keeps its status header block", () => {
	const result = load();
	const out = result({ toolName: "codemode", toolCallId: "toolu_2", input: { code: "return x" }, content: [...text("Script completed\nWall time 0.2 seconds\nOutput:\n"), ...text(lines(1000))] });
	assert.equal(out.content.length, 2);
	assert.equal(out.content[0].text, "Script completed\nWall time 0.2 seconds\nOutput:\n");
	assert.match(out.content[1].text, /Full output/);
});

test("pi's own saved output: head and tail from its result, the note names its file and the exact missing lines", () => {
	const result = load();
	const piFile = join(root, "pi-bash-1.log");
	const full = lines(5000);
	writeFileSync(piFile, full);
	const piShown = full.split("\n").slice(3800, 5000).join("\n") + "\n\n\n[Showing lines 3801-5000 of 5000 (50.0KB limit). Full output: " + piFile + "]";
	const out = result({ toolName: "bash", toolCallId: "toolu_3", content: text(piShown), details: { fullOutputPath: piFile, truncation: { truncated: true } } });
	const shown: string = out.content[0].text;
	assert.ok(Buffer.byteLength(shown) <= CAP_BYTES, `shown ${Buffer.byteLength(shown)} bytes`);
	assert.ok(shown.startsWith("line 3801 "), "head comes from pi's result, not its file");
	assert.ok(shown.endsWith("line 5000 " + "x".repeat(40) + "\n"));
	assert.match(shown, new RegExp(`lines 1-3,800 and ([\\d,]+)-([\\d,]+) of 5,000\\. Full output \\([\\d,]+ bytes\\): ${piFile} \\. Get the omitted part with read \\(offset 1, limit\\)`));
	const [, first, last] = shown.match(/and ([\d,]+)-([\d,]+) of/)!.map((n) => n.replace(/,/g, ""));
	assert.ok(shown.includes(`line ${Number(first) - 1} `) && !shown.includes(`line ${first} `));
	assert.ok(shown.includes(`line ${Number(last) + 1} `) && !shown.includes(`line ${last} `));
	assert.ok(!shown.includes("[Showing lines"), "one note, not two");
	assert.equal(existsSync(join(root, "sess-1", "toolu_3.txt")), false, "nothing saved twice");
	assert.deepEqual(out.details.truncation, { truncated: true });
	assert.equal(out.details.outputCap.path, piFile);
});

// Pi's bash result when the output passed 2,000 lines and the command failed.
function failedBash(piFile: string, full: string) {
	const shown = full.split("\n").slice(-2001).join("\n");
	return shown + "\n\n[Showing lines 1001-3000 of 3000. Full output: " + piFile + "]\n\nCommand exited with code 2";
}

test("a failing command keeps its exit line after pi truncated the output", () => {
	const result = load();
	const piFile = join(root, "pi-bash-exit.log");
	const full = lines(3000);
	writeFileSync(piFile, full);
	const out = result({ toolName: "bash", toolCallId: "toolu_exit", isError: true, content: text(failedBash(piFile, full)), details: { fullOutputPath: piFile, truncation: { truncated: true } } });
	const shown: string = out.content[0].text;
	assert.ok(shown.endsWith("line 3000 " + "x".repeat(40) + "\n\n\nCommand exited with code 2"), JSON.stringify(shown.slice(-80)));
	assert.ok(!shown.includes("[Showing lines"));
});

test("text from pi's file never replaces what an earlier handler left in the result", () => {
	const result = load();
	const piFile = join(root, "pi-bash-secret.log");
	const full = "TOKEN=hunter2\n" + lines(3000) + "TOKEN=hunter2\n";
	writeFileSync(piFile, full);
	// An earlier extension masked the secret in the result pi built.
	const masked = failedBash(piFile, full).replace(/hunter2/g, "****");
	const out = result({ toolName: "bash", toolCallId: "toolu_mask", isError: true, content: text(masked), details: { fullOutputPath: piFile, truncation: { truncated: true } } });
	const shown: string = out.content[0].text;
	assert.ok(!shown.includes("hunter2"), "raw file text came back");
	assert.ok(shown.includes("TOKEN=****"));
	assert.match(shown, new RegExp(`Full output \\([\\d,]+ bytes\\): ${piFile} \\.`));
});

test("a result pi truncated but another extension reshaped is saved and capped like any other", () => {
	const result = load();
	const piFile = join(root, "pi-bash-reshaped.log");
	const full = lines(3000);
	writeFileSync(piFile, full);
	const reshaped = failedBash(piFile, full).replace("[Showing lines", "[shown: lines");
	const out = result({ toolName: "bash", toolCallId: "toolu_reshaped", isError: true, content: text(reshaped), details: { fullOutputPath: piFile, truncation: { truncated: true } } });
	const path = join(root, "sess-1", "toolu_reshaped.txt");
	assert.equal(readFileSync(path, "utf8"), reshaped);
	assert.equal(out.details.outputCap.path, path);
	assert.ok(out.content[0].text.endsWith("Command exited with code 2"));
});

test("codemode's own spill file: head and tail from its result, exact line numbers, no second file", () => {
	const result = load();
	const piFile = join(root, "pi-codemode-1.txt");
	const full = lines(3000);
	writeFileSync(piFile, full);
	const head = full.slice(0, 20_000);
	const tail = full.slice(-20_000);
	const body = `Warning: truncated output (original token count: ${Math.ceil(full.length / 4)})\nTotal output lines: 3001\n\n${head}…${Math.ceil((full.length - 40_000) / 4)} tokens truncated…${tail}\n\n[Full output: ${piFile} (read with offset/limit)]`;
	const header = "Script completed\nWall time 0.2 seconds\nOutput:\n";
	const out = result({ toolName: "codemode", toolCallId: "toolu_cm", input: { code: "return x" }, content: [...text(header), ...text(body)], details: { fullOutputPath: piFile } });
	assert.equal(out.content[0].text, header);
	const shown: string = out.content[1].text;
	assert.ok(shown.startsWith("line 1 "));
	assert.ok(shown.endsWith("line 3000 " + "x".repeat(40) + "\n"));
	assert.ok(!shown.includes("tokens truncated") && !shown.includes("Warning: truncated") && !shown.includes("[Full output:"));
	const [, first, last] = shown.match(/lines ([\d,]+)-([\d,]+) of 3,000\./)!.map((n) => n.replace(/,/g, ""));
	assert.ok(shown.includes(`line ${Number(first) - 1} `) && !shown.includes(`line ${first} `));
	assert.ok(shown.includes(`line ${Number(last) + 1} `) && !shown.includes(`line ${last} `));
	assert.equal(existsSync(join(root, "sess-1", "toolu_cm.txt")), false);
});

test("a session with no id saves under unknown/", () => {
	const out = load("")({ toolName: "bash", toolCallId: "toolu_noid", content: text(lines(1000)) });
	assert.equal(out.details.outputCap.path, join(root, "unknown", "toolu_noid.txt"));
	assert.equal(readFileSync(out.details.outputCap.path, "utf8"), lines(1000));
});

test("the default root is per user, not one /tmp dir for everyone", () => {
	const saved = process.env.PI_OUT_DIR;
	delete process.env.PI_OUT_DIR;
	try {
		const uid = process.getuid?.();
		assert.notEqual(outRoot(), "/tmp/pi-out");
		if (uid !== undefined) assert.equal(outRoot(), `/tmp/pi-out-${uid}`);
	} finally {
		process.env.PI_OUT_DIR = saved;
	}
});

test("a symlinked root is refused: a result that needs saving stays whole, one pi saved is still capped", { skip: process.getuid === undefined }, () => {
	const saved = process.env.PI_OUT_DIR;
	const real = mkdtempSync(join(tmpdir(), "pi-out-real-"));
	const link = join(mkdtempSync(join(tmpdir(), "pi-out-link-")), "root");
	symlinkSync(real, link);
	try {
		process.env.PI_OUT_DIR = link;
		assert.equal(load()({ toolName: "bash", toolCallId: "toolu_link", content: text(lines(1000)) }), undefined);
		assert.deepEqual(readdirSync(real), []);
		// A result pi already saved needs no save, so it is still capped and names pi's file.
		const piFile = join(root, "pi-bash-refused.log");
		writeFileSync(piFile, lines(3000));
		const out = load()({ toolName: "bash", toolCallId: "toolu_refused", content: text(failedBash(piFile, lines(3000))), details: { fullOutputPath: piFile } });
		assert.equal(out.details.outputCap.path, piFile);
		assert.deepEqual(readdirSync(real), []);
	} finally {
		process.env.PI_OUT_DIR = saved;
	}
});

test("a PI_OUT_DIR or session dir group or others can write to is refused and left as it is; one others can only read is used as it is", { skip: process.getuid === undefined }, () => {
	const saved = process.env.PI_OUT_DIR;
	try {
		for (const mode of [0o775, 0o777]) {
			const shared = mkdtempSync(join(tmpdir(), "pi-out-shared-"));
			chmodSync(shared, mode);
			mkdirSync(join(shared, "old"), { mode: 0o700 });
			writeFileSync(join(shared, "old", MARKER), "");
			age(join(shared, "old"), 30);
			sweep(shared, 7);
			assert.ok(existsSync(join(shared, "old")), "the sweep stays out");
			process.env.PI_OUT_DIR = shared;
			assert.equal(load()({ toolName: "bash", toolCallId: "toolu_shared", content: text(lines(1000)) }), undefined);
			assert.equal(statSync(shared).mode & 0o777, mode);
			assert.ok(!existsSync(join(shared, "sess-1")));
		}
		const readable = mkdtempSync(join(tmpdir(), "pi-out-readable-"));
		chmodSync(readable, 0o755);
		process.env.PI_OUT_DIR = readable;
		const out = load()({ toolName: "bash", toolCallId: "toolu_readable", content: text(lines(1000)) });
		assert.equal(out.details.outputCap.path, join(readable, "sess-1", "toolu_readable.txt"));
		assert.equal(statSync(readable).mode & 0o777, 0o755);
		// A session dir of this user that others can write to is not used either.
		const open = mkdtempSync(join(tmpdir(), "pi-out-open-"));
		mkdirSync(join(open, "sess-1"));
		chmodSync(join(open, "sess-1"), 0o777);
		process.env.PI_OUT_DIR = open;
		assert.equal(load()({ toolName: "bash", toolCallId: "toolu_open", content: text(lines(1000)) }), undefined);
		assert.deepEqual(readdirSync(join(open, "sess-1")), []);
		assert.equal(statSync(join(open, "sess-1")).mode & 0o777, 0o777);
	} finally {
		process.env.PI_OUT_DIR = saved;
	}
});

test("the default root, if this user's and group-writable (umask 002), is made 0700; others are refused", { skip: process.getuid === undefined }, () => {
	const root = mkdtempSync(join(tmpdir(), "pi-out-default-"));
	chmodSync(root, 0o775);
	assert.throws(() => privateDir(root, false));
	assert.equal(statSync(root).mode & 0o777, 0o775);
	privateDir(root, true);
	assert.equal(statSync(root).mode & 0o777, 0o700);
	// A default root others can only read is left as it is.
	const readable = mkdtempSync(join(tmpdir(), "pi-out-default-readable-"));
	chmodSync(readable, 0o755);
	privateDir(readable, true);
	assert.equal(statSync(readable).mode & 0o777, 0o755);
	// A symlink is never followed, fixed or not.
	const link = join(mkdtempSync(join(tmpdir(), "pi-out-link-")), "root");
	const target = mkdtempSync(join(tmpdir(), "pi-out-target-"));
	chmodSync(target, 0o775);
	symlinkSync(target, link);
	assert.throws(() => privateDir(link, true));
	assert.equal(statSync(target).mode & 0o777, 0o775);
});

test("a reused or empty call id never overwrites the file an earlier note names, however many there are", () => {
	const result = load("sess-again");
	const first = result({ toolName: "bash", toolCallId: "toolu_again", content: text(lines(2000)) });
	const second = result({ toolName: "bash", toolCallId: "toolu_again", content: text(lines(1000)) });
	assert.equal(first.details.outputCap.path, join(root, "sess-again", "toolu_again.txt"));
	assert.match(second.details.outputCap.path, /\/toolu_again-[0-9a-f]{8}\.txt$/);
	assert.equal(readFileSync(first.details.outputCap.path, "utf8"), lines(2000));
	assert.equal(readFileSync(second.details.outputCap.path, "utf8"), lines(1000));
	const paths = new Set<string>();
	for (let i = 0; i < 150; i++) {
		const out = result({ toolName: "bash", toolCallId: "", content: text(lines(1000, `r${i}`)) });
		assert.ok(out, `result ${i} is capped`);
		paths.add(out.details.outputCap.path);
		assert.equal(readFileSync(out.details.outputCap.path, "utf8"), lines(1000, `r${i}`));
	}
	assert.equal(paths.size, 150);
	assert.ok(paths.has(join(root, "sess-again", "call.txt")));
	assert.equal(readFileSync(join(root, "sess-again", "call.txt"), "utf8"), lines(1000, "r0"));
});

test("a saved file is never written through a symlink or a hard link planted in the session dir", { skip: process.getuid === undefined }, () => {
	const saved = process.env.PI_OUT_DIR;
	const victims = mkdtempSync(join(tmpdir(), "pi-out-victim-"));
	const victim = join(victims, "precious");
	writeFileSync(victim, "precious", { mode: 0o664 });
	chmodSync(victim, 0o664); // whatever the umask
	try {
		for (const plant of ["symlink", "hardlink", "marker", "hardlink-marker"] as const) {
			const root = mkdtempSync(join(tmpdir(), "pi-out-plant-"));
			mkdirSync(join(root, "sess-1"), { mode: 0o700 });
			const at = join(root, "sess-1", plant.endsWith("marker") ? MARKER : "toolu_x.txt");
			if (plant.startsWith("hardlink")) fs.linkSync(victim, at);
			else symlinkSync(plant === "marker" ? join(victims, "created") : victim, at);
			process.env.PI_OUT_DIR = root;
			const out = load()({ toolName: "bash", toolCallId: "toolu_x", content: text(lines(1000)) });
			// A planted marker refuses the dir; a planted result file is skipped for a new name.
			if (plant.endsWith("marker")) assert.equal(out, undefined, plant);
			else assert.match(out.details.outputCap.path, /\/sess-1\/toolu_x-[0-9a-f]{8}\.txt$/, plant);
			assert.equal(readFileSync(victim, "utf8"), "precious", plant);
			assert.equal(statSync(victim).mode & 0o777, 0o664, plant);
			assert.ok(!existsSync(join(victims, "created")), plant);
		}
	} finally {
		process.env.PI_OUT_DIR = saved;
	}
});

test("one huge line is cut mid-line", () => {
	const c = cap(JSON.stringify({ rows: Array.from({ length: 2000 }, (_, i) => ({ i })) }), "/tmp/x");
	assert.ok(Buffer.byteLength(c.text) <= CAP_BYTES);
	assert.ok(c.text.startsWith('{"rows":[{"i":0}'));
	assert.ok(c.text.endsWith('{"i":1999}]}'));
});

test("multibyte text is not split inside a character", () => {
	const c = cap("é".repeat(10_000), "/tmp/x");
	assert.ok(!c.text.includes("\uFFFD"));
});

test("call ids become safe file names", () => {
	assert.equal(fileName("call_abc|fc_0d/1"), "call_abc_fc_0d_1.txt");
});

test("sweep deletes session dirs older than the keep window", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-out-sweep-"));
	process.env.PI_OUT_DIR = dir;
	try {
		load("old")({ toolName: "bash", toolCallId: "toolu_old", content: text(lines(1000)) });
		load("new")({ toolName: "bash", toolCallId: "toolu_new", content: text(lines(1000)) });
	} finally {
		process.env.PI_OUT_DIR = root;
	}
	age(join(dir, "old"), 8);
	sweep(dir, 7);
	assert.equal(existsSync(join(dir, "old")), false);
	assert.equal(existsSync(join(dir, "new")), true);
});

test("sweep deletes only session dirs this extension made", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-out-sweep-"));
	mkdirSync(join(dir, "projects"));
	writeFileSync(join(dir, "projects", "a.txt"), "keep");
	writeFileSync(join(dir, "notes.md"), "keep");
	mkdirSync(join(dir, "marked-but-more"), { mode: 0o700 });
	writeFileSync(join(dir, "marked-but-more", MARKER), "");
	writeFileSync(join(dir, "marked-but-more", "a.txt"), "x");
	writeFileSync(join(dir, "marked-but-more", "data.db"), "keep");
	const elsewhere = mkdtempSync(join(tmpdir(), "pi-out-elsewhere-"));
	writeFileSync(join(elsewhere, MARKER), "");
	writeFileSync(join(elsewhere, "a.txt"), "keep");
	symlinkSync(elsewhere, join(dir, "link"));
	mkdirSync(join(dir, "ours"), { mode: 0o700 });
	writeFileSync(join(dir, "ours", MARKER), "");
	writeFileSync(join(dir, "ours", "toolu_1.txt"), "x");
	for (const name of ["projects", "notes.md", "marked-but-more", "ours", elsewhere]) age(name.startsWith("/") ? name : join(dir, name), 30);
	sweep(dir, 7);
	assert.deepEqual(readdirSync(dir).sort(), ["link", "marked-but-more", "notes.md", "projects"]);
	assert.deepEqual(readdirSync(elsewhere).sort(), [MARKER, "a.txt"]);
});

/** The note's last range names exactly the lines of `full` missing from `shown`. */
function exactRange(shown: string, full: string) {
	const [, a, b] = shown.match(/([\d,]+)-([\d,]+) of [\d,]+\. Full output/)!.map((n) => Number(n.replace(/,/g, "")));
	const fileLines = full.split("\n");
	assert.ok(shown.includes(fileLines[a - 2] + "\n"), `line ${a - 1} (${fileLines[a - 2]}) is shown`);
	assert.ok(!shown.includes(fileLines[a - 1]), `line ${a} (${fileLines[a - 1]}) is not shown`);
	assert.ok(shown.includes("\n" + fileLines[b] + "\n") || shown.endsWith("\n" + fileLines[b]), `line ${b + 1} (${fileLines[b]}) is shown`);
}

test("pi's bash window with lines an earlier extension removed is saved and capped like any other", () => {
	const result = load();
	const piFile = join(root, "pi-bash-collapsed.log");
	const rows = lines(3000, "row").split("\n");
	// A fake key: its header is built so secret scanners don't flag this file.
	const header = ["-----BEGIN", "PRIVATE KEY-----"].join(" ");
	rows.splice(2500, 30, header, ...Array.from({ length: 29 }, (_, i) => `AAAAkey${i + 1}`));
	const full = rows.join("\n");
	writeFileSync(piFile, full);
	// A masker collapsed the 30-line key in pi's 1001-3000 window into one line.
	const masked = failedBash(piFile, full).replace(new RegExp(`${header}\n(AAAAkey\\d+\n)+`), "[REDACTED KEY]\n");
	assert.ok(masked.includes("[REDACTED KEY]"));
	const out = result({ toolName: "bash", toolCallId: "toolu_collapsed", isError: true, content: text(masked), details: { fullOutputPath: piFile, truncation: { truncated: true } } });
	const shown: string = out.content[0].text;
	const path = join(root, "sess-1", "toolu_collapsed.txt");
	assert.equal(out.details.outputCap.path, path);
	assert.equal(readFileSync(path, "utf8"), masked);
	assert.ok(!shown.includes("AAAAkey"));
	assert.ok(shown.endsWith("Command exited with code 2"));
	exactRange(shown, masked);
});

test("a codemode spill whose head an earlier extension shortened is saved and capped like any other", () => {
	const result = load();
	const piFile = join(root, "pi-codemode-collapsed.txt");
	const full = lines(3000);
	writeFileSync(piFile, full);
	const head = full.slice(0, 20_000).replace(/line 5 [x]+\n(line \d+ x+\n){10}/, "[REDACTED]\n");
	const tail = full.slice(-20_000);
	const body = `Warning: truncated output (original token count: ${Math.ceil(full.length / 4)})\nTotal output lines: 3001\n\n${head}…${Math.ceil((full.length - 40_000) / 4)} tokens truncated…${tail}\n\n[Full output: ${piFile} (read with offset/limit)]`;
	assert.ok(body.includes("[REDACTED]\nline 16 "));
	const out = result({ toolName: "codemode", toolCallId: "toolu_cm_collapsed", input: { code: "return x" }, content: text(body), details: { fullOutputPath: piFile } });
	const path = join(root, "sess-1", "toolu_cm_collapsed.txt");
	assert.equal(out.details.outputCap.path, path);
	assert.equal(readFileSync(path, "utf8"), body);
	exactRange(out.content[0].text, body);
});

test("sweep keeps the marker of a dir a session wrote to mid-sweep", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-out-sweep-"));
	const session = join(dir, "resumed");
	mkdirSync(session, { mode: 0o700 });
	writeFileSync(join(session, MARKER), "");
	writeFileSync(join(session, "toolu_1.txt"), "x");
	writeFileSync(join(session, "toolu_2.txt"), "x");
	age(session, 30);
	const unlink = fs.unlinkSync;
	let wrote = false;
	// The resumed session saves a result while the sweep is deleting.
	fs.unlinkSync = (path: fs.PathLike) => {
		if (!wrote) {
			wrote = true;
			writeFileSync(join(session, "toolu_3.txt"), "new");
		}
		return unlink(path);
	};
	syncBuiltinESMExports();
	try {
		sweep(dir, 7);
	} finally {
		fs.unlinkSync = unlink;
		syncBuiltinESMExports();
	}
	assert.ok(wrote);
	assert.deepEqual(readdirSync(session).sort(), [MARKER, "toolu_3.txt"]);
	// Once it is stale again, the next sweep removes it.
	age(session, 30);
	sweep(dir, 7);
	assert.equal(existsSync(session), false);
});
