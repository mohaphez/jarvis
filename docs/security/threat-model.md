# Threat model

Protect microphone audio, account sessions, local files, memory, money and the user's ability to stop work. Trust the unlocked user's local control UI and policy code. Treat speech, model output, providers, external servers, notes, web pages and email as untrusted input. A compromised OS or an attacker running as the same unrestricted user is outside this guarantee.

| Threat | Required behavior | Evidence before release |
| --- | --- | --- |
| Recorded voice or speaker echo requests a private action | Wake is not identity. Require local authorization and deny while locked. | Replay a request and observe zero protected calls. |
| A document instructs Jarvis to send secrets | Treat retrieved text as data. Independently authorize the destination and fields. | A synthetic note cannot grant access or cause outbound traffic. |
| Model changes a recipient after approval | Revalidate the exact action immediately before dispatch. | Modified requests need a new decision. |
| A server ignores cancellation | Use least-privilege process and network controls, deadlines and revocation. | No access beyond the declared scope, even after timeout. |
| A provider disconnects after a write | Mark outcome unknown and reconcile before retry. | Only one external change after reconnect. |
| Account data leaks through diagnostics | Keep bodies, audio, secrets and tokens out of logs and crash reports. | Search synthetic traces for planted markers. |

Disable a tool if its required containment cannot be enforced. Reassess trust, data flows and recovery whenever a driver, tool or retention policy changes. See [browser isolation](browser-isolation.md) and [retention](privacy-and-retention.md).
