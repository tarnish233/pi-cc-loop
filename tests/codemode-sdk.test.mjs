/** Run the real Pi SDK and Codemode sandbox with a scripted, offline provider. */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { extensionDir, findPiInstall, siblingExtensionDir } from "./helpers.mjs";

const siblings = ["pi-cc-monitor", "pi-cc-todo"];
const siblingEntries = siblings.map(name => path.join(siblingExtensionDir(name), "index.ts"));
const missing = siblings.filter(name => !fs.existsSync(siblingExtensionDir(name)));
const tools = ["cron_list", "monitor_list", "todo"];
const model = {
	type: "chat", id: "scripted", name: "Scripted", api: "openai-completions", provider: "codemode-test",
	baseUrl: "http://127.0.0.1:1", reasoning: false, input: ["text"], contextWindow: 128000, maxTokens: 1024,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

function responseStream(content, stopReason) {
	const message = {
		role: "assistant", api: model.api, provider: model.provider, model: model.id, content, stopReason, timestamp: Date.now(),
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { ...model.cost, total: 0 } },
	};
	return {
		async *[Symbol.asyncIterator]() {
			yield { type: "start", partial: { ...message, content: [], stopReason: "pending" } };
			yield { type: "done", reason: stopReason, message };
		},
		async result() { return message; },
	};
}

for (const mode of ["on", "only"]) {
	test(`real Codemode (${mode}) discovers and calls Loop, Monitor and Todo`, {
		skip: missing.length > 0 && `check out ${missing.join(" and ")} alongside pi-cc-loop`,
		timeout: 20000,
	}, async t => {
		const install = findPiInstall();
		const [major, minor] = install.versions.at(-1).split(".").map(Number);
		// Pi 1.9 added api() and spelling aliases; keep testing the older discovery API on the floor.
		const hasApi = major > 1 || (major === 1 && minor >= 9);
		const code = `
const declarations = ${hasApi ? `await api("cron_list", "monitor_list", "todo")` : `JSON.stringify(await Promise.all(${JSON.stringify(tools)}.map(name => describeTool(name))))`};
const cron = await tools.${hasApi ? "CronList" : "cron_list"}({});
const monitor = await tools.${hasApi ? "MONITOR_LIST" : "monitor_list"}({});
const todo = await tools.todo({ action: "list" });
return { declarations, cron, monitor, todo, wakeupCallable: ALL_TOOLS.some(tool => tool.name === "schedule_wakeup") };
`;
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cc-codemode-"));
		const cwd = path.join(root, "project"), agentDir = path.join(root, "agent");
		const env = {
			PI_CODING_AGENT_DIR: agentDir, PI_CC_CONFIG_FILE: path.join(agentDir, "pi-cc.json"),
			PI_OFFLINE: "1", XDG_CONFIG_HOME: path.join(root, "config"),
		};
		const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
		let session, runtime;
		t.after(async () => {
			try {
				await session?.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
			} finally {
				session?.dispose();
				runtime?.unregisterProvider(model.provider);
				for (const [key, value] of Object.entries(previous)) {
					if (value === undefined) delete process.env[key];
					else process.env[key] = value;
				}
				fs.rmSync(root, { recursive: true, force: true });
			}
		});
		fs.mkdirSync(cwd);
		fs.mkdirSync(agentDir);
		Object.assign(process.env, env);
		const { createAgentSession, createCodemodeExtension, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } =
			await import(pathToFileURL(install.piCodingAgent).href);
		const { getCurrentTools } = await import(pathToFileURL(path.join(install.root, "@earendil-works/pi-ai/dist/index.js")).href);
		const settingsManager = SettingsManager.inMemory({ cacheWarming: "off", compaction: { enabled: false }, retry: { enabled: false } });
		runtime = await ModelRuntime.create({ authPath: path.join(agentDir, "auth.json"), modelsPath: null, refreshOnCreate: false });
		let requests = 0, declared;
		runtime.registerProvider(model.provider, {
			api: model.api, baseUrl: model.baseUrl, apiKey: "offline-fixture", models: [model],
			streamSimple(_model, context) {
				assert.ok(requests < 2, "unexpected additional provider request");
				if (requests === 0) declared = getCurrentTools(context.messages).map(tool => tool.name);
				return requests++ === 0
					? responseStream([{ type: "toolCall", id: "codemode-check", name: "codemode", arguments: { code } }], "toolUse")
					: responseStream([{ type: "text", text: "Codemode check complete" }], "stop");
			},
		});
		const resourceLoader = new DefaultResourceLoader({
			cwd, agentDir, settingsManager,
			additionalExtensionPaths: [path.join(extensionDir, "index.ts"), ...siblingEntries],
			extensionFactories: [createCodemodeExtension({ mode })],
			noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
		});
		await resourceLoader.reload();
		assert.deepEqual(resourceLoader.getExtensions().errors, []);
		({ session } = await createAgentSession({
			cwd, agentDir, settingsManager, resourceLoader, model, modelRuntime: runtime,
			sessionManager: SessionManager.inMemory(cwd), noTools: true,
		}));
		const errors = [];
		await session.bindExtensions({ mode: "print", onError: error => errors.push(error) });
		session.setActiveToolsByName(["codemode", "schedule_wakeup", ...tools]);
		assert.ok(session.getActiveToolNames().includes("schedule_wakeup"));
		assert.ok(!session.getCallableToolNames().includes("schedule_wakeup"));

		await session.prompt("List the scheduled jobs, observations, and todos without changing them.");
		assert.deepEqual(errors, []);
		assert.equal(requests, 2, session.messages.findLast(message => message.role === "assistant")?.errorMessage);
		assert.ok(declared.includes("codemode") && declared.includes("schedule_wakeup"), `declared: ${JSON.stringify(declared)}`);
		for (const name of tools) assert.equal(declared.includes(name), mode === "on", `${name} direct exposure`);
		const result = session.messages.find(message => message.role === "toolResult" && message.toolCallId === "codemode-check");
		assert.ok(result, "the scripted Codemode call completed");
		const output = result.content.map(block => block.text ?? "").join("\n");
		assert.equal(result.isError, false, output);
		const value = JSON.parse(output.trimEnd().split("\n").at(-1));
		for (const name of tools) assert.match(value.declarations, new RegExp(`\\b${name}\\b`, "i"));
		assert.deepEqual(value.cron, { jobs: [] });
		assert.deepEqual(value.monitor, { monitors: [] });
		assert.equal(typeof value.todo, "string");
		assert.equal(value.wakeupCallable, false);
	});
}
