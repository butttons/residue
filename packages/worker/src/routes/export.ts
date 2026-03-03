import { Hono } from "hono";
import { createPresignedGetUrl } from "../lib/presign";
import type { AppEnv } from "../types";

const exportRoutes = new Hono<AppEnv>();

exportRoutes.get("/sessions", async (c) => {
	const agent = c.req.query("agent") || undefined;
	const org = c.req.query("org") || undefined;
	const repo = c.req.query("repo") || undefined;
	const sinceParam = c.req.query("since");
	const untilParam = c.req.query("until");
	const sessionIdsParam = c.req.query("session_ids");

	const since = sinceParam ? Number(sinceParam) : undefined;
	const until = untilParam ? Number(untilParam) : undefined;
	const sessionIds = sessionIdsParam
		? sessionIdsParam.split(",").filter(Boolean)
		: undefined;

	if (sinceParam && isNaN(since!)) {
		return c.json({ error: "Invalid 'since' parameter" }, 400);
	}
	if (untilParam && isNaN(until!)) {
		return c.json({ error: "Invalid 'until' parameter" }, 400);
	}

	const result = await c.var.DL.sessions.exportAll({
		agent,
		org,
		repo,
		since,
		until,
		sessionIds,
	});

	if (result.isErr) {
		return c.json({ error: "Failed to export sessions" }, 500);
	}

	return c.json({ sessions: result.value }, 200);
});

exportRoutes.get("/commits", async (c) => {
	const org = c.req.query("org") || undefined;
	const repo = c.req.query("repo") || undefined;
	const sinceParam = c.req.query("since");
	const untilParam = c.req.query("until");
	const sessionIdsParam = c.req.query("session_ids");

	const since = sinceParam ? Number(sinceParam) : undefined;
	const until = untilParam ? Number(untilParam) : undefined;
	const sessionIds = sessionIdsParam
		? sessionIdsParam.split(",").filter(Boolean)
		: undefined;

	if (sinceParam && isNaN(since!)) {
		return c.json({ error: "Invalid 'since' parameter" }, 400);
	}
	if (untilParam && isNaN(until!)) {
		return c.json({ error: "Invalid 'until' parameter" }, 400);
	}

	const result = await c.var.DL.commits.exportAll({
		org,
		repo,
		since,
		until,
		sessionIds,
	});

	if (result.isErr) {
		return c.json({ error: "Failed to export commits" }, 500);
	}

	return c.json({ commits: result.value }, 200);
});

exportRoutes.get("/sessions/:id/download-url", async (c) => {
	const id = c.req.param("id");

	const {
		R2_ACCESS_KEY_ID,
		R2_SECRET_ACCESS_KEY,
		R2_ACCOUNT_ID,
		R2_BUCKET_NAME,
	} = c.env;

	if (
		!R2_ACCESS_KEY_ID ||
		!R2_SECRET_ACCESS_KEY ||
		!R2_ACCOUNT_ID ||
		!R2_BUCKET_NAME
	) {
		return c.json({ error: "R2 credentials not configured" }, 500);
	}

	const sessionResult = await c.var.DL.sessions.getById(id);
	if (sessionResult.isErr) {
		return c.json({ error: "Failed to fetch session" }, 500);
	}
	if (!sessionResult.value) {
		return c.json({ error: "Session not found" }, 404);
	}

	const r2Key = sessionResult.value.r2_key;
	const searchR2Key = `search/${id}.txt`;

	const presignOpts = {
		accountId: R2_ACCOUNT_ID,
		accessKeyId: R2_ACCESS_KEY_ID,
		secretAccessKey: R2_SECRET_ACCESS_KEY,
		bucketName: R2_BUCKET_NAME,
		expiresIn: 3600,
	};

	const [url, searchUrl] = await Promise.all([
		createPresignedGetUrl({ ...presignOpts, key: r2Key }),
		createPresignedGetUrl({ ...presignOpts, key: searchR2Key }),
	]);

	return c.json(
		{ url, r2_key: r2Key, search_url: searchUrl, search_r2_key: searchR2Key },
		200,
	);
});

export { exportRoutes };
