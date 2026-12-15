# Implementation order

Start with the [TypeScript feature records and current priorities](milestones/README.md) for what works, what needs evidence and what comes next. The original design sequence below maps [handoffs](handoffs/README.md) to [release gates](DEFINITION_OF_DONE.md). Its Python foundation is historical, not the current runtime. Partial implementations do not establish release readiness.

| Gate | Handoff | Dependency and decision |
| --- | --- | --- |
| M0 | [Design](handoffs/M0.md) | Agree on boundaries and evidence before implementation. |
| M1 | [Feasibility](handoffs/M1.md) | M0. Verify entitlement and voice quality before spending on alternatives. |
| M2 | [Python foundation](handoffs/M2.md) | M1. Freeze Linux runtime and configuration interfaces. |
| M3 | [Voice](handoffs/M3.md) | M2. Prove interruption before adding tasks. |
| M4 | [Memory](handoffs/M4.md) | M3. Keep retrieval off the playback path. |
| M5 | [Execution](handoffs/M5.md) | M3. Can proceed alongside M4 after session identity is fixed. |
| M6 | [Desktop](handoffs/M6.md) | M4 and M5. Enable trusted approvals. |
| M7 | [MCP](handoffs/M7.md) | M6. Use the same executor. |
| M8 | [Tutor](handoffs/M8.md) | M6. Can proceed alongside M7. |
| M9 | [Learning sources](handoffs/M9.md) | M8. Gate account access on permission and evidence. |
| M10 | [Provider portability](handoffs/M10.md) | M7 and M8. Can run alongside M9. |
| M11 | [Distribution](handoffs/M11.md) | Review all earlier gates and publish only verified capabilities. |
