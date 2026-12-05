// Fish Audio S3 Pro Free (released 2 December 2026) is $0 under fair-use limits,
// and s2.1-pro-free automatically routes to s3-pro-free at $0 per Fish docs.
// Paid models (e.g. s3-pro, s2.1-pro, drama-3) always require explicit opt-in
// (FISH_ALLOW_PAID=1), never a silent upgrade.
export const FREE_FISH_MODEL = 's3-pro-free';
export const FREE_FISH_MODELS = new Set(['s3-pro-free', 's2.1-pro-free']);

function guardError(message) {
  const err = new Error(message);
  err.guard = true; // permanent: never retried, never treated as a vendor auth failure
  return err;
}

export function isFreeFishModel(model) {
  return FREE_FISH_MODELS.has(String(model || '').trim());
}

export function paidFishAllowed(env = process.env) {
  return env.FISH_ALLOW_PAID === '1';
}

export function assertFishModelAllowed(model, { allowPaid = false } = {}) {
  const normalized = String(model || '').trim();
  if (isFreeFishModel(normalized)) {
    return;
  }
  if (!allowPaid) {
    throw guardError(`Paid Fish synthesis (${normalized || 'unknown'}) blocked; set FISH_ALLOW_PAID=1 to authorise it, use ${FREE_FISH_MODEL}, or fall back to --provider deepgram.`);
  }
}

/** Backwards-compatible strict check: free model only. */
export function assertFreeFish(model) {
  assertFishModelAllowed(model, { allowPaid: false });
}

/** Whether a paid-model auth failure may drop to the free model right now. */
export function freeFishFallbackAvailable() {
  return true;
}
