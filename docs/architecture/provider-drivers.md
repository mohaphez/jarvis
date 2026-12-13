# Provider drivers

The application selects a voice driver and a reasoning driver explicitly per profile. Voice is a cancellable stream. Reasoning is a cancellable request with text context and structured output. Either driver can propose an action through the same local executor.

| Interface | Request and result |
| --- | --- |
| `VoiceDriver.open(VoiceSessionRequest) → VoiceSession` | Opens a stream scoped to a session. The application submits turn-tagged audio frames and receives turn-tagged audio, text, action proposals, completion, or typed failure events. The application can cancel a turn and close the session. |
| `ReasoningDriver.run(ReasoningRequest, Cancellation) → ReasoningResult` | Accepts a session turn or job identity, text, allowed context, and eligible tool descriptions. Returns text, action proposals, or a typed failure. Job calls inherit the caller's deadline. |

Both interfaces report unsupported capabilities, authentication failure, timeout, and transport failure. The runtime can check declared capabilities before starting a session. Live voice adapters may generate replies directly. The runtime calls a separate reasoning driver only as part of the selected configuration and only with context allowed for that destination.

Pipecat is a candidate for implementing the voice pipeline and handling media transport. It needs a Linux spike for local wake integration, English and Persian barge-in, and prompt stream cancellation. The application keeps capture policy, session identity, and permissions outside the framework.

OpenCode GPT-Live is the first provider route to investigate. Supported account authentication, model entitlement, and a usable live audio interface are unverified. Verify the documented interface and account scope before enabling it or committing spend. Verify each supported capability independently, including whether the OpenCode route can implement the reasoning or voice interface.

Direct OpenAI, Gemini, and Grok drivers are later candidates. Each must document its supported capabilities, credential requirements, and data destination before use. If the selected route is unavailable, the application reports the failure and waits for user action. Provider changes require explicit selection. Failed audio and turns are discarded, and the application never switches providers or replays their payloads automatically.
