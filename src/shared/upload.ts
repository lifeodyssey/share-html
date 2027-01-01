/**
 * Upload limits and client-side prevalidation shared by the worker config
 * layer and the browser upload form. Keep the defaults in sync with
 * wrangler.jsonc MAX_ANON_HTML_BYTES / MAX_USER_HTML_BYTES.
 */

export const DEFAULT_ANON_MAX_BYTES = 1024 * 1024; // 1 MB
export const DEFAULT_USER_MAX_BYTES = 5 * 1024 * 1024; // 5 MB

/**
 * Error classification for the `upload_failed` browser analytics event.
 * Mirrors HTTP statuses where meaningful; `network` covers fetch failures
 * with no HTTP response at all.
 */
export type UploadErrorCode = "413" | "422" | "429" | "500" | "4xx_other" | "network";

export const UPLOAD_ERROR_CODES: readonly UploadErrorCode[] = [
  "413",
  "422",
  "429",
  "500",
  "4xx_other",
  "network",
];

const MB = 1024 * 1024;

function formatMegabytes(bytes: number): string {
  const value = bytes / MB;
  return `${Number.isInteger(value) ? value : value.toFixed(1)} MB`;
}

export type UploadValidationLimits = {
  anonMaxBytes: number;
  userMaxBytes: number;
};

export type UploadValidationInput = {
  name: string;
  size: number;
};

/**
 * Validates a file the user is about to upload, before any network request.
 * Returns an English user-facing error message, or null when the file passes.
 * The worker remains the enforcement boundary; this only saves a doomed round-trip.
 */
export function validateUploadFile(
  file: UploadValidationInput,
  limits: UploadValidationLimits,
  isAuthenticated: boolean
): string | null {
  const name = file.name.toLowerCase();
  if (!name.endsWith(".html") && !name.endsWith(".htm")) {
    return "Only .html files are supported in this version.";
  }
  const maxBytes = isAuthenticated ? limits.userMaxBytes : limits.anonMaxBytes;
  if (file.size > maxBytes) {
    if (isAuthenticated) {
      return `File is too large. Uploads are limited to ${formatMegabytes(maxBytes)}.`;
    }
    return `File is too large. Anonymous uploads are limited to ${formatMegabytes(limits.anonMaxBytes)} — sign in for ${formatMegabytes(limits.userMaxBytes)}.`;
  }
  return null;
}
