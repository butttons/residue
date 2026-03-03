import { deriveSessionId } from "@residue/adapter/shared";
import { readdir, stat } from "fs/promises";
import { ok, okAsync, ResultAsync, safeTry } from "neverthrow";
import { join } from "path";
import { sync } from "@/commands/sync";
import { parseDate } from "@/lib/date";
import type { GitCommit } from "@/lib/git-log";
import {
	getCommitsInRange,
	parseSessionStartTime,
	resolveBranches,
} from "@/lib/git-log";
import type { PendingSession } from "@/lib/pending";
import {
	addSession,
	getPendingPath,
	getProjectRoot,
	readPending,
} from "@/lib/pending";
import type { CliError } from "@/utils/errors";
import { toCliError } from "@/utils/errors";
import { createLogger } from "@/utils/logger";

const log = createLogger("backfill");

type AgentName = "claude-code" | "pi" | "opencode";

type SessionFile = {
	path: string;
	agent: AgentName;
	startMs: number;
	endMs: number;
};

type SessionWindow = {
	file: SessionFile;
	linkedCommits: GitCommit[];
};

function home(): string {
	return process.env.HOME || process.env.USERPROFILE || "/";
}

/**
 * Convert a cwd path to an agent-specific project slug.
 * Both pi and claude-code replace path separators with dashes.
 * pi wraps in "--" prefix.
 */
function pathToSlug(opts: { cwd: string; agent: AgentName }): string {
	const parts = opts.cwd.split("/").filter(Boolean);
	const joined = parts.join("-");
	if (opts.agent === "pi") return `--${joined}--`;
	return `-${joined}`;
}

function agentSessionDir(opts: { agent: AgentName; cwd: string }): string {
	const slug = pathToSlug({ cwd: opts.cwd, agent: opts.agent });
	if (opts.agent === "pi") {
		return join(home(), ".pi", "agent", "sessions", slug);
	}
	if (opts.agent === "claude-code") {
		return join(home(), ".claude", "projects", slug);
	}
	// opencode: ~/.config/opencode/sessions/<slug>
	return join(home(), ".config", "opencode", "sessions", slug);
}

function listSessionFiles(opts: {
	agent: AgentName;
	dir: string;
}): ResultAsync<string[], CliError> {
	return ResultAsync.fromPromise(
		(async () => {
			const isExists = await Bun.file(opts.dir)
				.exists()
				.catch(() => false);
			if (!isExists) return [];
			const entries = await readdir(opts.dir);
			return entries
				.filter((e) => e.endsWith(".jsonl") || e.endsWith(".json"))
				.map((e) => join(opts.dir, e));
		})(),
		toCliError({
			message: `Failed to list session files for ${opts.agent}`,
			code: "IO_ERROR",
		}),
	);
}

function getFileTimes(
	path: string,
): ResultAsync<{ birthtimeMs: number; mtimeMs: number } | null, CliError> {
	return ResultAsync.fromPromise(
		stat(path)
			.then((s) => ({ birthtimeMs: s.birthtimeMs, mtimeMs: s.mtimeMs }))
			.catch(() => null),
		toCliError({ message: "Failed to stat file", code: "IO_ERROR" }),
	);
}

function formatTimestamp(epochMs: number): string {
	return new Date(epochMs).toISOString().replace("T", " ").slice(0, 19);
}

const BUFFER_MS = 60 * 60 * 1000; // 1 hour

export function backfill(opts: {
	agent?: string;
	since?: string;
	until?: string;
	isDryRun?: boolean;
}): ResultAsync<void, CliError> {
	return safeTry(async function* () {
		const projectRoot = yield* getProjectRoot();
		const pendingPath = yield* getPendingPath(projectRoot);
		const existingSessions = yield* readPending(pendingPath);

		const registeredPaths = new Set(existingSessions.map((s) => s.data_path));

		let sinceMs: number | undefined;
		let untilMs: number | undefined;

		if (opts.since) {
			const result = parseDate(opts.since);
			if (result.isErr()) return result;
			sinceMs = result.value * 1000;
		}
		if (opts.until) {
			const result = parseDate(opts.until);
			if (result.isErr()) return result;
			untilMs = result.value * 1000;
		}

		const agents: AgentName[] =
			opts.agent && ["claude-code", "pi", "opencode"].includes(opts.agent)
				? [opts.agent as AgentName]
				: ["claude-code", "pi", "opencode"];

		// Phase 1: discover unregistered session files
		const discovered: SessionFile[] = [];

		for (const agent of agents) {
			const dir = agentSessionDir({ agent, cwd: projectRoot });
			const files = yield* listSessionFiles({ agent, dir });

			for (const filePath of files) {
				if (registeredPaths.has(filePath)) continue;

				const times = yield* getFileTimes(filePath);
				if (times === null) continue;

				const startMs = parseSessionStartTime(filePath) ?? times.birthtimeMs;
				const endMs = times.mtimeMs;

				if (sinceMs !== undefined && endMs < sinceMs) continue;
				if (untilMs !== undefined && startMs > untilMs) continue;

				discovered.push({ path: filePath, agent, startMs, endMs });
			}
		}

		if (discovered.length === 0) {
			log.info("No unregistered session files found.");
			return ok(undefined);
		}

		log.info(`Found ${discovered.length} unregistered session file(s).`);
		log.info("");

		// Phase 2: match commits by timestamp window
		const earliestStart = Math.min(...discovered.map((f) => f.startMs));
		const latestEnd = Math.max(...discovered.map((f) => f.endMs));

		log.info(
			`Scanning git history from ${formatTimestamp(earliestStart)} to ${formatTimestamp(latestEnd)}...`,
		);

		let commits = yield* getCommitsInRange({
			sinceEpochSec: Math.floor((earliestStart - BUFFER_MS) / 1000),
			untilEpochSec: Math.ceil((latestEnd + BUFFER_MS) / 1000),
		});
		commits = yield* resolveBranches({ commits });

		log.info(`  ${commits.length} commit(s) in range`);
		log.info("");

		const windows: SessionWindow[] = discovered.map((file) => ({
			file,
			linkedCommits: commits.filter(
				(c) => c.timestamp >= file.startMs && c.timestamp <= file.endMs,
			),
		}));

		for (const w of windows) {
			const shortPath = w.file.path.split("/").slice(-1)[0];
			log.info(`  ${w.file.agent}  ${shortPath}`);
			if (w.linkedCommits.length === 0) {
				log.info("    -> (no matching commits)");
			} else {
				for (const c of w.linkedCommits) {
					log.info(`    -> ${c.sha.slice(0, 7)} ${c.message} [${c.branch}]`);
				}
			}
			log.info("");
		}

		if (opts.isDryRun) {
			const withCommits = windows.filter((w) => w.linkedCommits.length > 0);
			log.info(
				`[dry-run] Would register ${withCommits.length} session(s) and sync them.`,
			);
			return ok(undefined);
		}

		// Phase 3: add to pending and sync
		const toRegister = windows.filter((w) => w.linkedCommits.length > 0);

		if (toRegister.length === 0) {
			log.info("No sessions could be matched to commits. Nothing to sync.");
			return ok(undefined);
		}

		for (const w of toRegister) {
			const id = deriveSessionId(w.file.path);
			yield* addSession({
				path: pendingPath,
				session: {
					id,
					agent: w.file.agent,
					agent_version: "unknown",
					status: "ended",
					data_path: w.file.path,
					commits: w.linkedCommits.map((c) => ({
						sha: c.sha,
						branch: c.branch,
					})),
				},
			});
		}

		log.info(`Registered ${toRegister.length} session(s). Syncing...`);

		yield* sync();

		log.info("Backfill complete.");
		return ok(undefined);
	});
}
