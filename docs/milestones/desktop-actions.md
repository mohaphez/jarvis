# Permissioned desktop observation and actions

Checked 19 December 2026 on a private Xvfb X11 surface. This is X11-only; no Wayland backend or
implicit Wayland support is offered.

## Contract

- `jarvis desktop` needs a private terminal, a supported X11 `DISPLAY` and trusted desktop lock
  observation. It subscribes once and waits up to 15 seconds on that same observer for a current
  verified unlock. Supported transient states (`starting`, `verification_required`, `locked`,
  `changed`) wait, showing at most one instruction (`verification_required` asks for a 3-second
  lock/unlock cycle; `locked` asks to unlock). Terminal observer errors
  (`observer_unavailable`, `session_unavailable`, `stale`, `invalid_observation`,
  `subscriber_failed`, `closed`) refuse immediately. The wait is cancellable by signal/Ctrl-C and
  never bypasses a verified lock.
- The menu lists titled mapped X11 windows (bounded list), confirms one exact window by
  title/class/id, and scopes every subsequent action to that identity. Observer withdrawal (lock,
  authority change, failure) aborts an active menu or operation immediately, clears the selected
  window and closes only app processes this session started; unlocking does not resume that
  visit. Emergency stop and Exit end the visit with the same scoped cleanup.
- Allowed apps are owner-enabled curated identities from a fixed reviewed catalog (currently one
  safe `xmessage` identity with fixed command and arguments). Configuration stores only the
  identity id; arbitrary executable paths, shell commands and arbitrary arguments are refused.
  A launch snapshots existing window ids first, requires a newly created window matching the
  fixed title/class and, when provided, the launched process's `_NET_WM_PID`; a preexisting
  matching-title window is never bound. Timeout/failure stops only the process this session
  spawned and never kills or claims to close unrelated windows or apps.
- `inspect` reads identity, geometry, PID and focus only; no screenshot, OCR or clipboard is
  captured. Focusing, clicking and typing use an explicit exact-target confirmation and controlled
  focus handoff when the terminal currently holds focus. The helper re-checks title/class/id and
  current X11 input focus immediately before input; focus drift, target change, missing window or
  lock aborts without input. Window identity is re-verified after input.
- Bounds: helper arguments/responses are size-limited, helper calls time out after 3 s, and the
  helper and curated app receive a whitelisted X11 environment (`GDK_BACKEND=x11`, no Wayland
  variable). No screen content or typed text is logged.

## Verification

Reproduce a private synthetic check on a disposable XDG runtime with `xvfb-run` and a disposable
X11 peer window (for example a local GJS/GTK window you start yourself) and a reviewed
`desktop.json` containing only `{ "version": 2, "apps": [{ "id": "xmessage" }] }`. Run
`jarvis desktop` from the private terminal and exercise:

1. An observer sequence `starting → verification_required → locked → unlocked` with the single
   verification instruction; a `starting → observer_unavailable` terminal error refuses at once
   without listing anything.
2. Launch the curated `xmessage` while a preexisting window with the same title exists: only the
   newly created window is reported; after emergency stop the preexisting window and process
   remain and the spawned one is stopped.
3. Approve one window, confirm and type bounded ASCII, confirm and click, and verify delivery to
   the peer. Focus another window before an input helper call and verify `focus_drift` refuses
   without input. Change the synthetic observer to locked while the menu is open and verify the
   session exits promptly with the withdrawal line.

The fresh synthetic checkpoint recorded all of these behaviors (curated launch binding with a
preexisting same-title window, controlled focus handoff from a terminal to an approved window,
type/click delivery, identity/focus drift refusal, lock withdrawal abort and emergency stop). It
used only private Xvfb/GJS/XMessage fixtures and disposable XDG roots.
- **NOT VERIFIED:** physical displays, real window managers, Wayland, other desktop apps, screen
  capture/redaction beyond no-capture design, long-running multi-window workflows, or killing of
  processes a launched app forks.
