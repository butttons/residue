import type { Result } from "neverthrow";
import { err, ok } from "neverthrow";
import { CliError } from "@/utils/errors";

/**
 * Parse a human-friendly date string into a Unix epoch in seconds.
 *
 * Accepted formats:
 *   - Relative durations: "30d", "2w", "6h", "45m"
 *   - ISO date:           "2025-01-01"
 *   - ISO datetime:       "2025-01-01T12:00:00Z"
 *   - Raw unix timestamp: "1700000000"
 */
export function parseDate(input: string): Result<number, CliError> {
	const trimmed = input.trim();

	if (/^\d+$/.test(trimmed)) {
		return ok(parseInt(trimmed, 10));
	}

	const relativeMatch = trimmed.match(/^(\d+(?:\.\d+)?)(d|w|h|m)$/i);
	if (relativeMatch) {
		const value = parseFloat(relativeMatch[1]);
		const unit = relativeMatch[2].toLowerCase();
		const msPerUnit: Record<string, number> = {
			m: 60 * 1000,
			h: 60 * 60 * 1000,
			d: 24 * 60 * 60 * 1000,
			w: 7 * 24 * 60 * 60 * 1000,
		};
		return ok(Math.floor((Date.now() - value * (msPerUnit[unit] ?? 0)) / 1000));
	}

	const parsed = new Date(trimmed);
	if (!isNaN(parsed.getTime())) {
		return ok(Math.floor(parsed.getTime() / 1000));
	}

	return err(
		new CliError({
			message: `Cannot parse date: "${input}". Use a unix timestamp, relative duration (30d, 2w, 6h), or ISO date (2025-01-01).`,
			code: "VALIDATION_ERROR",
		}),
	);
}
