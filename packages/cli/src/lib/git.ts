/**
 * Git utility functions for the residue CLI.
 */
import { err, ok, type Result, ResultAsync } from "neverthrow";
import { CliError, toCliError } from "@/utils/errors";

function runGitCommand(opts: {
	args: string[];
	errorMessage: string;
}): ResultAsync<string, CliError> {
	return ResultAsync.fromPromise(
		(async () => {
			const proc = Bun.spawn(["git", ...opts.args], {
				stdout: "pipe",
				stderr: "pipe",
			});
			const exitCode = await proc.exited;
			if (exitCode !== 0) {
				const stderr = await new Response(proc.stderr).text();
				throw new CliError({
					message: stderr.trim() || `exit code ${exitCode}`,
					code: "GIT_ERROR",
				});
			}
			return (await new Response(proc.stdout).text()).trim();
		})(),
		toCliError({ message: opts.errorMessage, code: "GIT_ERROR" }),
	);
}

export function parseRemote(
	remoteUrl: string,
): Result<{ org: string; repo: string }, CliError> {
	const match = remoteUrl.match(/[:/]([^/]+)\/([^/]+?)(?:\.git)?$/);
	if (!match) {
		return err(
			new CliError({
				message: `Cannot parse git remote URL: ${remoteUrl}`,
				code: "GIT_PARSE_ERROR",
			}),
		);
	}
	return ok({ org: match[1], repo: match[2] });
}

export function getRemoteUrl(): ResultAsync<string, CliError> {
	return runGitCommand({
		args: ["remote", "get-url", "origin"],
		errorMessage: "Failed to get git remote URL",
	});
}

export function getCurrentBranch(): ResultAsync<string, CliError> {
	return runGitCommand({
		args: ["rev-parse", "--abbrev-ref", "HEAD"],
		errorMessage: "Failed to get current branch",
	});
}

export function getCurrentSha(): ResultAsync<string, CliError> {
	return runGitCommand({
		args: ["rev-parse", "HEAD"],
		errorMessage: "Failed to get current commit SHA",
	});
}

function getGitDir(): string {
	return process.env.GIT_DIR ?? ".git";
}

/**
 * Read the current HEAD SHA directly from .git/HEAD (and refs/), no subprocess.
 * Handles both attached (ref: refs/heads/<branch>) and detached HEAD.
 * Falls back to packed-refs when the loose ref file does not exist.
 */
export function getHeadShaFromFs(): ResultAsync<string, CliError> {
	return ResultAsync.fromPromise(
		(async () => {
			const gitDir = getGitDir();
			const headContent = await Bun.file(`${gitDir}/HEAD`).text();
			const trimmed = headContent.trim();

			if (trimmed.startsWith("ref: ")) {
				const refPath = trimmed.slice(5).trim(); // e.g. "refs/heads/main"
				const looseFile = Bun.file(`${gitDir}/${refPath}`);
				if (await looseFile.exists()) {
					return (await looseFile.text()).trim();
				}
				// Fall back to packed-refs
				const packedRefsFile = Bun.file(`${gitDir}/packed-refs`);
				if (await packedRefsFile.exists()) {
					const packedRefs = await packedRefsFile.text();
					for (const line of packedRefs.split("\n")) {
						if (line.endsWith(` ${refPath}`)) {
							return line.split(" ")[0]!.trim();
						}
					}
				}
				throw new CliError({
					message: `Cannot resolve ref ${refPath}`,
					code: "GIT_ERROR",
				});
			}

			// Detached HEAD — the content is the bare SHA
			return trimmed;
		})(),
		toCliError({
			message: "Failed to read HEAD SHA from filesystem",
			code: "GIT_ERROR",
		}),
	);
}

/**
 * Read the current branch name directly from .git/HEAD, no subprocess.
 * Returns "HEAD" when in detached HEAD state.
 */
export function getCurrentBranchFromFs(): ResultAsync<string, CliError> {
	return ResultAsync.fromPromise(
		(async () => {
			const gitDir = getGitDir();
			const headContent = await Bun.file(`${gitDir}/HEAD`).text();
			const trimmed = headContent.trim();

			if (trimmed.startsWith("ref: refs/heads/")) {
				return trimmed.slice("ref: refs/heads/".length).trim();
			}

			return "HEAD";
		})(),
		toCliError({
			message: "Failed to read branch from filesystem",
			code: "GIT_ERROR",
		}),
	);
}

export function getCommitMeta(
	sha: string,
): ResultAsync<
	{ message: string; author: string; committed_at: number },
	CliError
> {
	return runGitCommand({
		args: ["log", "-1", "--format=%s%n%an%n%ct", sha],
		errorMessage: `Failed to get commit metadata for ${sha}`,
	}).map((text) => {
		const lines = text.split("\n");
		return {
			message: lines[0] || "",
			author: lines[1] || "",
			committed_at: parseInt(lines[2] || "0", 10),
		};
	});
}

export type CommitFile = {
	path: string;
	changeType: string;
	linesAdded: number;
	linesDeleted: number;
};

export function getCommitFiles(
	sha: string,
): ResultAsync<CommitFile[], CliError> {
	return ResultAsync.combine([
		runGitCommand({
			args: ["diff-tree", "--no-commit-id", "-r", "--name-status", sha],
			errorMessage: `Failed to get changed files for ${sha}`,
		}),
		runGitCommand({
			args: ["diff-tree", "--no-commit-id", "-r", "--numstat", sha],
			errorMessage: `Failed to get file stats for ${sha}`,
		}),
	]).map(([nameStatusText, numstatText]) => {
		if (!nameStatusText) return [];

		// Parse --numstat output: "<added>\t<deleted>\t<path>"
		// Binary files show "-" for added/deleted counts.
		const statsByPath = new Map<
			string,
			{ linesAdded: number; linesDeleted: number }
		>();
		if (numstatText) {
			for (const line of numstatText.split("\n")) {
				if (!line) continue;
				const [added, deleted, ...pathParts] = line.split("\t");
				const filePath = pathParts.join("\t");
				statsByPath.set(filePath, {
					linesAdded: added === "-" ? 0 : parseInt(added ?? "0", 10),
					linesDeleted: deleted === "-" ? 0 : parseInt(deleted ?? "0", 10),
				});
			}
		}

		// Parse --name-status output: "<change_type>\t<path>"
		return nameStatusText
			.split("\n")
			.filter((line) => line.length > 0)
			.map((line) => {
				const [changeType, ...pathParts] = line.split("\t");
				const filePath = pathParts.join("\t");
				const stats = statsByPath.get(filePath);
				return {
					path: filePath,
					changeType: changeType ?? "",
					linesAdded: stats?.linesAdded ?? 0,
					linesDeleted: stats?.linesDeleted ?? 0,
				};
			});
	});
}

export function isGitRepo(): ResultAsync<boolean, CliError> {
	return ResultAsync.fromPromise(
		(async () => {
			const proc = Bun.spawn(["git", "rev-parse", "--git-dir"], {
				stdout: "pipe",
				stderr: "pipe",
			});
			const exitCode = await proc.exited;
			return exitCode === 0;
		})(),
		toCliError({ message: "Failed to check git repo", code: "GIT_ERROR" }),
	);
}
