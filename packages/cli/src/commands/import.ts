import { err, ok, ResultAsync, safeTry } from "neverthrow";
import { join } from "path";
import { resolveConfig } from "@/lib/config";
import { parseDate } from "@/lib/date";
import {
	postSessionMetadata,
	requestUploadUrl,
	uploadSearchText,
	uploadToPresignedUrl,
} from "@/lib/upload";
import { CliError, toCliError } from "@/utils/errors";
import { createLogger } from "@/utils/logger";

const log = createLogger("import");

type ImportManifest = {
	worker_url: string;
	exported_at: string;
	session_count: number;
	commit_count: number;
	filters: Record<string, string | undefined>;
};

type ImportSessionRow = {
	id: string;
	agent: string;
	agent_version: string | null;
	created_at: number;
	ended_at: number | null;
	data_path: string | null;
	first_message: string | null;
	session_name: string | null;
	first_message_at: number | null;
	last_message_at: number | null;
};

type ImportCommitFileRow = {
	commit_sha: string;
	file_path: string;
	change_type: string;
	lines_added: number;
	lines_deleted: number;
};

type ImportCommitRow = {
	commit_sha: string;
	repo: string;
	org: string;
	session_id: string;
	message: string | null;
	author: string | null;
	committed_at: number | null;
	branch: string | null;
	files: ImportCommitFileRow[];
};

function readJsonFile<T>(path: string): ResultAsync<T, CliError> {
	return ResultAsync.fromPromise(
		Bun.file(path).json() as Promise<T>,
		toCliError({ message: `Failed to read ${path}`, code: "IO_ERROR" }),
	);
}

function readTextFile(path: string): ResultAsync<string | null, CliError> {
	return ResultAsync.fromPromise(
		(async () => {
			const file = Bun.file(path);
			const isExists = await file.exists();
			if (!isExists) return null;
			return file.text();
		})(),
		toCliError({ message: `Failed to read ${path}`, code: "IO_ERROR" }),
	);
}

function applyFilters(opts: {
	sessions: ImportSessionRow[];
	agent?: string;
	org?: string;
	repo?: string;
	sinceEpoch?: number;
	untilEpoch?: number;
	sessionIds?: string[];
	commitsBySession: Map<string, ImportCommitRow[]>;
}): ImportSessionRow[] {
	return opts.sessions.filter((s) => {
		if (opts.sessionIds && opts.sessionIds.length > 0) {
			if (!opts.sessionIds.includes(s.id)) return false;
		}
		if (opts.agent && s.agent !== opts.agent) return false;
		if (opts.sinceEpoch && s.created_at < opts.sinceEpoch) return false;
		if (opts.untilEpoch && s.created_at > opts.untilEpoch) return false;
		if (opts.org || opts.repo) {
			const commits = opts.commitsBySession.get(s.id) ?? [];
			const isMatch = commits.some((c) => {
				const isOrgMatch = opts.org ? c.org === opts.org : true;
				const isRepoMatch = opts.repo ? c.repo === opts.repo : true;
				return isOrgMatch && isRepoMatch;
			});
			if (!isMatch) return false;
		}
		return true;
	});
}

export function importData(opts: {
	inputDir: string;
	since?: string;
	until?: string;
	agent?: string;
	org?: string;
	repo?: string;
	sessionIds?: string[];
	isDryRun?: boolean;
}): ResultAsync<void, CliError> {
	return safeTry(async function* () {
		const config = yield* resolveConfig();
		if (!config) {
			return err(
				new CliError({
					message: "Not configured. Run 'residue login' first.",
					code: "CONFIG_MISSING",
				}),
			);
		}

		const manifestPath = join(opts.inputDir, "manifest.json");
		const isManifestExisting = await Bun.file(manifestPath).exists();
		if (!isManifestExisting) {
			return err(
				new CliError({
					message: `No manifest.json found in ${opts.inputDir}. Is this a valid export directory?`,
					code: "IO_ERROR",
				}),
			);
		}

		const manifest = yield* readJsonFile<ImportManifest>(manifestPath);

		const allSessions = yield* readJsonFile<ImportSessionRow[]>(
			join(opts.inputDir, "data", "sessions.json"),
		);
		const allCommits = yield* readJsonFile<ImportCommitRow[]>(
			join(opts.inputDir, "data", "commits.json"),
		);

		// Build a per-session commit index for filtering
		const commitsBySession = new Map<string, ImportCommitRow[]>();
		for (const commit of allCommits) {
			const existing = commitsBySession.get(commit.session_id) ?? [];
			existing.push(commit);
			commitsBySession.set(commit.session_id, existing);
		}

		let sinceEpoch: number | undefined;
		let untilEpoch: number | undefined;

		if (opts.since) {
			const result = parseDate(opts.since);
			if (result.isErr()) return err(result.error);
			sinceEpoch = result.value;
		}
		if (opts.until) {
			const result = parseDate(opts.until);
			if (result.isErr()) return err(result.error);
			untilEpoch = result.value;
		}

		// Warn if filters request data outside what was exported
		if (manifest.filters.since && sinceEpoch !== undefined) {
			const exportedSince = parseInt(manifest.filters.since, 10);
			if (!isNaN(exportedSince) && sinceEpoch < exportedSince) {
				log.warn(
					"--since is earlier than the export's since filter; some data may be missing.",
				);
			}
		}

		const sessions = applyFilters({
			sessions: allSessions,
			agent: opts.agent,
			org: opts.org,
			repo: opts.repo,
			sinceEpoch,
			untilEpoch,
			sessionIds: opts.sessionIds,
			commitsBySession,
		});

		const sessionIdSet = new Set(sessions.map((s) => s.id));
		const commits = allCommits.filter((c) => sessionIdSet.has(c.session_id));

		if (opts.isDryRun) {
			log.info(
				`[dry-run] Would import ${sessions.length} sessions and ${commits.length} commit rows from ${opts.inputDir}/`,
			);
			return ok(undefined);
		}

		log.info(
			`Importing ${sessions.length} session(s) into ${config.worker_url}...`,
		);

		let imported = 0;

		for (const session of sessions) {
			const sessionCommits = commitsBySession.get(session.id) ?? [];

			const rawBlob = yield* readTextFile(
				join(opts.inputDir, "blobs", session.id),
			);
			const searchBlob = yield* readTextFile(
				join(opts.inputDir, "blobs", `${session.id}.search.txt`),
			);

			const uploadUrlResult = await requestUploadUrl({
				workerUrl: config.worker_url,
				token: config.token,
				sessionId: session.id,
			});

			if (uploadUrlResult.isErr()) {
				log.warn(`  skipping ${session.id}: ${uploadUrlResult.error.message}`);
				continue;
			}

			if (rawBlob !== null) {
				const uploadResult = await uploadToPresignedUrl({
					url: uploadUrlResult.value.url,
					data: rawBlob,
				});
				if (uploadResult.isErr()) {
					log.warn(
						`  blob upload failed for ${session.id}: ${uploadResult.error.message}`,
					);
					continue;
				}
			}

			if (searchBlob !== null && uploadUrlResult.value.search_url) {
				const searchResult = await uploadSearchText({
					url: uploadUrlResult.value.search_url,
					data: searchBlob,
				});
				if (searchResult.isErr()) {
					log.warn(
						`  search upload failed for ${session.id}: ${searchResult.error.message}`,
					);
				}
			}

			const metadataResult = await postSessionMetadata({
				workerUrl: config.worker_url,
				token: config.token,
				session: {
					id: session.id,
					agent: session.agent,
					agent_version: session.agent_version ?? "unknown",
					status: session.ended_at ? "ended" : "open",
					data_path: session.data_path ?? undefined,
					first_message: session.first_message ?? undefined,
					session_name: session.session_name ?? undefined,
					first_message_at: session.first_message_at ?? undefined,
					last_message_at: session.last_message_at ?? undefined,
				},
				commits: sessionCommits
					.filter((c) => c.org && c.repo)
					.map((c) => ({
						sha: c.commit_sha,
						org: c.org,
						repo: c.repo,
						message: c.message ?? "",
						author: c.author ?? "",
						committed_at: c.committed_at ?? 0,
						branch: c.branch ?? "",
						files: c.files.map((f) => ({
							path: f.file_path,
							change_type: f.change_type,
							lines_added: f.lines_added,
							lines_deleted: f.lines_deleted,
						})),
					})),
			});

			if (metadataResult.isErr()) {
				log.warn(
					`  metadata failed for ${session.id}: ${metadataResult.error.message}`,
				);
				continue;
			}

			imported++;
			if (imported % 10 === 0 || imported === sessions.length) {
				log.info(`  ${imported}/${sessions.length}`);
			}
		}

		log.info(
			`Import complete: ${imported}/${sessions.length} sessions imported.`,
		);
		return ok(undefined);
	});
}
