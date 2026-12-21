/**
 * Cap long bash and codemode output in context: the head and tail, plus the path of
 * the full output on disk.
 *
 * Bash output is often most of the context an agent re-reads on each call, and a
 * few long results make up much of it: a 30 KB build log sent once is re-read on
 * every later call of the session. This keeps the first
 * HEAD_BYTES and the last TAIL_BYTES of a result over CAP_BYTES; a note in the gap
 * names the omitted lines, the file that holds them, and how to read it.
 *
 * - Applies when the result is first made (`tool_result`), never to an earlier
 *   result: a changed old message breaks the prompt cache.
 * - Pi's own truncation stays: when bash (2,000 lines or 50 KB) or codemode
 *   (`max_output_tokens`) already saved the full output, the head and tail come from
 *   the result pi made, the note names pi's file and the file's missing lines, and
 *   what pi put after its own note (bash's `Command exited with code N`) stays at the
 *   end, and nothing is saved twice. When an earlier extension changed the result so
 *   that pi's line numbers no longer fit (its shape, the line count of bash's window,
 *   or the start or end codemode kept), the result is saved and capped like any other.
 *   When pi's file is over READ_WHOLE_MAX, the result stays as pi made it.
 * - Left whole: results at or under CAP_BYTES, results with images, calls made by a
 *   codemode script (the script reads their structured value, not the text), codemode
 *   scripts that look up APIs (`api()`, `describeTool()`…: signatures are read whole)
 *   or set their own `max_output_tokens`, and every other tool (`read` already takes
 *   offset and limit; MCP and web tools cap their own output).
 * - Saved files live in /tmp/pi-out-<uid>/<session>/, dirs 0700 and files 0600,
 *   written never through a symlink. The default root, if this user's and writable by
 *   group or others, is made 0700 at the first save; any other dir that is a symlink,
 *   another user's, or writable by group or others is not used: a result that needs
 *   saving stays whole (one pi saved is still capped). The sweep skips a root that is
 *   not private. Session dirs this extension made (a marker file and `.txt` files,
 *   nothing else) are deleted after KEEP_DAYS, at the next session start; nothing
 *   else is.
 *
 * Only text already in the result reaches context, so an extension that masked it
 * earlier stays in effect. A saved file holds the result as it reached this
 * extension, and pi's own files hold raw output.
 */

import { closeSync, constants, fchmodSync, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ToolResultEvent } from "@earendil-works/pi-coding-agent";

export const CAP_BYTES = 8 * 1024;
export const HEAD_BYTES = 2 * 1024;
export const TAIL_BYTES = 5 * 1024 + 512;
/** Where saved output goes, one root per user; PI_OUT_DIR moves it (tests, evals). */
export const outRoot = () => process.env.PI_OUT_DIR || join(process.platform === "win32" ? tmpdir() : "/tmp", `pi-out-${userId()}`);
/** In each session dir this extension makes; the sweep deletes no dir without it. */
export const SESSION_MARKER = ".pi-output-cap";
export const KEEP_DAYS = 7;
/** Pi's saved full output larger than this stays as pi left it. */
const READ_WHOLE_MAX = 64 * 1024 * 1024;

const CAPPED_TOOLS = new Set(["bash", "codemode"]);
/** Codemode scripts whose output is API documentation the agent reads whole. */
const API_LOOKUP = /\b(api|describeTool|describeNamespace|searchTools)\s*\(/;
/** An explicit output budget on a codemode script's first line. */
const OWN_BUDGET = /^\s*\/\/\s*@options:.*"max_output_tokens"/;

type Text = { type: "text"; text: string };
type Block = ToolResultEvent["content"][number];

export type Cap = { text: string; totalBytes: number; totalLines: number; omittedLines: [number, number] | undefined; head: string; tail: string };
/**
 * Where a capped text sits in the full output it came from: the text starts at
 * `firstLine` of it and ends where it ends (pi's tail window), or holds its start and
 * end with a cut between them (codemode's head and tail).
 */
export type Span = { firstLine: number; totalLines: number; totalBytes: number };

/** Whether this result is one the cap applies to. */
export function applies(event: Pick<ToolResultEvent, "toolName" | "parentToolCallId" | "input" | "content">): boolean {
	if (!CAPPED_TOOLS.has(event.toolName) || event.parentToolCallId) return false;
	if (event.content.some((block) => block.type !== "text")) return false;
	if (event.toolName === "codemode") {
		const code = typeof event.input?.code === "string" ? event.input.code : "";
		if (OWN_BUDGET.test(code.split("\n", 1)[0] ?? "") || API_LOOKUP.test(code)) return false;
	}
	return textBytes(event.content) > CAP_BYTES;
}

export function textBytes(content: Block[]): number {
	let bytes = 0;
	for (const block of content) if (block.type === "text") bytes += Buffer.byteLength(block.text);
	return bytes;
}

/** `full` cut to its head and tail around a note naming `path`; `span` places it in a larger file. */
export function cap(full: string, path: string, span?: Span): Cap {
	const buf = Buffer.from(full);
	const ownLines = lineCount(buf);
	const totalBytes = span?.totalBytes ?? buf.length;
	const totalLines = span?.totalLines ?? ownLines;
	if (buf.length <= CAP_BYTES) return { text: full, totalBytes, totalLines, omittedLines: undefined, head: full, tail: "" };

	// Cut at line ends when a line end is near; a single huge line is cut mid-line.
	let headEnd = HEAD_BYTES;
	const headNl = buf.lastIndexOf(0x0a, HEAD_BYTES - 1);
	if (headNl >= HEAD_BYTES / 2) headEnd = headNl + 1;
	let tailStart = buf.length - TAIL_BYTES;
	const tailNl = buf.indexOf(0x0a, tailStart - 1);
	if (tailNl !== -1 && tailNl < buf.length - 1 && tailNl + 1 - tailStart < TAIL_BYTES / 2) tailStart = tailNl + 1;

	const head = utf8(buf.subarray(0, headEnd));
	const tail = utf8(buf.subarray(tailStart));
	// Lines of the full output: the head counts on from where the text starts, the tail back from its end.
	const before = (span?.firstLine ?? 1) - 1;
	let firstOmitted = before + countLines(buf, headEnd) + 1;
	const lastOmitted = totalLines - (ownLines - (countLines(buf, tailStart - 1) + 1));
	const ranges: [number, number][] = [];
	if (before > 0) {
		if (lastOmitted >= firstOmitted && firstOmitted <= before + 1) firstOmitted = 1;
		else ranges.push([1, before]);
	}
	if (lastOmitted >= firstOmitted) ranges.push([firstOmitted, lastOmitted]);
	const omitted = Math.max(0, totalBytes - Buffer.byteLength(head) - Buffer.byteLength(tail));
	const where = ranges.length ? `, lines ${ranges.map(([a, b]) => `${fmt(a)}-${fmt(b)}`).join(" and ")} of ${fmt(totalLines)}` : "";
	const read = ranges.length ? `read (offset ${ranges[0][0]}, limit)` : "read";
	const note =
		`[… ${fmt(omitted)} bytes omitted${where}. Full output (${fmt(totalBytes)} bytes): ${path} . ` +
		`Get the omitted part with ${read} or rg; never guess it. …]`;
	return {
		text: `${head}${head.endsWith("\n") ? "" : "\n"}${note}\n${tail}`,
		totalBytes,
		totalLines,
		omittedLines: ranges.at(-1),
		head,
		tail,
	};
}

/** Lines in `buf`: line feeds, plus a last line without one. */
function lineCount(buf: Buffer): number {
	return buf.length === 0 ? 0 : countLines(buf, buf.length) + (buf[buf.length - 1] === 0x0a ? 0 : 1);
}

/** Decode, dropping a character cut in half at either end. */
function utf8(bytes: Buffer): string {
	return bytes.toString("utf8").replace(/^\uFFFD+|\uFFFD+$/g, "");
}

/** Line feeds in `buf` before byte `end`. */
function countLines(buf: Buffer, end: number): number {
	let n = 0;
	for (let i = buf.indexOf(0x0a); i !== -1 && i < end; i = buf.indexOf(0x0a, i + 1)) n++;
	return n;
}

const fmt = (n: number) => n.toLocaleString("en-US");

/** A file name from a tool call id (`toolu_…`, `call_…|fc_…`; `call` when empty), with `suffix` for a later result with the same id. */
export function fileName(toolCallId: string, suffix = ""): string {
	return `${safeName(toolCallId || "call")}${suffix ? `-${suffix}` : ""}.txt`;
}

/** One path segment: no separators, never `.` or `..`. */
function safeName(id: string): string {
	const name = id.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 120);
	return name === "." || name === ".." ? name.replace(/\./g, "_") : name;
}

/** Pi's own saved full output for this result, when it made one. */
function savedByPi(details: unknown): string | undefined {
	const path = (details as { fullOutputPath?: unknown } | undefined)?.fullOutputPath;
	if (typeof path !== "string") return undefined;
	try {
		return statSync(path).isFile() ? path : undefined;
	} catch {
		return undefined;
	}
}

function userId(): string {
	const uid = process.getuid?.();
	if (uid !== undefined) return String(uid);
	try {
		return userInfo().username.replace(/[^A-Za-z0-9_.-]/g, "_") || "user";
	} catch {
		return "user";
	}
}

/**
 * Whether `path` is a real directory (not a symlink) of this user that no one else
 * can add to, rename in or delete from. Without uids (Windows) only the first holds.
 */
export function ownedDir(path: string): boolean {
	try {
		const st = lstatSync(path);
		if (!st.isDirectory()) return false;
		const uid = process.getuid?.();
		return uid === undefined || (st.uid === uid && (st.mode & 0o022) === 0);
	} catch {
		return false;
	}
}

/** Flags that are 0 where the platform lacks them (Windows). */
const O_NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const O_DIRECTORY = constants.O_DIRECTORY ?? 0;

/**
 * Make `path` a private dir of this user, or throw. With `fix` (only the default root,
 * whose name is this user's), a real dir of this user that group or others can write
 * to (a `mkdir` under umask 002 makes 0775) is made 0700 rather than refused. Any other
 * dir that is a symlink, another user's, or writable by group or others is refused.
 */
export function privateDir(path: string, fix: boolean): void {
	mkdirSync(path, { recursive: true, mode: 0o700 });
	const uid = process.getuid?.();
	if (fix && uid !== undefined && !ownedDir(path)) {
		// Through a descriptor that refuses a symlink, so the chmod lands on the dir checked.
		const fd = openSync(path, constants.O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
		try {
			const st = fstatSync(fd);
			if (st.isDirectory() && st.uid === uid) fchmodSync(fd, 0o700);
		} finally {
			closeSync(fd);
		}
	}
	if (!ownedDir(path)) throw new Error(`${path} is not a private dir of this user`);
}

/**
 * Write (or with `append`, create or append to) a file of this user only: never
 * through a symlink, and never into a file with another link or owner. Mode 0600.
 */
function writePrivate(path: string, data: string, append = false, exclusive = false): void {
	const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | O_NOFOLLOW | (append ? constants.O_APPEND : 0) | (exclusive ? constants.O_EXCL : 0), 0o600);
	try {
		const st = fstatSync(fd);
		const uid = process.getuid?.();
		if (!st.isFile() || st.nlink !== 1 || (uid !== undefined && st.uid !== uid)) throw new Error(`${path} is not a private file of this user`);
		if (uid !== undefined) fchmodSync(fd, 0o600);
		if (!append) ftruncateSync(fd, 0);
		if (data) writeFileSync(fd, data);
	} finally {
		closeSync(fd);
	}
}

/** A session dir this extension made, untouched for `days`, holding only its marker and `.txt` files. */
function staleSessionDir(dir: string, days: number, now: number): string[] | undefined {
	if (!ownedDir(dir) || now - lstatSync(dir).mtimeMs <= days * 86_400_000) return undefined;
	const names = readdirSync(dir);
	if (!names.includes(SESSION_MARKER)) return undefined;
	const uid = process.getuid?.();
	for (const name of names) {
		if (name !== SESSION_MARKER && !name.endsWith(".txt")) return undefined;
		const st = lstatSync(join(dir, name));
		if (!st.isFile() || (uid !== undefined && st.uid !== uid)) return undefined;
	}
	return names;
}

/** Delete session dirs this extension made under `root` and left untouched for `days`; nothing else. */
export function sweep(root: string, days: number, now = Date.now()): void {
	if (!ownedDir(root)) return;
	let names: string[];
	try {
		names = readdirSync(root);
	} catch {
		return;
	}
	for (const name of names) {
		const dir = join(root, name);
		try {
			const files = staleSessionDir(dir, days, now);
			if (!files) continue;
			for (const file of files) if (file !== SESSION_MARKER) unlinkSync(join(dir, file));
			// The marker goes last, once the dir holds nothing else, so a dir left behind stays sweepable.
			if (readdirSync(dir).some((file) => file !== SESSION_MARKER)) continue;
			unlinkSync(join(dir, SESSION_MARKER));
			try {
				// Not recursive: a file added since the check keeps the dir.
				rmdirSync(dir);
			} catch (error) {
				writePrivate(join(dir, SESSION_MARKER), "", true);
				throw error;
			}
		} catch {
			// Another session may sweep the same dir.
		}
	}
}

/** Codemode's cut between the head and tail it kept. */
const CODEMODE_CUT = /…\d+ tokens truncated…/;
const CODEMODE_PREFIX = /^Warning: truncated output \(original token count: \d+\)\nTotal output lines: \d+\n\n/;
const BASH_NOTICE = /^\n\n\[Showing (?:lines (\d+)-(\d+) of \d+(?: \([^)\n]*\))?|last [^\n\]]* of line \d+ \(line is [^)\n]*\))$/;

/**
 * The output pi kept in a result it truncated, without pi's note, what followed the
 * note, and for bash the number of lines pi's note says it kept; undefined when the
 * result does not have pi's shape.
 */
export function piWindow(text: string, piPath: string): { text: string; fromStart: boolean; after: string; lines?: number } | undefined {
	const prefix = CODEMODE_PREFIX.exec(text);
	if (prefix) {
		const notice = `\n\n[Full output: ${piPath} (read with offset/limit)]`;
		const at = text.lastIndexOf(notice);
		if (at >= prefix[0].length) return { text: text.slice(prefix[0].length, at), fromStart: true, after: text.slice(at + notice.length) };
		return undefined;
	}
	const at = text.lastIndexOf("\n\n[Showing ");
	const end = `. Full output: ${piPath}]`;
	const close = at === -1 ? -1 : text.indexOf(end, at);
	const notice = close === -1 ? null : BASH_NOTICE.exec(text.slice(at, close));
	if (!notice) return undefined;
	// `lines A-B` kept B-A+1 lines; `last …KB of line N` kept part of one.
	const lines = notice[1] ? Number(notice[2]) - Number(notice[1]) + 1 : 1;
	return { text: text.slice(0, at), fromStart: false, after: text.slice(close + end.length), lines };
}

/**
 * The capped content of a result, or undefined to leave it whole. Short leading
 * blocks (codemode's `Script completed` header) stay; the rest is capped as one text.
 * Only text already in the result is shown: pi's saved file gives the note its path
 * and line numbers, never text.
 */
export function capResult(blocks: Text[], piPath: string | undefined, save: (full: string) => string): { content: Text[]; path: string; totalBytes: number } | undefined {
	let keep = 0;
	let keptBytes = 0;
	while (keep < blocks.length - 1 && keptBytes + Buffer.byteLength(blocks[keep].text) <= 1024) keptBytes += Buffer.byteLength(blocks[keep++].text);
	const rest = blocks.slice(keep).map((block) => block.text).join("\n");
	const result = (text: string, path: string, totalBytes: number) => ({ content: [...blocks.slice(0, keep), { type: "text" as const, text }], path, totalBytes });
	if (piPath) {
		const totalBytes = statSync(piPath).size;
		if (totalBytes > READ_WHOLE_MAX) return undefined;
		const window = piWindow(rest, piPath);
		const windowLines = window && lineCount(Buffer.from(window.text));
		// An earlier extension that added or removed lines in pi's window would make the line numbers wrong.
		if (window && (window.lines === undefined || window.lines === windowLines)) {
			const file = readFileSync(piPath);
			const totalLines = lineCount(file);
			const firstLine = window.fromStart ? 1 : Math.max(1, totalLines - windowLines! + 1);
			const capped = cap(window.text, piPath, { firstLine, totalLines, totalBytes });
			if (capped.text === window.text) return undefined;
			// Codemode's own cut must fall in the part left out, and codemode keeps the file's own start and
			// end, so a head or tail that differs from it was changed by an earlier extension: either way the
			// line numbers would be wrong.
			if (!CODEMODE_CUT.test(capped.text) && (!window.fromStart || sameEnds(file, capped.head, capped.tail))) {
				return result(capped.text + window.after, piPath, capped.totalBytes);
			}
		}
		// Not pi's shape (another extension rewrote it, or pi changed it): cap it as any other result.
	}
	const path = save(rest);
	const capped = cap(rest, path);
	if (capped.text === rest) return undefined;
	return result(capped.text, path, capped.totalBytes);
}

/** Whether `file` starts with `head` and ends with `tail`. */
function sameEnds(file: Buffer, head: string, tail: string): boolean {
	const h = Buffer.from(head);
	const t = Buffer.from(tail);
	return h.length + t.length <= file.length && file.subarray(0, h.length).equals(h) && file.subarray(file.length - t.length).equals(t);
}

export default function (pi: ExtensionAPI) {
	pi.on("session_start", () => {
		setTimeout(() => sweep(outRoot(), KEEP_DAYS), 5_000).unref?.();
	});

	pi.on("tool_result", (event, ctx) => {
		if (!applies(event)) return;
		const save = (full: string) => {
			const root = outRoot();
			privateDir(root, !process.env.PI_OUT_DIR);
			const dir = join(root, safeName(ctx.sessionManager.getSessionId() || "unknown"));
			privateDir(dir, false);
			writePrivate(join(dir, SESSION_MARKER), "", true);
			// A new file each time: a reused or empty call id never overwrites the file an earlier note names.
			for (let suffix = ""; ; suffix = randomUUID().slice(0, 8)) {
				const path = join(dir, fileName(event.toolCallId, suffix));
				try {
					writePrivate(path, full, false, true);
					return path;
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
				}
			}
		};
		let result: ReturnType<typeof capResult>;
		try {
			result = capResult(event.content as Text[], savedByPi(event.details), save);
		} catch {
			// No disk, no cap: the agent keeps the whole result rather than lose part of it.
			return;
		}
		if (!result) return;
		return {
			content: result.content,
			details: { ...(event.details as object | undefined), outputCap: { path: result.path, totalBytes: result.totalBytes, shownBytes: textBytes(result.content) } },
		};
	});
}
