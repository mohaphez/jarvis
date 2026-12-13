# Implementation order

Start with the [shared handoff](handoffs/README.md). Each linked milestone owns one release gate in the [definition of done](DEFINITION_OF_DONE.md). The order below is the default integration order.

The Linux preview includes voice conversation, a local timer and optional English Coach. The preview exercises a subset of the voice and skill workflows while the feasibility checks and milestone release gates remain open. [Product and limits](PRODUCT.md) · [Voice feasibility](providers/voice-feasibility.md)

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
