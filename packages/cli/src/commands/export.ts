import { mkdir, writeFile } from "fs/promises";
import { err, ok, ResultAsync, safeTry } from "neverthrow";
import { join } from "path";
import { resolveConfig } from "@/lib/config";
import { parseDate } from "@/lib/date";
import { residueFetch } from "@/lib/fetch";
import { CliError, toCliError } from "@/utils/errors";
import { createLogger } from "@/utils/logger";

const log = createLogger("export");

type ExportSessionRow = {
	id: string;
	agent: string;
	agent_version: string | null;
	created_at: number;
	ended_at: number | null;
	r2_key: string;
	data_path: string | null;
	first_message: string | null;
	session_name: string | null;
	first_message_at: number | null;
	last_message_at: number | null;
};

type ExportCommitFileRow = {
	commit_sha: string;
	file_path: string;
	change_type: string;
	lines_added: number;
	lines_deleted: number;
};

type ExportCommitRow = {
	commit_sha: string;
	repo: string;
	org: string;
	session_id: string;
	message: string | null;
	author: string | null;
	committed_at: number | null;
	created_at: number;
	branch: string | null;
	files: ExportCommitFileRow[];
};

type DownloadUrlResponse = {
	url: string;
	search_url: string;
};

type ExportManifest = {
	worker_url: string;
	exported_at: string;
	session_count: number;
	commit_count: number;
	filters: Record<string, string | undefined>;
};

function buildQueryString(params: Record<string, string | undefined>): string {
	const parts: string[] = [];
	for (const [key, value] of Object.entries(params)) {
		if (value !== undefined) {
			parts.push(`${key}=${encodeURIComponent(value)}`);
		}
	}
	return parts.length > 0 ? `?${parts.join("&")}` : "";
}

function fetchJson<T>(opts: {
	url: string;
	token: string;
}): ResultAsync<T, CliError> {
	return ResultAsync.fromPromise(
		residueFetch(opts.url, {
			headers: { Authorization: `Bearer ${opts.token}` },
		}).then(async (response) => {
			if (!response.ok) {
				const body = await response.text().catch(() => "");
				throw new CliError({
					message: `HTTP ${response.status}: ${body}`,
					code: "NETWORK_ERROR",
				});
			}
			return response.json() as Promise<T>;
		}),
		toCliError({ message: "Request failed", code: "NETWORK_ERROR" }),
	);
}

function downloadBlob(opts: {
	url: string;
}): ResultAsync<string | null, CliError> {
	return ResultAsync.fromPromise(
		fetch(opts.url).then(async (response) => {
			if (response.status === 404) return null;
			if (!response.ok) {
				throw new CliError({
					message: `R2 download failed: HTTP ${response.status}`,
					code: "NETWORK_ERROR",
				});
			}
			return response.text();
		}),
		toCliError({ message: "Blob download failed", code: "NETWORK_ERROR" }),
	);
}

function resolveEpochParam(
	value: string | undefined,
): ResultAsync<string | undefined, CliError> {
	return ResultAsync.fromSafePromise(
		Promise.resolve(
			value === undefined
				? undefined
				: parseDate(value).match(
						(epoch) => String(epoch),
						(e) => {
							throw e;
						},
					),
		),
	);
}

export function exportData(opts: {
	outputDir: string;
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

		const isDirExisting = await Bun.file(opts.outputDir).exists();
		if (isDirExisting) {
			return err(
				new CliError({
					message: `Output directory already exists: ${opts.outputDir}`,
					code: "IO_ERROR",
				}),
			);
		}

		const sinceEpoch = yield* resolveEpochParam(opts.since);
		const untilEpoch = yield* resolveEpochParam(opts.until);

		const sessionParams: Record<string, string | undefined> = {
			agent: opts.agent,
			org: opts.org,
			repo: opts.repo,
			since: sinceEpoch,
			until: untilEpoch,
			session_ids: opts.sessionIds?.join(","),
		};

		log.info("Fetching sessions...");
		const { sessions } = yield* fetchJson<{ sessions: ExportSessionRow[] }>({
			url: `${config.worker_url}/api/export/sessions${buildQueryString(sessionParams)}`,
			token: config.token,
		});
		log.info(`  ${sessions.length} session(s)`);

		const commitParams: Record<string, string | undefined> = {
			org: opts.org,
			repo: opts.repo,
			since: sinceEpoch,
			until: untilEpoch,
			session_ids:
				sessions.map((s) => s.id).join(",") || opts.sessionIds?.join(","),
		};

		log.info("Fetching commits...");
		const { commits } = yield* fetchJson<{ commits: ExportCommitRow[] }>({
			url: `${config.worker_url}/api/export/commits${buildQueryString(commitParams)}`,
			token: config.token,
		});
		log.info(`  ${commits.length} commit row(s)`);

		if (opts.isDryRun) {
			log.info(
				`[dry-run] Would write ${sessions.length} sessions and ${commits.length} commit rows to ${opts.outputDir}/`,
			);
			return ok(undefined);
		}

		yield* ResultAsync.fromPromise(
			Promise.all([
				mkdir(join(opts.outputDir, "data"), { recursive: true }),
				mkdir(join(opts.outputDir, "blobs"), { recursive: true }),
			]),
			toCliError({
				message: "Failed to create output directories",
				code: "IO_ERROR",
			}),
		);

		yield* ResultAsync.fromPromise(
			Promise.all([
				writeFile(
					join(opts.outputDir, "data", "sessions.json"),
					JSON.stringify(sessions, null, 2),
				),
				writeFile(
					join(opts.outputDir, "data", "commits.json"),
					JSON.stringify(commits, null, 2),
				),
			]),
			toCliError({ message: "Failed to write data files", code: "IO_ERROR" }),
		);

		log.info(`Downloading blobs (0/${sessions.length})...`);
		let downloaded = 0;

		for (const session of sessions) {
			const urlResult = await fetchJson<DownloadUrlResponse>({
				url: `${config.worker_url}/api/export/sessions/${session.id}/download-url`,
				token: config.token,
			});

			if (urlResult.isErr()) {
				log.warn(`  skipping ${session.id}: ${urlResult.error.message}`);
				continue;
			}

			const [rawResult, searchResult] = await Promise.all([
				downloadBlob({ url: urlResult.value.url }),
				downloadBlob({ url: urlResult.value.search_url }),
			]);

			const writes: Promise<void>[] = [];

			if (rawResult.isOk() && rawResult.value !== null) {
				writes.push(
					writeFile(join(opts.outputDir, "blobs", session.id), rawResult.value),
				);
			}
			if (searchResult.isOk() && searchResult.value !== null) {
				writes.push(
					writeFile(
						join(opts.outputDir, "blobs", `${session.id}.search.txt`),
						searchResult.value,
					),
				);
			}

			if (writes.length > 0) {
				const writeResult = await ResultAsync.fromPromise(
					Promise.all(writes),
					toCliError({ message: "Failed to write blob", code: "IO_ERROR" }),
				);
				if (writeResult.isErr()) {
					log.warn(
						`  failed to write blobs for ${session.id}: ${writeResult.error.message}`,
					);
				}
			}

			downloaded++;
			if (downloaded % 10 === 0 || downloaded === sessions.length) {
				log.info(`  ${downloaded}/${sessions.length}`);
			}
		}

		const filters: Record<string, string | undefined> = {
			since: opts.since,
			until: opts.until,
			agent: opts.agent,
			org: opts.org,
			repo: opts.repo,
			session_ids: opts.sessionIds?.join(","),
		};
		// Remove undefined entries
		for (const key of Object.keys(filters)) {
			if (filters[key] === undefined) delete filters[key];
		}

		const manifest: ExportManifest = {
			worker_url: config.worker_url,
			exported_at: new Date().toISOString(),
			session_count: sessions.length,
			commit_count: commits.length,
			filters,
		};

		yield* ResultAsync.fromPromise(
			writeFile(
				join(opts.outputDir, "manifest.json"),
				JSON.stringify(manifest, null, 2),
			),
			toCliError({
				message: "Failed to write manifest.json",
				code: "IO_ERROR",
			}),
		);

		log.info(
			`Export complete: ${sessions.length} sessions, ${commits.length} commit rows -> ${opts.outputDir}/`,
		);
		return ok(undefined);
	});
}
