'use strict';

/**
 * Interaction lifecycle states.
 *
 * These mirror the InteractionStatus union in @google/genai
 * (dist/genai.d.ts): "in_progress" | "requires_action" | "completed" |
 * "failed" | "cancelled" | "incomplete" | "budget_exceeded" | "queued" |
 * "requires_continuation".
 *
 * "pending" is ours alone: a row exists locally but the submit call has not
 * come back yet, so there is no interaction_id to poll.
 */

const PENDING = 'pending';

// Reached a final state. Polling one of these again tells you nothing new.
const TERMINAL = Object.freeze(['completed', 'failed', 'cancelled', 'incomplete', 'budget_exceeded']);

// Paused at a single-hop token cap with a continuation_token. Polling the same
// interaction_id tells you nothing new; `gemcatch continue` resumes the decode.
const RESUMABLE = Object.freeze(['requires_continuation']);

// Still moving. `gemcatch sync` refreshes exactly these.
const ACTIVE = Object.freeze(['in_progress', 'queued', 'requires_action']);

const DONE_SET = new Set(TERMINAL.concat(RESUMABLE));
const RESUMABLE_SET = new Set(RESUMABLE);

function isDone(status) {
  return DONE_SET.has(status);
}

// Did the task finish with something worth reading?
function isSuccess(status) {
  return status === 'completed';
}

function isResumable(status) {
  return RESUMABLE_SET.has(status);
}

function isInFlight(status) {
  return Boolean(status) && !DONE_SET.has(status);
}

module.exports = { PENDING, TERMINAL, RESUMABLE, ACTIVE, isDone, isSuccess, isResumable, isInFlight };
