/**
 * What the model sees of one bash command, with pi alone and with pi-output-cap.
 *
 *   npm run demo -- '<command>'
 *
 * Runs a real pi session twice. A scripted model (pi's faux provider, so no API key)
 * calls `bash` once with the command; the demo prints the tool result exactly as
 * the next model request carries it.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";

const command =
	process.argv[2] ??
	`for i in $(seq 1 3000); do echo "ok $i - case $i passed"; done; echo "not ok 3001 - parser rejects empty input"; exit 1`;
const agentDir = mkdtempSync(join(tmpdir(), "pi-output-cap-demo-"));

async function seen(extensions: string[]): Promise<string> {
	const faux = fauxProvider({ provider: `demo-${extensions.length}` });
	let text = "";
	faux.setResponses([
		fauxAssistantMessage([fauxToolCall("bash", { command })], { stopReason: "toolUse" }),
		(context) => {
			const result = context.messages.find((m) => m.role === "toolResult");
			text = result?.role === "toolResult" ? result.content.map((c) => (c.type === "text" ? c.text : "")).join("\n") : "";
			return fauxAssistantMessage("done");
		},
	]);
	const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null, modelsStorePath: join(agentDir, "models-store.json"), refreshOnCreate: false });
	modelRuntime.registerNativeProvider(faux.provider);
	const settingsManager = SettingsManager.inMemory();
	const cwd = process.cwd();
	const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, additionalExtensionPaths: extensions, noSkills: true, noPromptTemplates: true, noContextFiles: true });
	await resourceLoader.reload();
	const { session } = await createAgentSession({ cwd, agentDir, modelRuntime, model: faux.getModel(), settingsManager, resourceLoader, sessionManager: SessionManager.inMemory(cwd), tools: ["bash"] });
	await session.prompt("run it");
	session.dispose();
	return text;
}

const show = (label: string, text: string) => {
	const lines = text.split("\n");
	// The first and last lines, and the notes pi and this extension put in between.
	const notes = lines.map((l, i) => [l, i] as const).filter(([l, i]) => i >= 3 && i < lines.length - 4 && /^\[(…|Showing)/.test(l));
	const brief: string[] = [];
	let at = 0;
	for (const [l, i] of [...lines.slice(0, 3).map((l, i) => [l, i] as const), ...notes, ...lines.slice(-4).map((l, i) => [l, lines.length - 4 + i] as const)]) {
		if (i < at) continue;
		if (i > at) brief.push(`  (${i - at} lines)`);
		brief.push(l);
		at = i + 1;
	}
	console.log(`--- ${label}: ${Buffer.byteLength(text).toLocaleString("en-US")} bytes, ${lines.length.toLocaleString("en-US")} lines ---`);
	console.log(brief.map((l) => (l.length > 300 ? `${l.slice(0, 300)}…` : l)).join("\n"));
	console.log();
};

try {
	console.log(`$ ${command}\n`);
	show("pi alone", await seen([]));
	show("with pi-output-cap", await seen([join(import.meta.dirname, "../src/output-cap.ts")]));
} finally {
	rmSync(agentDir, { recursive: true, force: true });
}
