import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import test from "node:test";
import { createCron, makeHarness, start } from "./harness.mjs";

test("cron_list summarizes empty, single-job, and mixed job results without changing structured jobs", async (t) => {
	const originalCwd = process.cwd();
	const h = makeHarness();
	t.after(async () => {
		try {
			await h.handlers.get("session_shutdown")?.({ reason: "quit" }, h.ctx);
		} finally {
			process.chdir(originalCwd);
			rmSync(h.ctx.cwd, { recursive: true, force: true });
		}
	});
	await start(h);

	async function list() {
		const result = await h.tools.get("cron_list").execute("list", {}, undefined, undefined, h.ctx);
		assert.deepEqual(result.details, result.structuredContent);
		return { lines: result.content[0].text.split("\n"), jobs: result.structuredContent.jobs };
	}

	assert.deepEqual(await list(), {
		lines: ["Session-only jobs: 0", "Durable jobs: 0"],
		jobs: [],
	});

	const session = await createCron(h, { cron: "*/5 * * * *", prompt: "check the deploy" });
	const single = await list();
	assert.equal(single.lines.length, 2);
	assert.equal(single.lines[0], "Scheduled jobs: 1 (session-only: 1, durable: 0)");
	assert.ok(single.lines[1].startsWith(session.id + "  cron */5 * * * *  "));
	assert.ok(single.lines[1].endsWith("  check the deploy"));
	assert.deepEqual(single.jobs.map((job) => [job.id, job.durable]), [[session.id, false]]);

	const durable = await createCron(h, { cron: "0 9 * * *", prompt: "morning report", durable: true });
	const mixed = await list();
	assert.equal(mixed.lines[0], "Scheduled jobs: 2 (session-only: 1, durable: 1)");
	assert.deepEqual(mixed.lines.slice(1).map((line) => line.split("  ", 1)[0]), mixed.jobs.map((job) => job.id));
	assert.deepEqual(Object.fromEntries(mixed.jobs.map((job) => [job.id, job.durable])), {
		[session.id]: false,
		[durable.id]: true,
	});
});
