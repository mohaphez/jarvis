# Module boundaries

The local application owns the current profile, selected providers, and lifecycle. Tray and CLI call the same profile-scoped application interface. The application sends typed requests to the modules below. Provider and tool adapters translate external payloads at their respective interfaces.

| Module | Interface and ownership |
| --- | --- |
| Voice runtime | Accepts start, mute, unmute, interrupt, and stop commands. Owns microphone capture, wake detection, session and turn identity, playback, and cancellation. |
| Provider drivers | Implement the voice stream or reasoning request interface. Translate protocol data into typed events and errors. The caller supplies the selected driver and allowed context. |
| Memory | Supports saving, retrieving, and deleting summaries for an authorized profile. Owns the vault, provenance, search index, and retrieval budget. |
| Tool execution | Accepts a proposed action and a session or job identity. Owns validation, permission checks, dispatch, and action status. |
| Background jobs | Accepts an explicit work request and reports status, result, or cancellation. Owns the job deadline and execution state. Uses the same tool execution interface as a voice session. |
| Native and MCP adapters | Expose configured tool descriptions and execute the exact invocation admitted by tool execution. Return typed status and bounded result data. |

`SessionId` identifies an active conversation and `TurnId` identifies one turn within it. `JobId` identifies a background job independently. Asynchronous events carry their originating identity. Consumers check that identity and current state before playback, admitting a proposal, saving a summary, or reporting a result. Job results go to the owning profile and job view. The [job lifecycle](background-agents.md) governs when a result can reach a voice session.

The voice runtime starts with one selected voice driver. A conversation that calls for separate reasoning can submit an allowed text turn through the reasoning interface. Both routes submit structured actions to the same executor. The [provider interfaces](provider-drivers.md) vary by transport and capability. The executor's adapter seam varies by action destination and already has two known implementations, native and MCP.
