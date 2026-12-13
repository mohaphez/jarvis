# Platform support

Linux is the first supported platform. Run the core as an unprivileged user process in the desktop session where the microphone and speaker are available. The tray and CLI talk to the same local process over profile-scoped IPC, protected by user-only permissions and peer identity checks. Wake detection and launch at login require opt-in. Mute and stop work locally even if the network is down.

Use a dedicated Jarvis profile with user-only permissions for provider and MCP configuration, state, and optional memory. Resolve config, data, and runtime directories using Linux XDG conventions, with separate job-owned working directories. Store credentials in the OS credential store. If it is unavailable, disable features that require stored credentials. Pass only the configured credential to the driver or tool that needs it. Restrict subprocess inheritance of profile files, environment, and network access. [Data lifecycle](../security/privacy-and-retention.md)

A connected learning source that needs a browser uses its own dedicated browser profile. The user authorizes opening it and signs in privately. The learning source stays unavailable until access is observed and approved. Tutoring without that source remains available through the configured drivers. [Browser isolation](../security/browser-isolation.md)

Voice capture and playback sit behind the local audio interface used by the voice runtime. The Linux adapter must handle permission denial, device loss, and desktop session changes by reporting the error and closing the affected stream. Tray support can vary with the desktop environment. The CLI exposes the equivalent session and mute controls when no tray is available.

Distribution targets a user-installable release with documented dependencies, startup, upgrades, and uninstall. Verify install and removal on named Linux environments before claiming support, including how the user can retain or delete their profile and vault. Other operating systems require their own audio and desktop adapters and verification.
