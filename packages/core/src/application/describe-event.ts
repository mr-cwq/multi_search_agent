import type { RunEvent, RunEventPayload } from "../domain/run-event.js";

/**
 * One fact, one line. `msa inspect` prints these, and nothing else reads them:
 * the API speaks JSON, so this is presentation and lives beside the use case
 * rather than in the CLI.
 *
 * The detail is always `key=value` pairs so a line can be read by eye and
 * grepped by a script. A payload this build does not know — a row written by a
 * newer build, which is what a rollback deploy produces — is printed verbatim
 * instead of being dropped or throwing: an operator needs to see it.
 */
export function describeEvent(event: RunEvent): string {
  const parts = [String(event.seq), event.payload.type, new Date(event.at).toISOString()];
  const detail = detailOf(event.payload);
  if (detail !== "") {
    parts.push(detail);
  }

  return parts.join("  ");
}

function detailOf(payload: RunEventPayload): string {
  switch (payload.type) {
    case "run.created":
      return `question=${JSON.stringify(payload.run.question)}`;

    case "run.status":
      return `status=${payload.status}`;

    case "step.created":
      return `step=${payload.step.id} kind=${payload.step.kind}`;

    case "step.status":
      return `step=${payload.stepId} status=${payload.status} attempts=${String(payload.attempts)}`;

    case "step.ended": {
      const parts = [`step=${payload.stepId}`, `outcome=${payload.outcome}`];
      if (payload.code !== undefined) {
        parts.push(`code=${payload.code}`);
      }
      parts.push(`attempts=${String(payload.attempts)}`);
      if (payload.usage !== undefined) {
        const { inputTokens, outputTokens, microUsd } = payload.usage;
        parts.push(
          `usage=inputTokens=${String(inputTokens)} outputTokens=${String(outputTokens)} microUsd=${String(microUsd)}`,
        );
      }
      if (payload.pricingVersion !== undefined) {
        parts.push(`pricing=${payload.pricingVersion}`);
      }
      if (payload.outputHash !== undefined) {
        parts.push(`output=${payload.outputHash}`);
      }
      if (payload.stats !== undefined) {
        // The gate's numbers, on the line that reports the judgement: a reader of
        // the log sees what was refused without fetching an artifact.
        const { claimsTotal, unsupportedTotal, citationResolveRatio } = payload.stats;
        parts.push(
          `claims=${String(claimsTotal)} unsupported=${String(unsupportedTotal)} resolved=${citationResolveRatio.toFixed(3)}`,
        );
      }

      return parts.join(" ");
    }

    case "step.retried": {
      const { stepId, attempt, retryClass, delayMs, cause } = payload;

      return `step=${stepId} attempt=${String(attempt)} class=${retryClass} delayMs=${String(delayMs)} cause=${JSON.stringify(cause)}`;
    }

    case "step.reopened": {
      const { stepId, attempt, cause } = payload;

      return `step=${stepId} attempt=${String(attempt)} cause=${JSON.stringify(cause)}`;
    }

    case "run.degraded":
      return `reason=${payload.reason} round=${String(payload.atRound)} detail=${JSON.stringify(payload.detail)}`;

    case "run.heartbeat":
      // The timestamp is already the line's third field: saying it twice would
      // be the one thing a heartbeat must not do.
      return "";

    case "run.metrics": {
      // How much ledger there is, not what is in it: one line per sample would
      // bury the run's story, and the values are in the payload for `msa export`.
      const families = new Set<string>();

      for (const sample of payload.counters) {
        families.add(sample.family);
      }
      for (const sample of payload.histograms) {
        families.add(sample.family);
      }

      return `families=${String(families.size)} counters=${String(payload.counters.length)} histograms=${String(payload.histograms.length)}`;
    }

    default:
      return `payload=${JSON.stringify(payload)}`;
  }
}



