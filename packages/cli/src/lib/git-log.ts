/**
 * Shared git history utilities used by doctor and backfill.
 */

import { ResultAsync } from "neverthrow";
import type { CliError } from "@/utils/errors";
import { CliError as CliErrorClass, toCliError } from "@/utils/errors";

export type GitCommit = {
	sha: string;
	branch: string;
	timestamp: number;
	message: string;
};

/**
 * Parse session start time from the data_path filename.
 * Filenames look like: 2026-02-20T06-27-18-861Z_<uuid>.jsonl
 * The timestamp portion uses hyphens instead of colons (filesystem-safe).
 */
export function parseSessionStartTime(dataPath: string): number | null {
	const filename = dataPath.split("/").pop();
	if (!filename) return null;

	const match = filename.match(
		/^(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z_/,
	);
	if (!match) return null;

	const [, year, month, day, hour, minute, second, ms] = match;
	const iso = `${year}-${month}-${day}T${hour}:${minute}:${second}.${ms}Z`;
	const time = new Date(iso).getTime();
	return Number.isNaN(time) ? null : time;
}

/**
 * Parse branch name from git's %D ref decoration string.
 * Prefers local branches over remote tracking refs.
 * Falls back to "unknown" if nothing useful is found.
 */
export function parseBranchFromRefs(refString: string): string {
	if (!refString.trim()) return "unknown";

	const refs = refString.split(",").map((r) => r.trim());

	for (const ref of refs) {
		const headMatch = ref.match(/HEAD -> (.+)/);
		if (headMatch) return headMatch[1];
	}

	for (const ref of refs) {
		if (!ref.includes("/") && !ref.startsWith("tag:") && ref !== "HEAD") {
			return ref;
		}
	}

	for (const ref of refs) {
		const remoteMatch = ref.match(/^origin\/(.+)/);
		if (remoteMatch) return remoteMatch[1];
	}

	return "unknown";
}

/**
 * Get all commits across all branches in a time range.
 * Returns commits sorted by timestamp ascending.
 */
export function getCommitsInRange(opts: {
	sinceEpochSec: number;
	untilEpochSec: number;
}): ResultAsync<GitCommit[], CliError> {
	return ResultAsync.fromPromise(
		(async () => {
			const proc = Bun.spawn(
				[
					"git",
					"log",
					"--all",
					`--since=${opts.sinceEpochSec}`,
					`--until=${opts.untilEpochSec}`,
					"--format=%H|%D|%ct|%s",
					"--no-merges",
				],
				{ stdout: "pipe", stderr: "pipe" },
			);
			const exitCode = await proc.exited;
			if (exitCode !== 0) {
				const stderr = await new Response(proc.stderr).text();
				throw new CliErrorClass({
					message: stderr.trim() || `git log failed with exit ${exitCode}`,
					code: "GIT_ERROR",
				});
			}
			const text = (await new Response(proc.stdout).text()).trim();
			if (!text) return [];

			const commits: GitCommit[] = [];
			for (const line of text.split("\n")) {
				if (!line) continue;
				const parts = line.split("|");
				if (parts.length < 4) continue;
				const sha = parts[0];
				const refNames = parts[1];
				const timestamp = parseInt(parts[2], 10) * 1000;
				const message = parts.slice(3).join("|");
				commits.push({
					sha,
					branch: parseBranchFromRefs(refNames),
					timestamp,
					message,
				});
			}

			commits.sort((a, b) => a.timestamp - b.timestamp);
			return commits;
		})(),
		toCliError({ message: "Failed to list git commits", code: "GIT_ERROR" }),
	);
}

/**
 * For commits with "unknown" branch, try to find which branch contains them.
 */
export function resolveBranches(opts: {
	commits: GitCommit[];
}): ResultAsync<GitCommit[], CliError> {
	return ResultAsync.fromPromise(
		(async () => {
			const unknowns = opts.commits.filter((c) => c.branch === "unknown");
			if (unknowns.length === 0) return opts.commits;

			const uniqueShas = [...new Set(unknowns.map((c) => c.sha))];
			const branchMap = new Map<string, string>();

			for (const sha of uniqueShas) {
				const proc = Bun.spawn(
					["git", "branch", "--contains", sha, "--format=%(refname:short)"],
					{ stdout: "pipe", stderr: "pipe" },
				);
				await proc.exited;
				const text = (await new Response(proc.stdout).text()).trim();
				if (text) {
					const branches = text.split("\n").filter((b) => b && b !== "HEAD");
					if (branches.length > 0) branchMap.set(sha, branches[0]);
				}
			}

			return opts.commits.map((c) => {
				if (c.branch === "unknown" && branchMap.has(c.sha)) {
					return { ...c, branch: branchMap.get(c.sha) as string };
				}
				return c;
			});
		})(),
		toCliError({ message: "Failed to resolve branches", code: "GIT_ERROR" }),
	);
}
