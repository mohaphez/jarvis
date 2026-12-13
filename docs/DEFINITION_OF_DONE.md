# Definition of done

These are unchecked requirements, not results. For every applicable item record revision, platform, scenario, expected and observed behavior, evidence location and owner. Use **PASS** only with evidence, **FAIL** for a mismatch, **NOT VERIFIED** for missing proof and **DEFERRED** for an explicitly postponed item with rationale and a revisit condition. Required failures, gaps and deferrals block that claim. An optional integration may ship disabled and unadvertised. Never defer security for an enabled feature.

## M0. Design

- [ ] A contributor can follow the product journey through architecture, threats, handoffs, dependencies and checks without credentials.
- [ ] Links resolve, no private artifacts are staged, the license is included and an independent reviewer has checked security and scope.

## M1. Feasibility

- [ ] Record model, endpoint, account entitlement, cost units, possible delegated charges, data policy and a consented spend limit before streaming.
- [ ] Prove direct and candidate framework behavior with an English turn, Persian turn, interruption and delegated result. Record incompatibilities, hardware and measured cost, not just catalog availability.
- [ ] Measure local wake accuracy and false wakes with room noise, silence and speaker playback. Verify redistribution rights separately for detector code and weights.

## M2. Foundation

- [ ] Install reproducibly as an ordinary Linux user. Validate missing devices, locked keyring, invalid configuration and clean shutdown without leaking secrets.

## M3. Voice

- [ ] Verify no standby audio leaves the device, no pre-wake buffer is sent and no session survives sleep. Mute closes capture even during reconnect.
- [ ] Switch languages, interrupt and disconnect. No echo loop, stale speech, unexpected provider switch or duplicate action follows.
- [ ] Measure the latency targets below under load. Record cold connection separately.

## M4. Memory

- [ ] Prove opt-in recall, source inspection, edit, export, deletion, index recovery and a 2,500-token retrieval ceiling. Private sessions leave no searchable record.
- [ ] Revoke sharing during retrieval. Stale context and instructions embedded in notes must never bypass policy.

## M5. Execution

- [ ] Denied, expired, malformed, replayed and modified actions cannot run. Concurrent duplicate requests produce at most one protected effect.
- [ ] Demonstrate bounded queues, deadlines, cancellation, revocation, progress and recovery from uncertain writes while conversation remains responsive.

## M6. Desktop

- [ ] Tray and CLI agree on state. Test keyboard operation, Persian RTL, mixed text, lock, mute, opt-in autostart and offline emergency stop.
- [ ] A recorded voice cannot approve a sensitive action. The local prompt shows exact fields, destination and consequences.

## M7. MCP

- [ ] A disabled, changed, hanging or hostile server cannot gain extra privileges, access unrelated secrets, stall speech or survive shutdown.

## M8. Tutor

- [ ] Complete free conversation and vocabulary practice offline from learning websites. Check B1/B2 clarification, corrections, retry, accurate summary and optional recall.

## M9. Learning sources

- [ ] For each enabled source verify permitted use, user-controlled authentication, actual lesson selection, limited extraction, expiry, logout and no unrelated account access. Show local fallback when unavailable.

## M10. Portability

- [ ] Two real drivers pass the same core journey without tool changes. Show unsupported capability handling, explicit selection, cost controls and no silent transfer.

## M11. Release

- [ ] Run the configured full suite and static checks on every supported runtime. Review all exceptions, dependency licenses, CI, packaging and public history for leaks.
- [ ] Reproduce install, upgrade, startup, shutdown and uninstall on clean Linux. Preserve user data unless deletion is explicitly requested.
- [ ] Verify a private reporting channel, release notes, configuration and troubleshooting instructions, known limitations and rollback instructions. Resolve critical defects before release.

## Performance evidence

Measure at least 30 attempts per scenario on named reference hardware with fixed audio settings. Report p50, p95, misses and timeouts, including concurrent work. Initial p95 targets: wake detection to local cue ≤300 ms, speech onset to playback silence ≤200 ms, end of speech to first audible answer in an established session ≤1.5 s, task submission to acknowledgment ≤500 ms and local cancel to acknowledgment ≤300 ms. Acknowledgment is not proof of completion. Report provider, network conditions and cold-start delay separately. Record standby traffic without retaining microphone payloads.
