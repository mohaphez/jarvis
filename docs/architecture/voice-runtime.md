# Voice runtime

## Capture and session state

In standby, microphone frames feed the local wake detector through a bounded in-memory buffer. The wake phrase is “Hey Jarvis.” Ambient frames and the detector buffer stay on the device and are discarded. A local wake or explicit start opens a new session with the selected voice driver if the user's settings authorize that connection. Capture sent to the driver starts after activation. The local runtime gives a visible or audible activation signal and shows connection failures.

| State | Microphone | Provider and output |
| --- | --- | --- |
| Disarmed | Capture closed. | Voice session closed and audio output stopped. |
| Standby | Local wake detector only. | Voice session closed. |
| Active | Session audio can go to the selected driver. | Output allowed for the current turn. |
| Muted | Capture closed, including wake detection. | Pending voice output and turns are cancelled. |

Mute takes priority over wake, start, and reconnect. Mute closes the stream and ends the session. Unmute returns to standby if wake detection is enabled, or disarmed otherwise. Stop ends the session, closes the stream, and clears capture and playback queues. The runtime returns to standby or disarmed according to the wake setting. Stop while muted leaves the microphone closed. The tray and CLI expose these controls even when a provider is unavailable.

## Interruption and disconnect

Use local speech onset during playback to detect barge-in in either language. For the active session, invalidate the old turn, flush speaker audio, and cancel the provider response. Start a new turn for the interrupting utterance. Associate queued frames, responses, and proposals with their session and turn so late events from cancelled work are discarded. The voice path preserves language changes within a turn and leaves language selection available when automatic detection is uncertain.

“Stop talking” cancels the reply and clears the speaker queue. “Go to sleep” ends the session. Job cancellation targets the job explicitly. Interrupting playback leaves unrelated jobs running under their own grants. The local emergency stop also invalidates pending approvals and interrupts affected jobs under the [permission model](../security/permission-model.md).

On provider disconnect, invalidate the session before clearing queues and closing the stream. Pending voice proposals expire with the session. Show the failure locally and return to standby or disarmed according to the capture setting, while respecting mute. A subsequent wake or explicit start opens a fresh session with the selected driver. Treat already dispatched actions by their recorded status under [tool execution](tool-execution.md).
