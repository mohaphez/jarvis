# Local skills

A recipe is a JSON file that configures a reviewed tool. The current recipe tool is `timer`, with capability `local.timer`. English Coach is built into Jarvis and has its own permission. New behavior requires a code change and review. [Add a native tool](adding-a-tool.md)

## Customize a timer

In a private directory outside the checkout, run `jarvis skill create focus-timer`. It writes `focus-timer.json` in the current directory and refuses to overwrite an existing file.

```json
{
  "version": 1,
  "name": "focus-timer",
  "description": "Start a local timer with a fixed duration.",
  "triggers": ["start my focus timer", "زمان سنج تمرکز را شروع کن"],
  "tool": "timer",
  "capability": "local.timer",
  "arguments": {"seconds": 10}
}
```

- Keep all fields and version `1`. Use a name of 1–32 lowercase ASCII letters, digits or hyphens, starting with a letter. Use a nonblank printable description of up to 160 characters.
- Set `arguments.seconds` to an integer from 1 to 3600.
- Use 1–8 whole phrases of up to 96 characters each. Jarvis normalizes case, punctuation, spacing, common Persian letter variants and surrounding words like "Jarvis" and "please". The normalized words must contain only letters or digits. Use distinct phrases across all installed skills, including disabled ones. Wake phrases, local controls and the built-in Coach phrases are reserved.
- Use a regular UTF-8 `.json` file you own with mode `0600`, one hard link and at most 4,096 bytes. Jarvis rejects symlinks, parent traversal and duplicate or unknown fields. If an editor changes the mode, restore it with `chmod 600 focus-timer.json`.

Run these commands in the same profile.

```sh
jarvis skill install focus-timer.json
jarvis skill list
jarvis skill enable focus-timer
jarvis skill run focus-timer
jarvis skill disable focus-timer
```

Install accepts a relative or absolute path and uses the JSON `name` as the skill's identity. It installs the skill disabled. Running it before enabling it exits with an error. Install checks the registered tool, its recipe access and the matching capability. Running checks that the skill is enabled and authorized. A matching phrase or a capability declared in JSON grants nothing on its own.

Jarvis stores up to 16 recipes in `${XDG_CONFIG_HOME:-$HOME/.config}/jarvis/skills.json`, with a 65,536-byte limit and a private `0700` profile directory. The profile stores a copy, so edits to the source file after installation have no effect. To try a variation, install a recipe with a new name and distinct phrases. Stop the foreground voice process before changing skills or running a timer offline in the same profile. Voice uses the skill settings it loaded at startup.

`jarvis skill run NAME` runs the enabled timer in that terminal without a key, voice session or control socket. It reports acceptance, progress about every five seconds while time remains and a terminal outcome. Completion exits with status `0`. Rejection or failure exits with status `1`. Press Ctrl+C to interrupt an offline run.

## Run a skill by voice

Leave the recipe enabled, start Jarvis, and activate a session. Say "start my focus timer" or "زمان سنج تمرکز را شروع کن" on its own and pause. Voice commands depend on the hosted transcript and local speech timing. [Voice setup and transcript limits](../linux.md#spoken-skills-and-transcript-limits)

Jarvis runs one local job at a time in each active session. In another terminal in the same profile, use `jarvis skill status` for the latest job status and `jarvis skill cancel` to cancel the running job. You can also say "cancel timer" or "زمان سنج را لغو کن". These commands control the foreground voice process. Use Ctrl+C for a timer started with `skill run`.

Skill progress and results appear only in the local terminal. Interrupting playback leaves the job running. Sleep, mute, stop, disconnect and either session limit revoke jobs and clear their status, even if a timer is still running. A voice timer only completes if the session stays active for its full duration. [Session limits](../linux.md#voice-settings)

## Try English Coach

English Coach starts disabled. With the foreground process stopped, run `jarvis skill enable english-coach`, then start voice with `jarvis start --session-context`. After activation, say "I didn't went", pause, then say "check my grammar" or "گرامرم رو بررسی کن". Enabling the skill alone does not grant context access. `jarvis skill run english-coach` cannot supply a live session.

Coach can read one previous capture-backed utterance of up to 512 characters from the current activation. Jarvis skips recognized controls and enabled skill triggers. Its English feedback checks only `did not` or `didn't` followed by `went`, `saw`, `ate`, `had` or `made`. In the example it suggests `go` in place of `went`. Context stays in local session memory and Jarvis clears it when the session ends. The voice provider still generates the input transcript as part of the hosted conversation. [Data lifecycle](../security/privacy-and-retention.md)
