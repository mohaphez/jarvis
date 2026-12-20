# Tray, private IPC and explicit startup

Checked 19 December 2026 on a private Xvfb display with disposable XDG roots.

## Contract

- `jarvis tray` starts a long-lived tray process requiring an X11 `DISPLAY` (no implicit Wayland
  tray), a private `$XDG_RUNTIME_DIR/jarvis/tray.sock` socket (owner-only directory, mode 0600)
  and a small GJS GTK status icon child. It refuses a second live tray by probing the socket.
- JSON-line IPC accepts only `{version:1, action}` for `status`, `pause`, `resume`,
  `emergency-stop`, `quit`. `jarvis tray status|pause|resume|emergency-stop|quit` sends one request
  to that private socket. Pause maps to the owner's existing `mute` control command (closes
  microphone and ends conversation); resume maps to `unmute` (never starts a conversation);
  emergency-stop maps to `shutdown` through the existing same-user control socket checks. Tray
  status reports owner availability honestly without leaking content.
- **Emergency-stop scope:** the tray command sends the running owner's `shutdown`; it stops the
  owner conversation, hosted connection, independent jobs/Coach and reminders, and returns
  control. It does not signal or terminate a separately running `jarvis desktop` process or
  unrelated applications; desktop visits retain their own emergency-stop/exit/lock-withdrawal
  behavior and stop only processes they launched. Nothing claims to close unrelated apps.
- `jarvis tray autostart on|off|status` manages only an owned, recognized
  `$XDG_CONFIG_HOME/autostart/jarvis-tray.desktop` (fallback `~/.config/autostart`) carrying the
  managed marker and required desktop-entry fields. A foreign, symlinked, unreadable or oversized
  entry at that path is preserved untouched and on/off report refusal (non-zero); an absent `off`
  is a successful no-op and repeating `on` on the identical managed entry is idempotent.
  Writes use an exclusive owner-only temporary file, fsync and atomic rename (never truncation);
  `off` removes only the recognized managed entry and syncs the directory.
- The entry invokes the stable installed launcher (`<prefix>/bin/jarvis tray`) validated against
  the managed launcher for that installation prefix, never the versioned
  `runtime/node`/release path. Upgrade/rollback selection changes keep the same path working.
  Autostart is opt-in, reversible and never touches system services or other users' roots.

## Verification

Run the tray under `xvfb-run` with disposable XDG roots and a same-user control server: verify
private socket mode, `status`/`mute`/`unmute`/`shutdown` arrival, `quit` cleanup. In disposable XDG
config paths, write a foreign `jarvis-tray.desktop`, verify `autostart on`/`off`/`status` refuse
and its bytes stay identical; enable a managed entry from an installed bundle, verify its `Exec`
is the stable prefix launcher, repeat `on` (idempotent), update/reinstall a selected version and
verify the same entry still launches/removes cleanly. While a separate `jarvis desktop` session is
open at its menu, send tray emergency-stop and confirm the owner receives `shutdown` while the
desktop visit remains independent (until its own stop, exit or lock withdrawal).

The fresh checkpoint verified tray commands and autostart ownership/atomic/stable-launcher/upgrade
behavior plus emergency-stop consequences in disposable XDG roots.
- **NOT VERIFIED:** a physical desktop panel/tray host, desktop autostart launch at login,
  click-through of GTK menu items on a real session, and Wayland panels.
