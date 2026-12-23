# pi-output-cap

A [pi](https://pi.dev) extension that keeps long `bash` and `codemode` results out of context: the model sees the first 2 KB and the last 5.5 KB of a result over 8 KB, with a note in the gap that names the missing lines and a file that holds the whole output.

## Why

pi's `bash` tool keeps up to 50 KB (2,000 lines) of every result in context, and each later model call in the session reads it again. A build log or a `git log` sent once is paid for on every turn after it.

We replayed 5,148 real long outputs of `bash` and `codemode` calls, from four days of coding-agent sessions, through `bash` in pi 1.10.0. These are the tokens each result left in context (o200k tokenizer):

| output size | pi alone, mean | with pi-output-cap, mean |
|---|---|---|
| 8-50 KB (4,863 outputs) | 4,278 | 2,225 (−48%) |
| over 50 KB or 2,000 lines (285 outputs) | 12,789 | 2,508 (−80%) |

What the model needs from a long result is usually at its ends: the command's first lines, and the last error, summary or `Command exited with code N`. Both ends stay, and the note says how to read the rest.

## Install

```bash
pi install git:github.com/pratikgajjar/pi-output-cap
```

It has no settings. Restart pi, or run `/reload`.

## Example

`npm run demo` runs a real pi session twice, once without the extension and once with it. A scripted model (pi's faux provider, so no API key is needed) calls `bash` once. The demo prints the tool result as the next model request carries it, with long runs of lines elided:

```text
$ git clone https://github.com/pratikgajjar/pi-output-cap && cd pi-output-cap && npm ci && npm run demo

$ for i in $(seq 1 3000); do echo "ok $i - case $i passed"; done; echo "not ok 3001 - parser rejects empty input"; exit 1

--- pi alone: 51,304 bytes, 1,899 lines ---
ok 1107 - case 1107 passed
ok 1108 - case 1108 passed
ok 1109 - case 1109 passed
  (1892 lines)

[Showing lines 1107-3001 of 3001 (50.0KB limit). Full output: /tmp/pi-bash-69c2646ba50eee26.log]

Command exited with code 1

--- with pi-output-cap: 7,890 bytes, 286 lines ---
ok 1107 - case 1107 passed
ok 1108 - case 1108 passed
ok 1109 - case 1109 passed
  (72 lines)
[… 71,173 bytes omitted, lines 1-1,106 and 1,182-2,793 of 3,001. Full output (78,827 bytes): /tmp/pi-bash-43d0f6a9731d5a0c.log . Get the omitted part with read (offset 1, limit) or rg; never guess it. …]
  (206 lines)
ok 3000 - case 3000 passed
not ok 3001 - parser rejects empty input

Command exited with code 1
```

pi had already cut this output to its last 50 KB and saved the whole of it, so the note points to pi's file and also names the lines pi left out (1-1,106). Run `npm run demo -- '<your command>'` to try your own.

## How it compares

All four were run on the same inputs, through the same real pi session, with each package's default settings: pi-rtk-optimizer 0.9.0 and context-mode 2.2.23. The first-and-last-characters rows use a sample of 400 outputs of 8-50 KB.

| | pi alone | **pi-output-cap** | [pi-rtk-optimizer](https://www.npmjs.com/package/pi-rtk-optimizer) | [context-mode](https://www.npmjs.com/package/context-mode) |
|---|---|---|---|---|
| tokens per 8-50 KB result (mean) | 4,278 | **2,225** | 3,136 | 119 |
| tokens per result over 50 KB (mean) | 12,789 | **2,508** | 3,774 | 109 |
| tokens it adds to every request | 0 | **0** | 0 | 1,865 (9 tools and instructions) |
| result keeps the output's first 60 characters | 100% | **100%** | 100% | 0.5% |
| result keeps the output's last 60 characters | 100% | **100%** | 50% | 3.5% |
| a file with the full output is named, for 8-50 KB | no | **yes** | no | no (it is indexed for its `ctx_search` tool) |
| a failing `tsc` run (103 errors): errors in context with no extra call | all 103, and the exit code | **42, and the exit code** | 63, no exit code | none: one `ctx_search` call (+434-592 tokens) |

- **pi alone** keeps the last 50 KB or 2,000 lines, and saves a file only when it cuts. You can't make the limit smaller in settings.
- **pi-rtk-optimizer** cuts at 12,000 characters and keeps only the start, so the tail (the final error, the exit code) is lost, and nothing points to the rest. It also rewrites commands through [rtk](https://github.com/rtk-ai/rtk) and compacts git, test and linter output, which this extension doesn't do.
- **context-mode** cuts much harder: about 120 tokens per long result. It keeps a few unusual lines, indexes the rest for search, and adds tools for sandboxed runs and session memory. The cost is 1,865 tokens on every request, and a search call before the model sees most of a result. If you want the fewest tokens and accept that workflow, use context-mode. If you want pi's own cap, tighter, with both ends shown as they are and no new tools, use this.

## What it does

- A `bash` or `codemode` result over 8 KB becomes its first 2 KB and its last 5.5 KB, with the note between them. Cuts land on line ends when one is close by.
- It runs only when a result is first made. Earlier messages never change, so the prompt cache keeps working.
- If pi already cut the output and saved it to a file (bash over 2,000 lines or 50 KB, or codemode's `max_output_tokens`), the head and tail come from what pi kept. The note points to pi's file and names the lines of it that are missing; for bash, that includes the lines before pi's window. Anything pi put after its own note, such as bash's `Command exited with code N`, stays at the end. Nothing is saved twice, and the model sees one note, not two. There are three exceptions:
  - If an earlier extension changed the result so that pi's line numbers no longer fit (it reshaped pi's note, added or removed lines in bash's window, or changed the start or end codemode kept), the result is saved and capped like any other, and the note points to that file.
  - If pi's file is over 64 MB, the result stays as pi made it.
  - If bash times out, is aborted or killed by a signal, or pi could not save its file, pi's result names no saved file, so the result is saved again and the model sees both notes (see Limits).
- These stay whole:
  - results of 8 KB or less
  - results with images
  - tool calls made from inside a codemode script
  - codemode scripts that look up APIs (`api()`, `describeTool()`, `describeNamespace()`, `searchTools()`)
  - codemode scripts that set their own `// @options: {"max_output_tokens": …}`
  - every other tool
- The result's `details.outputCap` holds `{ path, totalBytes, shownBytes }`.
- If saving the file fails, the result stays whole.

## Saved files

Full outputs go to `/tmp/pi-out-<uid>/<session id>/<tool call id>.txt` (`call` when the id is empty; a later result with the same id gets a random suffix, `<id>-1a2b3c4d.txt`), one root per user. Directories are created with mode `0700` and files with `0600`, and a file is never written through a symlink or into a file with a second link.

If the default root already exists, is yours, and group or others can write to it (a `mkdir` under umask `002` makes `0775`), the first save makes it `0700`. No other directory is chmodded. A `PI_OUT_DIR` or session directory that group or others can write to, a symlink, or another user's directory is not used: a result pi already saved is still capped and points to pi's file (unless an exception above applies), and any other result stays whole. A `PI_OUT_DIR` that others can only read (`0755`) is used as it is.

When a session starts, the extension removes the session directories it made (they hold a `.pi-output-cap` marker file and only `.txt` files) that haven't changed in 7 days. Nothing else in the root is touched, so `PI_OUT_DIR` can point at a directory that holds other files.

Only text that is already in the result reaches the model: the head and tail never come from pi's raw file. So with an extension that masks secrets in tool results, the context stays masked whether it loads before or after this one. The file this extension saves holds the result as it reached it: masked only if the masker loads first. pi's own files hold raw output.

## Options

There are no settings. The only knob is one environment variable:

| Variable | Default | Effect |
|---|---|---|
| `PI_OUT_DIR` | `/tmp/pi-out-<uid>` | Where saved outputs go |

The size limits are exported constants (`CAP_BYTES`, `HEAD_BYTES`, `TAIL_BYTES`, `KEEP_DAYS`), not settings.

## Limits

- The sizes are fixed: 8 KB, cut to 2 KB + 5.5 KB.
- When the answer is in the part left out, the model has to fetch it: one or two more calls (often a `grep`, then a `read` of the file). In a six-task agent eval (each run twice, the real outputs replayed), every answer was right with and without the cap. When the answer was at the end, the task used 65% fewer input tokens (8,457 vs 24,228). When it was in the middle, four of five tasks used more input tokens (for example 15,499 vs 9,118); the fifth used about the same. The cap pays off over a session, where the cut output would otherwise be read again on every later call.
- When pi has already cut a bash result, the head comes from pi's window, not from the output's first line (pi keeps only the end). The note names those earlier lines, and `read` gets them.
- A line over about 1 KB where the head is cut, or about 2.75 KB where the tail starts, is cut in the middle; the note counts it as omitted.
- If bash times out, is aborted or killed by a signal after pi cut its output, or pi could not save its file, pi's result carries no saved-file path. This extension then saves the result again and caps it like any other, so the model sees pi's note inside the kept tail and this extension's note, with line numbers counted in what pi kept.
- If pi's saved file is over 64 MB, the result stays as pi made it: up to 50 KB.
- It changes `bash` and `codemode` only. `read`, `grep` and MCP tools keep their own limits.
- Saved files stay on disk for 7 days after the session's last save; `/tmp` may be cleared sooner.

## Develop

```bash
npm ci
npm run typecheck
npm test
npm run demo
```

Needs Node 22.19 or newer: the tests run `.ts` files directly with `node --test`.

## License

MIT
