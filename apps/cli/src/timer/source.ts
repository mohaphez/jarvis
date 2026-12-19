import type { ReviewedModulePin } from "../modules/broker.js";

/** Exact reviewed Timer 0.3.0 local-actions identity. New bytes require a new version and pin. */
export const REVIEWED_TIMER = Object.freeze({
  id: "timer",
  version: "0.3.0",
  capability: "timer",
  server: "timer",
  tool: "timer.start",
  actions: Object.freeze([
    "timer.describe",
    "timer.start",
    "timer.list",
    "timer.status",
    "timer.cancel",
    "timer.events",
    "timer.ack",
  ] as const),
  sha256: "f1eafd8d4eb320eb57e723ea99bd12b39fedf4cf026c34f154882e87ad7432b1",
  fingerprint: "f204b047398e51b67d34a82fa1ea4281e9852c514d3e592bfca49c368e00188c",
});

export const REVIEWED_TIMER_PIN: ReviewedModulePin = Object.freeze({
  module: REVIEWED_TIMER.id,
  version: REVIEWED_TIMER.version,
  sha256: REVIEWED_TIMER.sha256,
  capability: REVIEWED_TIMER.capability,
  server: REVIEWED_TIMER.server,
  actions: REVIEWED_TIMER.actions,
  fingerprint: REVIEWED_TIMER.fingerprint,
});
