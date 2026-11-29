// Conservative expiry: vendor states free access through November 30, 2026.
// After that the free model is refused. Paid synthesis needs an explicit opt-in
// (FISH_ALLOW_PAID=1 plus FISH_AUDIO_MODEL=s2.1-pro), never a silent fallback.
export const FREE_FISH_MODEL = 's2.1-pro-free';
export const FREE_FISH_UNTIL = Date.parse('2026-12-01T00:00:00Z');

function guardError(message) {
  const err = new Error(message);
  err.guard = true; // permanent: never retried, never treated as a vendor auth failure
  return err;
}

export function paidFishAllowed(env = process.env) {
  return env.FISH_ALLOW_PAID === '1';
}

export function assertFishModelAllowed(model, { allowPaid = false, now = Date.now() } = {}) {
  if (model === FREE_FISH_MODEL) {
    if (!Number.isFinite(now) || now >= FREE_FISH_UNTIL) {
      throw guardError('Verified Fish free window expired; recheck vendor terms, or set FISH_ALLOW_PAID=1 with FISH_AUDIO_MODEL=s2.1-pro, or render with --provider kokoro.');
    }
    return;
  }
  if (!allowPaid) {
    throw guardError(`Paid Fish synthesis (${model}) blocked; set FISH_ALLOW_PAID=1 to authorise it.`);
  }
}

/** Backwards-compatible strict check: free model only, inside the free window. */
export function assertFreeFish(model, now = Date.now()) {
  assertFishModelAllowed(model, { allowPaid: false, now });
}

/** Whether a paid-model auth failure may drop to the free model right now. */
export function freeFishFallbackAvailable(now = Date.now()) {
  return Number.isFinite(now) && now < FREE_FISH_UNTIL;
}
