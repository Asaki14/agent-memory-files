# How it works

Details behind each part of agent-memory-files. For setup, see the [README](../README.md).

## Files and limits

| Scope | File | Admission bar | Limit |
|---|---|---|---|
| Global | `~/.omp/agent/AGENTS.memory.md` | Standing user-wide contracts or stable personal facts that stay correct in any conversation | 20 entries, 4000 characters |
| Project | `AGENTS.memory.md` in the current directory and its ancestors, bounded by the Git root | Durable decisions, constraints, or preferences the project sources do not record | 30 entries, 6000 characters per file |

An existing nested file, even an empty one, opts that directory into its own write scope. Worktrees use the main checkout's matching file when it exists; a nested file unique to a worktree stays there. Outside Git, only the working directory is the project scope.

Each line starting with `- ` is one memory, written as `- [YYYY-MM-DD] text`. Other lines are free-form and kept as they are. Limits count memory lines only.

## Loading

At session start the extension loads global memory, then project memory from broadest to nearest. A project file is visible only from its directory and descendants. Edits made during a session apply from the next one.

## Distillation

On session exit or switch, the current branch's user messages, completed assistant replies, and `ask` selections are passed through a credential filter and saved to an owner-readable queue file. The detached worker inherits that file on fd 3, so host exit cannot truncate the conversation. Subagent sessions are skipped: their user messages are the parent agent's task briefs, not the user's words. Sessions removed with `/delete` are skipped too: the worker stores nothing if the transcript no longer exists when the model replies. OMP's shutdown hook has a 2-second limit, so the worker outlives the host. The worker:

1. Sends the conversation, visible memories, and remaining room in the two write targets (global and nearest project) to the `memory` role. If a model fails, it tries the next configured fallback model. The model returns at most 8 candidates with their scope and verbatim evidence.
2. Drops candidates with missing evidence, assistant-attributed decisions, project facts marked global, raw messages, stand-alone dates, or sensitive fields. Inherited entries provide context for deduplication; the worker also skips exact matches.
3. Appends accepted entries only to the corresponding write target. An over-limit entry is rejected without falling back to a parent file.

Only the option the user actually selected in an `ask` counts as a decision; unselected options are context.

Jobs are persisted in `~/.omp/agent/memories/guidance-queue/` before worker launch (mode 0600, credential-filtered conversation only). Successful workers remove their claimed input file. If extraction fails (no model, malformed output, worker failed to start), the job is queued for the next session start, 3 attempts in total. Sessions claim retry jobs by atomic rename, so a job never runs twice at once; a claim older than 30 minutes is treated as abandoned. A killed OMP process does not trigger extraction.

Worker results go to `~/.omp/logs/memory-guidance.log` as JSON lines: `memory_session_retained` (with `stored` and any `rejected` reasons), `memory_session_requeued`, `memory_session_abandoned`, `memory_queue_invalid`.

## Editing

`Project Memory` totals all visible project files, excluding global memory. The list labels each entry with its source directory relative to the repository root (`.`). Saving replaces only the selected line in the source file and re-dates it; clearing the text deletes it. Conflicting edits are rejected.

The worker and the editor take a lock next to the file (`AGENTS.memory.md.lock`) and write through a temporary file and rename, so concurrent sessions never interleave writes. A lock older than 30 seconds belongs to a dead process and is reclaimed. The agent's own file edits do not take the lock.

## Manual review

`/memories review` sends all visible files with their scope and limits, hides credential lines, and starts a normal conversation turn. Inherited entries may apply to other descendants, so review preserves their scope. The command itself does not change files.
