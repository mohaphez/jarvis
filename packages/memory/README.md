# @jarvis/memory

Opt-in local memory that the owner reviews. Jarvis saves a short summary only after the owner
approves its exact text and source. Each summary is one Markdown file. The owner can find
summaries by topic or by the local day of their source, inspect where each came from, correct it
and forget it. The [private `jarvis memory` visit](../../docs/typescript-cli.md#private-reviewed-memory)
uses this library after explicit opt-in and desktop verification. Access ends when the visit
closes or the desktop locks. Voice conversations and provider requests do not use the vault.
The library never calls a provider, speaks, records audio or captures transcripts.

The separate [ConversationArchive](src/conversations.ts) stores opted-in dated sessions,
turns, thread links and local Timer events in SQLite. The caller owns consent and the
profile lease. See [Conversations](../../docs/typescript-cli.md#conversation-memory).

Feature record: [Reviewed memory](../../docs/milestones/reviewed-memory.md).

## Use

```ts
import { MemoryVault, serializeContribution } from "@jarvis/memory";

// Throws MemoryError("disabled") unless the owner opted in through a trusted local setting.
const vault = await MemoryVault.open({ ownership, profilePath, optedIn: true });

// One scope per source session or owner action. Abort it when the session ends, turns private
// or the owner withdraws memory. isPrivate() is sampled at every step.
const scope = { signal: session.signal, isPrivate: () => session.private };

const saved = await vault.save(scope, {
  provenance: { kind: "session", source: "session-7f3a", sourceAt: startedAt },
  text: proposedSummary, // short, written for the owner, never a transcript
}, reviewer); // reviewer.review(frozenView, signal) resolves literal true for explicit approval

const found = await vault.recall(scope, { topic: "past tense", day: "yesterday", timeZone: "Asia/Tehran" });
// found.status: "none" | "match" | "ambiguous" (the owner selects by ID) | "list" (no filters)
const record = await vault.inspect(scope, found.ok ? found.hits[0]?.id ?? "" : "");
await vault.correct(scope, id, replacementText, reviewer);
await vault.forget(scope, id, reviewer);

const context = serializeContribution(found.ok ? found.hits : []); // at most 2,500 bytes, provenance included
if (await vault.confirm(scope, context)) {
  // Every source is still exactly as serialized. Sharing with a provider needs its own consent.
}
await vault.close(); // before the owner releases the profile
```

After `open`, which throws `MemoryError`, operations return `{ ok: false, reason }` instead of
throwing, and `confirm` returns `false`. `reason` is one of `invalid`,
`private`, `withdrawn`, `closed`, `busy`, `declined`, `expired`, `conflict`, `not_found`, `full`,
`unreadable`, `storage` or `unavailable`. `unreadable` and `storage` include a file error code,
never file text.

## Runnable example

Run from the workspace root after `pnpm run build`. Everything stays in a disposable directory.
The reviewer approves automatically for this offline demonstration only.

```js
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { MemoryVault, serializeContribution } from "./packages/memory/dist/index.js";
import { acquireProfileOwnership } from "./packages/security/dist/index.js";

const directory = await mkdtemp("/tmp/jmemory.");
await mkdir(`${directory}/runtime`, { mode: 0o700 });
const profilePath = `${directory}/profile/profile.json`;
const owner = await acquireProfileOwnership(`${directory}/runtime`, profilePath);
if (!owner.ok) throw new Error(owner.error.code);
const session = new AbortController();
const scope = { signal: session.signal, isPrivate: () => false };
const reviewer = { review: async (view) => { console.log("review", view.action, view.text); return true; } };
let vault;
try {
  vault = await MemoryVault.open({ ownership: owner.ownership, profilePath, optedIn: true });
  const saved = await vault.save(scope, {
    provenance: { kind: "session", source: "synthetic-session-1", sourceAt: Date.parse("2026-03-08T05:30:00Z") },
    text: "Grammar: irregular past tense. گرامر: زمان گذشته.",
  }, reviewer);
  const byDay = await vault.recall(scope, { day: "2026-03-08", timeZone: "America/New_York" });
  const byTopic = await vault.recall(scope, { topic: "گذشته" });
  const context = serializeContribution(byTopic.hits);
  console.log({ day: byDay.status, topic: byTopic.status, bytes: context.bytes, current: await vault.confirm(scope, context) });
  await vault.correct(scope, saved.id, "Grammar: past simple of irregular verbs. گرامر: گذشته ساده.", reviewer);
  const forgotten = await vault.forget(scope, saved.id, reviewer);
  console.log({ forgotten: forgotten.ok, after: (await vault.recall(scope, { topic: "grammar" })).status });
} finally {
  await vault?.close();
  await owner.ownership.release();
  await rm(directory, { recursive: true });
}
```

After the save review, it prints `{ day: "match", topic: "match", bytes: ..., current: true }`.
The correction and forget reviews follow, then `{ forgotten: true, after: "none" }`.
Node 22 also prints an `ExperimentalWarning` for SQLite.

## Storage

Records live in `<profile>.memory/` beside the profile, for example
`~/.config/jarvis/profile.json.memory/<id>.md`. The directory is `0700` and each file `0600`.
Group or other access, symbolic links and wrong owners are refused, never repaired. A file looks
like this:

```markdown
---
jarvis-memory: 1
id: 3f9c0e5b7a1d4c2e8b6a9d0f1e2c3b4a
revision: 2
source-kind: session
source: synthetic-session-1
source-at: 2026-03-08T05:30:00.000Z
created-at: 2026-03-08T06:00:00.000Z
reviewed-at: 2026-03-09T08:15:00.000Z
---

Grammar: past simple of irregular verbs. گرامر: گذشته ساده.
```

You may edit the summary in an editor. Jarvis uses the current file text and refuses a pending
correction made before your edit. A file that no longer parses is reported as unreadable. It
never supplies text, and it can still be forgotten. The files are readable Markdown. Jarvis does
not encrypt them. Synced folders, backups and editor swap files keep their own copies, and
forgetting a record cannot remove those copies.

## Limits

All bounds are in `MEMORY_LIMITS`: 256 records, 2,000 UTF-8 bytes per summary, 8 KiB per
file, 512 directory entries per scan, four operations at once, a five-minute review window,
200 query characters and 8 terms, 5 results by default and at most 8, and a 2,500-byte
serialized contribution. No tokenizer produces a token shorter than one byte, so 2,500 bytes
stays within the 2,500-token memory budget.

Topic search builds an in-memory SQLite FTS5 index from the files just read, queries it once
and closes it. Matching is by word prefix: "vocab" finds "vocabulary". Arabic and Persian
spellings of yeh and kaf match each other, and Persian digits match ASCII digits. A zero-width
non-joiner counts as a word break, so "می‌خواهم" is found by "می خواهم" or "خواهم", not by
"میخواهم". Day lookup needs an explicit IANA time zone and uses the shared calendar rule in
`@jarvis/configuration`.
