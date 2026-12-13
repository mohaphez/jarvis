# Voice feasibility, 13 December 2026

**Partial, not a release pass.** One direct OpenCode WebRTC conversation succeeded. Continue with a direct driver experiment, not an endpoint swap. No microphone capture or model weights are required to read this report.

## OpenCode: WebRTC negotiation, not a WebSocket URL swap

The [inference catalog](https://opencode.ai/inference/v1/models) listed `gpt-live-1` and `gpt-live-1.1` with a Live base of `https://opencode.ai/inference/openai/v1`. Neither appeared in the [Go catalog](https://opencode.ai/inference/go/v1/models). Neither result establishes account entitlement.

The [OpenCode client](https://github.com/anomalyco/opencode/blob/7766dad7c7ed7a3732a285a111c72575de6d1ede/packages/ai/src/experimental/realtime.ts#L45-L72) negotiates GPT-Live by posting a session and WebRTC offer. The distinct Realtime engine is not an alias for Live. Observations from unauthenticated probes against `/inference/openai/v1/live/sessions`:

| Probe | Result | Interpretation |
| --- | --- | --- |
| WebSocket upgrade with and without a model query | HTTP 404 | No usable WebSocket handshake on this path. |
| POST naming `gpt-live-1.1` with no SDP | HTTP 400, WebRTC offer expected | Route recognizes a Live request. |
| POST with synthetic SDP header and no credential | HTTP 401, credential required | Authentication gate reached before media. Not a successful offer or entitlement check. |

[Pipecat's GPT-Live implementation](https://github.com/pipecat-ai/pipecat/blob/86d7841f87c5c36d7a3605af8118a55b9117bea5/src/pipecat/services/openai/live/llm.py) opens a WebSocket. Its configurable URL does not translate protocols. **No-go for endpoint substitution alone.** Try a direct WebRTC driver first, then compare the same media via a Pipecat pipeline with an explicit WebRTC bridge. Do not claim that all Pipecat transports are incompatible. Keep the driver contract stable. Negotiate the actual media codec rather than assuming Pipecat's 24 kHz mono PCM is the wire format.

## Cost and permission gate

The catalog listed $0.05 per input audio minute. Two 30-second trials would total $0.05 for that line item if prorated. This is not a total quote. Output, rounding, session termination and backend charges remain unverified. [Budgets](https://opencode.ai/docs/console/budgets/) check admission, not in-flight spend. [Billing](https://opencode.ai/docs/console/billing/) documents automatic top-ups. The [general model policy](https://opencode.ai/docs/console/models/) allows paid use from other clients but does not demonstrate a particular key's access or the entire delegated audio retention path.

Check model request scope, billing rules and account limits before connecting. The experiment used one session with a local 30-second timeout, no retry, no hosted reasoning backend and no fallback. A local timeout is not a provider-side spending cap.

## Direct WebRTC result

One authenticated POST for `gpt-live-1.1` with client delegation returned HTTP 201. Two synthetic 24 kHz mono PCM clips went through one audio track. No live microphone, hosted reasoning backend or external tools were used. Times below are local seconds from the start of negotiation, not provider timestamps.

| Time | Observation |
| --- | --- |
| 3.47 s | Started the 1.62-second English question, “What is a synonym for quick?” |
| 6.66 s | First received audio frame above the activity threshold. The output transcript gave “rapid”. |
| 7.24 s | Started the 2.25-second prompt “لطفاً به فارسی توضیح بده”. The transcript switched to Persian and explained the word as “سریع و تند، بدون معطلی”. |
| 17.83 s | Local connection closed after a final `session.closed` event. Usage reported 15 active seconds and zero paused seconds. |

The receiver counted 331 frames with peak absolute sample value above 350. This verifies incoming audio and transcript language switching, not pronunciation or exact interruption latency. The final example sentence was incomplete when the trial ended. At the listed rate, 15 seconds prorates to $0.0125. This is **not** a billing receipt.

## Integrated Linux voice check

A separate run used the Jarvis runtime and OpenCode driver with a synthetic audio device. It sent English and Persian clips instead of microphone input. The first voiced playback arrived about 3.32 seconds after capture started, excluding connection setup. Jarvis cleared local playback three 20 ms frames after the Persian clip began. It received 311 voiced frames after that clip ended, then stopped and closed the device.

This verifies a live connection, playback and a local interruption in one run. The counters cannot establish which response the later audio belonged to, whether the answer was in Persian or how it sounded. No reply audio was saved. The run did not measure billing or physical speaker latency.

## Linux wake experiment

Linux x86-64, Core i5-12450H, Python 3.11.14, openwakeword 0.6.0, ONNX Runtime 1.32.0, espeakng-loader 0.2.4. Use the [v0.5.1 assets](https://github.com/dscripka/openWakeWord/releases/tag/v0.5.1) `hey_jarvis_v0.1.onnx`, `embedding_model.onnx` and `melspectrogram.onnx`. No assets are included here.

Generate each phrase with `en-us` and `en+f3` at 130, 160 and 190 words per minute. Resample to signed 16-bit mono at 16 kHz, pad each end with one second of silence, and use a fresh detector for each clip. Evaluate full 1,280-sample windows. Count a clip positive if its maximum score reaches 0.5.

| Input | Observed positive clips | Peak score range |
| --- | --- | --- |
| Hey Jarvis | 6 of 6 | 0.9415 to 0.9961 |
| Hey James | 0 of 6 | 0.0008 to 0.0692 |
| How are you today? | 0 of 6 | 0.0001 to 0.0041 |
| Ten seconds of silence | 0 of 1 | below 0.0001 |
| Ten seconds of Gaussian noise, NumPy seed 42, standard deviation 800 | 0 of 1 | 0.0896 |

This establishes local inference on synthetic clips, not room accuracy, false wakes per hour or playback echo resistance. The [upstream license notes](https://github.com/dscripka/openWakeWord#license) distinguish Apache-2.0 code from CC BY-NC-SA 4.0 pretrained models. Keep stock weights out of the Apache distribution. Evaluate separately licensed weights before release.

## Still not verified

Review clipping and pronunciation with a bilingual speaker. Measure speech onset to playback silence and verify that cancelled work cannot speak later. Compare both routes with identical clips. Actual cost, delegated lookup, Pipecat integration, room noise, loudspeaker echo and release-level latency remain open under the [M1 gate](../DEFINITION_OF_DONE.md).
