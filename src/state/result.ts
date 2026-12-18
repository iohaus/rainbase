export type ErrorCategory =
  | "invalid_input"
  | "domain_outcome"
  | "authorization_violation"
  | "recoverable_external"
  | "unknown_external"
  | "resource_limit"
  | "arithmetic_error"
  | "integrity_failure"
  | "invariant_violation"
  | "persistence_failure";

export interface RainbaseError {
  readonly category: ErrorCategory;
  readonly code: string;
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export type Result<T, E = RainbaseError> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: E };

export function Ok<T>(value: T): Result<T, never> {
  return { ok: true, value };
}

export function Err<E = RainbaseError>(error: E): Result<never, E> {
  return { ok: false, error };
}

export function MakeError(
  category: ErrorCategory,
  code: string,
  message: string,
  details?: Readonly<Record<string, unknown>>,
): RainbaseError {
  if (details === undefined) {
    return { category, code, message };
  }
  return { category, code, message, details };
}
