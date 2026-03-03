import { stat } from "fs/promises";
import { ok, ResultAsync, safeTry } from "neverthrow";
import type { GitCommit } from "@/lib/git-log";
import {
	getCommitsInRange,
	parseBranchFromRefs,
	parseSessionStartTime,
	resolveBranches,
} from "@/lib/git-log";

import type { CommitRef, PendingSession } from "@/lib/pending";
import {
	getPendingPath,
	getProjectRoot,
	readPending,
	writePending,
} from "@/lib/pending";
import type { CliError } from "@/utils/errors";
import { toCliError } from "@/utils/errors";
import { createLogger } from "@/utils/logger";

const log = createLogger("doctor");

type FileTimes = {
	birthtimeMs: number;
	mtimeMs: number;
};

/**
 * Get file birthtime and mtime as epoch ms. Returns null if the file doesn't exist.
 */
function getFileTimes(path: string): ResultAsync<FileTimes | null, CliError> {
	return ResultAsync.fromPromise(
		stat(path)
			.then((s) => ({ birthtimeMs: s.birthtimeMs, mtimeMs: s.mtimeMs }))
			.catch(() => null),
		toCliError({ message: "Failed to stat file", code: "IO_ERROR" }),
	);
}

type SessionWindow = {
	session: PendingSession;
	startTime: number;
	endTime: number;
};

type DoctorResult = {
	session: PendingSession;
	linkedCommits: GitCommit[];
};

function formatTimestamp(epochMs: number): string {
	const d = new Date(epochMs);
	const month = d.toLocaleString("en-US", {
		month: "short",
		timeZone: "UTC",
	});
	const day = d.getUTCDate();
	const h = String(d.getUTCHours()).padStart(2, "0");
	const m = String(d.getUTCMinutes()).padStart(2, "0");
	return `${month} ${day}, ${h}:${m} UTC`;
}

export function doctor(): ResultAsync<void, CliError> {
	return safeTry(async function* () {
		const projectRoot = yield* getProjectRoot();
		const pendingPath = yield* getPendingPath(projectRoot);
		const sessions = yield* readPending(pendingPath);

		// Filter to orphaned sessions (no commits linked)
		const orphaned = sessions.filter((s) => s.commits.length === 0);

		if (orphaned.length === 0) {
			log.info("No orphaned sessions found. All sessions have commits linked.");
			return ok(undefined);
		}

		log.info(
			`Found ${orphaned.length} orphaned session(s) (no commits linked)`,
		);
		log.info("");

		// Build time windows for each orphaned session.
		//
		// Start time resolution order:
		//   1. Parse from data_path filename (pi agent encodes timestamps)
		//   2. File birthtime (works for all agents)
		//
		// End time: file mtime (last write = last conversation turn),
		// or Date.now() for open sessions.
		const windows: SessionWindow[] = [];
		let skippedMissing = 0;
		for (const session of orphaned) {
			const fileTimes = yield* getFileTimes(session.data_path);

			// If the data file is missing, skip -- we can't upload it anyway
			if (fileTimes === null) {
				skippedMissing++;
				continue;
			}

			const filenameTime = parseSessionStartTime(session.data_path);
			const startTime = filenameTime ?? fileTimes.birthtimeMs;
			const endTime =
				session.status === "open" ? Date.now() : fileTimes.mtimeMs;

			windows.push({ session, startTime, endTime });
		}

		if (skippedMissing > 0) {
			log.warn(`Skipped ${skippedMissing} session(s) with missing data files`);
			log.info("");
		}

		if (windows.length === 0) {
			log.info("No sessions with parseable timestamps. Nothing to do.");
			return ok(undefined);
		}

		// Find the overall time range across all sessions
		const earliestStart = Math.min(...windows.map((w) => w.startTime));
		const latestEnd = Math.max(...windows.map((w) => w.endTime));

		log.info(
			`Scanning git history from ${formatTimestamp(earliestStart)} to ${formatTimestamp(latestEnd)}...`,
		);
		log.info("");

		// Get all commits in that range (with a small buffer on each side)
		const bufferMs = 60 * 60 * 1000; // 1 hour buffer
		let commits = yield* getCommitsInRange({
			sinceEpochSec: Math.floor((earliestStart - bufferMs) / 1000),
			untilEpochSec: Math.ceil((latestEnd + bufferMs) / 1000),
		});

		// Resolve unknown branches
		commits = yield* resolveBranches({ commits });

		if (commits.length === 0) {
			log.info("No commits found in the time range. Nothing to link.");
			return ok(undefined);
		}

		log.info(`Found ${commits.length} commit(s) in range`);
		log.info("");

		// Match: a commit belongs to a session if the commit timestamp
		// falls within the session's [startTime, endTime] window
		const results: DoctorResult[] = [];
		let totalLinked = 0;

		for (const window of windows) {
			const matching = commits.filter(
				(c) => c.timestamp >= window.startTime && c.timestamp <= window.endTime,
			);

			results.push({
				session: window.session,
				linkedCommits: matching,
			});

			const shortId = window.session.id.slice(0, 8);
			const start = formatTimestamp(window.startTime);
			const end = formatTimestamp(window.endTime);

			log.info(`  Session ${shortId} (${start} - ${end})`);

			if (matching.length === 0) {
				log.info("    -> (no matching commits)");
			} else {
				for (const commit of matching) {
					const shortSha = commit.sha.slice(0, 7);
					log.info(`    -> ${shortSha} ${commit.message} [${commit.branch}]`);
				}
				totalLinked += matching.length;
			}

			log.info("");
		}

		// Apply the links to pending.json
		const sessionsWithLinks = results.filter((r) => r.linkedCommits.length > 0);

		if (sessionsWithLinks.length === 0) {
			log.info("No sessions could be linked to commits.");
			return ok(undefined);
		}

		// Build a lookup for quick update
		const linkMap = new Map<string, CommitRef[]>();
		for (const result of sessionsWithLinks) {
			linkMap.set(
				result.session.id,
				result.linkedCommits.map((c) => ({ sha: c.sha, branch: c.branch })),
			);
		}

		// Update sessions in place
		for (const session of sessions) {
			const newCommits = linkMap.get(session.id);
			if (newCommits) {
				session.commits = newCommits;
			}
		}

		yield* writePending({ path: pendingPath, sessions });

		log.info(
			`Tagged ${sessionsWithLinks.length} session(s) with ${totalLinked} commit(s).`,
		);
		log.info('Run "residue push" to upload.');

		return ok(undefined);
	});
}
