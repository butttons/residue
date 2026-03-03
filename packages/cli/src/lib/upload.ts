/**
 * Shared upload primitives used by sync and import.
 */

import { ResultAsync } from "neverthrow";
import { residueFetch } from "@/lib/fetch";
import type { CliError as CliErrorType } from "@/utils/errors";
import { CliError, toCliError } from "@/utils/errors";

export type CommitFilePayload = {
	path: string;
	change_type: string;
	lines_added: number;
	lines_deleted: number;
};

export type CommitPayload = {
	sha: string;
	org: string;
	repo: string;
	message: string;
	author: string;
	committed_at: number;
	branch: string;
	files: CommitFilePayload[];
};

export type UploadUrlResponse = {
	url: string;
	r2_key: string;
	search_url: string;
	search_r2_key: string;
};

export type SessionMetadataPayload = {
	id: string;
	agent: string;
	agent_version: string;
	status: string;
	data_path?: string;
	first_message?: string;
	session_name?: string;
	first_message_at?: number;
	last_message_at?: number;
};

export function requestUploadUrl(opts: {
	workerUrl: string;
	token: string;
	sessionId: string;
}): ResultAsync<UploadUrlResponse, CliErrorType> {
	return ResultAsync.fromPromise(
		residueFetch(`${opts.workerUrl}/api/sessions/upload-url`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${opts.token}`,
			},
			body: JSON.stringify({ session_id: opts.sessionId }),
		}).then(async (response) => {
			if (!response.ok) {
				throw new CliError({
					message: `HTTP ${response.status}`,
					code: "NETWORK_ERROR",
				});
			}
			return response.json() as Promise<UploadUrlResponse>;
		}),
		toCliError({
			message: "Failed to request upload URL",
			code: "NETWORK_ERROR",
		}),
	);
}

export function uploadToPresignedUrl(opts: {
	url: string;
	data: string;
}): ResultAsync<void, CliErrorType> {
	return ResultAsync.fromPromise(
		fetch(opts.url, {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: opts.data,
		}).then((response) => {
			if (!response.ok) {
				throw new CliError({
					message: `R2 upload failed: HTTP ${response.status}`,
					code: "NETWORK_ERROR",
				});
			}
		}),
		toCliError({ message: "Direct R2 upload failed", code: "NETWORK_ERROR" }),
	);
}

export function uploadSearchText(opts: {
	url: string;
	data: string;
}): ResultAsync<void, CliErrorType> {
	return ResultAsync.fromPromise(
		fetch(opts.url, {
			method: "PUT",
			headers: { "Content-Type": "text/plain" },
			body: opts.data,
		}).then((response) => {
			if (!response.ok) {
				throw new CliError({
					message: `R2 search upload failed: HTTP ${response.status}`,
					code: "NETWORK_ERROR",
				});
			}
		}),
		toCliError({
			message: "Search text R2 upload failed",
			code: "NETWORK_ERROR",
		}),
	);
}

export function postSessionMetadata(opts: {
	workerUrl: string;
	token: string;
	session: SessionMetadataPayload;
	commits: CommitPayload[];
}): ResultAsync<void, CliErrorType> {
	return ResultAsync.fromPromise(
		residueFetch(`${opts.workerUrl}/api/sessions`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${opts.token}`,
			},
			body: JSON.stringify({ session: opts.session, commits: opts.commits }),
		}).then((response) => {
			if (!response.ok) {
				throw new CliError({
					message: `HTTP ${response.status}`,
					code: "NETWORK_ERROR",
				});
			}
		}),
		toCliError({ message: "Metadata upload failed", code: "NETWORK_ERROR" }),
	);
}
