/**
 * The closed set of failure codes. The registry that gives each one its
 * category, retryability, HTTP status and exit code lives in `contracts`,
 * so the domain stays free of presentation numbers.
 *
 * Codes are append-only: adding one is a reviewed change (the snapshot test
 * will show it as a diff), and an existing code never changes meaning.
 */
export const APP_ERROR_CODES = [
  "E_INPUT_INVALID",
  "E_INPUT_INVALID_OPTION",
  "E_INPUT_INVALID_VALUE",
  "E_LLM_TIMEOUT",
  "E_LLM_RATE_LIMIT",
  "E_LLM_SCHEMA",
  "E_SEARCH_TIMEOUT",
  "E_SEARCH_QUOTA",
  "E_SEARCH_FAILED",
  "E_FETCH_TIMEOUT",
  "E_FETCH_TOO_LARGE",
  "E_FETCH_BLOCKED",
  "E_FETCH_FAILED",
  "E_NO_EVIDENCE",
  "E_NO_SUPPORTED_CLAIM",
  "E_REPORT_NOT_FOUND",
  "E_BUDGET_EXCEEDED",
  "E_CANCELLED",
  "E_STORE_SCHEMA_TOO_NEW",
  "E_STORE_BUSY",
  "E_STORE_NOT_FOUND",
  "E_STORE_CONFLICT",
  "E_INTERNAL",
] as const;

export type AppErrorCode = (typeof APP_ERROR_CODES)[number];

export type AppErrorCategory =
  | "input"
  | "transport"
  | "semantic"
  | "policy"
  | "budget"
  | "cancel"
  | "notfound"
  | "conflict"
  | "internal";

export type AppErrorDetails = Readonly<Record<string, string>>;

export interface AppErrorOptions {
  readonly details?: AppErrorDetails;
  readonly cause?: unknown;
}

/**
 * A failure that already knows which code it is. It extends Error so that
 * framework boundaries (HTTP handlers) can throw it, but domain and
 * application code carries it inside a Result instead.
 */
export class AppError extends Error {
  readonly code: AppErrorCode;
  readonly details: AppErrorDetails | undefined;

  constructor(code: AppErrorCode, message: string, options: AppErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "AppError";
    this.code = code;
    this.details = options.details;
  }
}

export function appError(
  code: AppErrorCode,
  message: string,
  details?: AppErrorDetails,
): AppError {
  return new AppError(code, message, details === undefined ? {} : { details });
}

export function isAppError(value: unknown): value is AppError {
  return value instanceof AppError;
}
