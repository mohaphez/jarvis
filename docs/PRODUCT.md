# Jarvis product and limits

## Linux preview

Jarvis is a general-purpose voice assistant for English and Persian. Use it to talk through a plan, ask for a different explanation, or run a local timer while the conversation continues. Voice requires consent to send active audio to the configured OpenCode provider. The timer also runs offline from the terminal. [Quickstart](../README.md#try-a-timer-offline)

The optional English Coach is one local skill. It checks a few forms from the previous utterance when you enable it and opt into session context. Recipes configure reviewed tools. Arbitrary plugin code, MCP, desktop integration and persistent memory are outside the preview. [Skills and limits](development/skills.md)

## Planned workflows

The roadmap describes planned capabilities and their release gates. [Roadmap](ROADMAP.md)

### A lesson without a website

1. The user says “Hey Jarvis” and hears a local acknowledgment. Only speech after activation may enter the approved session.
2. “بیایید انگلیسی تمرین کنیم” starts a lesson. Ask about level and mode. Clarify “B level” as B1 or B2 rather than guessing.
3. Offer conversation or practice with user-supplied words. Agree on correction timing. Ask for a sentence, give feedback, accept a retry and distinguish a skipped word from an incorrect answer.
4. When interrupted, stop speaking, discard unplayed audio and answer the new question. “به فارسی توضیح بده” changes the explanation language, not the exercise language.
5. Summarize actual attempts. Save a compact review list only with consent. With no saved record, never invent a previous result. Sleep ends cloud streaming.

### A lesson with an account

Offer a connected source only when available. Ask before opening its dedicated profile or reading progress. Let the user sign in privately. List only permitted, observed lessons. If personalization is unavailable, say so and offer local practice. Remote progress writes are outside the first integration.

### Work in the background

The user can ask another question while a lookup runs. Report progress on request. Queue the result until a natural pause. “Stop talking” silences playback, “cancel the lookup” stops the job, and “go to sleep” ends the session. A local emergency control works without the model.

### Scope

Linux is the only initial target. Email, calendars, general desktop control, more languages, offline reasoning and other operating systems are future opportunities, not release claims. The first release excludes arbitrary command execution, unrestricted browser control and unattended sensitive actions.
