# Python standards

Use a `src/jarvis` package, `pyproject.toml` and a committed lockfile. Establish the supported interpreter range with actual Linux audio dependencies before pinning it. Keep optional provider SDKs out of the minimal install. Use uv for reproducible environments, Ruff for formatting and linting, and one strict type checker.

Use typed immutable records between modules and validated schemas at external inputs. Reject unknown provider states. Prefer enums to flag combinations. Construct dependencies at startup. Introduce a protocol only when a named caller needs to replace an adapter. Keep vendor objects out of the core.

Use structured asyncio task lifetimes. Move blocking device, browser and disk calls off the audio path. Bound buffers, fan-out and retries. Propagate cancellation and close owned resources in cleanup paths. Measure before adding caches. Avoid per-record I/O when retrieving lessons or memories.

Never log user text to explain a failure. Return a stable error category and an actionable message. Keep localized copy outside control flow. Document interface changes and update every implementation, caller and fake together.
