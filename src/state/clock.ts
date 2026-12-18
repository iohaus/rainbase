import { randomUUID } from "node:crypto";
import { hrtime } from "node:process";
import { AssertSafeNonNegativeInteger, CheckedSub } from "./arithmetic.ts";
import { AsProcessIncarnationId, type ProcessIncarnationId } from "./ids.ts";
import { Err, MakeError, Ok, type Result } from "./result.ts";

export const DEFAULT_MONOTONIC_CLOCK_SOURCE = "node.process.hrtime.bigint";
const NANOSECONDS_PER_MILLISECOND = 1_000_000n;
const MILLISECONDS_PER_SECOND = 1000;

export interface ClockReading {
  readonly monotonicMs: number;
  readonly wallClockUtc: string;
  readonly clockSource: string;
  readonly processIncarnation: ProcessIncarnationId;
}

export interface Clock {
  readonly clockSource: string;
  readonly processIncarnation: ProcessIncarnationId;
  Read(): ClockReading;
}

export function CreateSystemMonotonicClock(
  processIncarnation: ProcessIncarnationId = AsProcessIncarnationId(`proc-${randomUUID()}`),
): Clock {
  const originNs = hrtime.bigint();
  return {
    clockSource: DEFAULT_MONOTONIC_CLOCK_SOURCE,
    processIncarnation,
    Read(): ClockReading {
      const elapsedMsBig = (hrtime.bigint() - originNs) / NANOSECONDS_PER_MILLISECOND;
      const monotonicMs = Number(elapsedMsBig);
      return {
        monotonicMs,
        wallClockUtc: new Date().toISOString(),
        clockSource: DEFAULT_MONOTONIC_CLOCK_SOURCE,
        processIncarnation,
      };
    },
  };
}

export function ComputeMonotonicDeltaMs(
  previousMonotonicMs: number,
  nextMonotonicMs: number,
  previousIncarnation: ProcessIncarnationId,
  nextIncarnation: ProcessIncarnationId,
  previousClockSource: string,
  nextClockSource: string,
): Result<number> {
  if (previousIncarnation !== nextIncarnation) {
    return Err(
      MakeError("invariant_violation", "INCARNATION_MISMATCH", "Monotonic readings belong to different process incarnations", {
        previousIncarnation,
        nextIncarnation,
      }),
    );
  }
  if (previousClockSource !== nextClockSource) {
    return Err(
      MakeError("invariant_violation", "CLOCK_SOURCE_MISMATCH", "Monotonic readings use different clock sources", {
        previousClockSource,
        nextClockSource,
      }),
    );
  }
  const prevCheck = AssertSafeNonNegativeInteger(previousMonotonicMs, "previousMonotonicMs");
  if (!prevCheck.ok) {
    return prevCheck;
  }
  const nextCheck = AssertSafeNonNegativeInteger(nextMonotonicMs, "nextMonotonicMs");
  if (!nextCheck.ok) {
    return nextCheck;
  }
  if (nextMonotonicMs < previousMonotonicMs) {
    return Err(
      MakeError("invariant_violation", "MONOTONIC_REGRESSION", "Monotonic clock reading moved backward", {
        previousMonotonicMs,
        nextMonotonicMs,
      }),
    );
  }
  return CheckedSub(nextMonotonicMs, previousMonotonicMs, "monotonicDeltaMs");
}

export function MonotonicMsToWholeSeconds(monotonicMs: number): Result<number> {
  const checked = AssertSafeNonNegativeInteger(monotonicMs, "monotonicMs");
  if (!checked.ok) {
    return checked;
  }
  return Ok(Math.floor(monotonicMs / MILLISECONDS_PER_SECOND));
}
