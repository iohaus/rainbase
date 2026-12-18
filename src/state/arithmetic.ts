import { Err, MakeError, Ok, type Result } from "./result.ts";

export function AssertSafeInteger(value: number, label: string): Result<number> {
  if (!Number.isSafeInteger(value)) {
    return Err(MakeError("arithmetic_error", "UNSAFE_INTEGER", `${label} is not a safe integer`, { value }));
  }
  return Ok(value);
}

export function AssertSafeNonNegativeInteger(value: number, label: string): Result<number> {
  const checked = AssertSafeInteger(value, label);
  if (!checked.ok) {
    return checked;
  }
  if (value < 0) {
    return Err(MakeError("arithmetic_error", "NEGATIVE_INTEGER", `${label} must be non-negative`, { value }));
  }
  return Ok(value);
}

export function AssertSafePositiveInteger(value: number, label: string): Result<number> {
  const checked = AssertSafeInteger(value, label);
  if (!checked.ok) {
    return checked;
  }
  if (value <= 0) {
    return Err(MakeError("arithmetic_error", "NON_POSITIVE_INTEGER", `${label} must be positive`, { value }));
  }
  return Ok(value);
}

export function CheckedAdd(left: number, right: number, label = "sum"): Result<number> {
  const leftCheck = AssertSafeInteger(left, `${label}.left`);
  if (!leftCheck.ok) {
    return leftCheck;
  }
  const rightCheck = AssertSafeInteger(right, `${label}.right`);
  if (!rightCheck.ok) {
    return rightCheck;
  }
  const sum = left + right;
  if (!Number.isSafeInteger(sum)) {
    return Err(MakeError("arithmetic_error", "INTEGER_OVERFLOW", `${label} overflowed safe integer range`, { left, right }));
  }
  return Ok(sum);
}

export function CheckedSub(left: number, right: number, label = "difference"): Result<number> {
  const leftCheck = AssertSafeInteger(left, `${label}.left`);
  if (!leftCheck.ok) {
    return leftCheck;
  }
  const rightCheck = AssertSafeInteger(right, `${label}.right`);
  if (!rightCheck.ok) {
    return rightCheck;
  }
  const diff = left - right;
  if (!Number.isSafeInteger(diff)) {
    return Err(MakeError("arithmetic_error", "INTEGER_UNDERFLOW", `${label} overflowed safe integer range`, { left, right }));
  }
  return Ok(diff);
}

export function CheckedMul(left: number, right: number, label = "product"): Result<number> {
  const leftCheck = AssertSafeInteger(left, `${label}.left`);
  if (!leftCheck.ok) {
    return leftCheck;
  }
  const rightCheck = AssertSafeInteger(right, `${label}.right`);
  if (!rightCheck.ok) {
    return rightCheck;
  }
  const product = left * right;
  if (!Number.isSafeInteger(product)) {
    return Err(MakeError("arithmetic_error", "INTEGER_OVERFLOW", `${label} overflowed safe integer range`, { left, right }));
  }
  return Ok(product);
}
