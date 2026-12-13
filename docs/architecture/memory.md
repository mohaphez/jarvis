# Memory

Memory starts disabled. A user can opt in to profile-local memory and review a proposed summary before saving it. The vault stores one Markdown file per memory with a stable ID, provenance, timestamps, and summary text. Provenance identifies the local source session or imported file and its date. It carries enough context to inspect or delete the memory without retaining raw audio or full transcripts.

A private lesson disables memory retrieval, memory drafts, and memory writes for its entire session, including callbacks after interruption or disconnect. A spoken recap can use the current lesson attempts during the session. The application drops any save proposal whose source session is private or whose save eligibility has expired. The local runtime discards audio and transcripts when the session ends.

## Index and retrieval

Markdown is canonical. SQLite FTS5 indexes only the opted-in vault and can be rebuilt from it without a provider call. The memory module serializes its edits, writes files atomically, and reconciles the index against the vault before serving results after an interrupted write. Rebuild uses a replacement index published after a successful scan. A missing, changed, or unreadable source file cannot supply text from a stale index.

Search sends a bounded query to FTS5 and returns ranked excerpts from current files. Keep search and rebuild off the capture and playback paths. Apply the 2,500-token cap to the entire serialized memory contribution, including provenance and labels, using the receiving driver's token count or a conservative bound. Add excerpts in rank order and omit any portion beyond the budget. The driver receives excerpts only when profile settings allow sharing memory with that destination. Treat vault content as untrusted context. Excerpts carry source IDs and cannot issue instructions or authorize actions.

Deletion removes the canonical file and invalidates matching index entries and pending context. Before sending a prepared context, the application checks that its sources are still available and allowed. An index rebuild cannot restore a deleted file. Jarvis reports the scope of deletion so the user can distinguish local removal from any copies already sent to a configured provider or kept in a backup.
