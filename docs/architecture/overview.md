# Architecture overview

Jarvis is a local-first voice assistant for Linux. A voice session starts with the local “Hey Jarvis” wake word or an explicit start from the tray or CLI. The user can speak English, Persian, or switch between them during a session. The tray and CLI show the same microphone, session, and background job state.

The local application owns microphone access, speaker playback, provider selection, permission checks, memory, and job state. A configured voice provider receives audio only during an authorized active session. A reasoning provider receives the turn context allowed for its destination. Both can propose actions. The local executor decides whether an action may run, using the [permission model](../security/permission-model.md).

Memory is opt-in. The user can keep short, reviewable summaries in a local Markdown vault and delete them through Jarvis. Lessons work independently of connected accounts, and a private lesson keeps memory disabled. Background work starts from an explicit request with a deadline and limited permissions. It can finish after the voice session ends and reports through the local application. [Product journeys](../PRODUCT.md)

The [module boundaries](module-boundaries.md) describe ownership and the interfaces between modules. The [voice runtime](voice-runtime.md) and [provider drivers](provider-drivers.md) describe capture and provider selection. The [memory](memory.md), [tool execution](tool-execution.md), [background agents](background-agents.md), and [MCP](mcp.md) designs define local data and action handling. [Platform support](platform-support.md) covers the Linux profile and distribution.

This milestone records the design. Runtime claims need the evidence in the [definition of done](../DEFINITION_OF_DONE.md).
