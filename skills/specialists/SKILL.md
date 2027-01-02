---
name: specialists
description: Hand work off to a specialist agent (a named preset with its own prompt and model) set up in the Specialists plugin. Use when the user @mentions a specialist, asks for one by name ("ask the reviewer to…"), or wants to list, add, update, or remove specialists.
---

# Specialists

A specialist is a named agent preset: a description, a standing prompt, and a
model. The user sets them up on the Specialists page in the BB sidebar and
mentions them in a message, such as "ask the @reviewer to look over the
unstaged changes".

## Handing off

A mention is a request to delegate. Do not do the mentioned work yourself.

1. Call the `specialist_handoff` tool with the specialist's name and a task
   brief. If the tool is not available in this session, use the CLI instead:

   ```
   bb specialists handoff reviewer --task "$(cat <<'EOF_TASK'
   Review the unstaged changes in this workspace (git diff). …
   EOF_TASK
   )"
   ```

2. The handoff spawns a child thread that runs the specialist's prompt on its
   model, in this thread's workspace. It sees the same files and uncommitted
   changes, but none of this conversation. Write the brief to stand alone:
   the goal, the relevant paths, exactly what to inspect, any constraints, and
   the result you want back.
3. The specialist runs on its own configured model. Only when the user
   explicitly asks for a different model, provider, or reasoning level for this
   request, pass `model`, `provider`, or `reasoningLevel` to the tool (CLI:
   `--model`, `--provider`, `--reasoning-level`). The change applies to that one
   handoff. Never change the model on your own.
   Likewise it runs on its configured machine, or this thread's when it has
   none. Only when the user names a machine for this request, pass `machine`
   (CLI: `--machine`), as an id or name from `bb machine list`. On another
   machine the specialist gets a fresh workspace and does not see this
   thread's uncommitted changes, so put what it needs in the brief.
4. Tell the user which thread took the work, as `@thread:<id>`.
5. You are notified when the child thread finishes. Read its result with
   `bb thread output <id>` and relay it.
6. For follow-up work for the same specialist, call `specialist_handoff` again
   with `thread: "<id>"` of the earlier handoff. The task goes to that thread,
   so the specialist keeps its context (devices, files, findings). When the
   specialist is still running a turn, pass `mode: "steer"` to inject scope
   changes or course corrections into the active turn right away (falls back to
   queueing if unsupported), or `mode: "queue"` (default) to wait until the
   current turn finishes. Start a new thread only for unrelated work.

## Commands

```
bb specialists list [--project <id-or-name>|--global|--all] [--group <id-or-name>] [--json]
bb specialists show <name> [--project <id-or-name>|--global] [--effective-prompt] [--json]
bb specialists add <name> --prompt <text> [--description <text>] [--provider <id>] [--model <id>] [--reasoning-level <level>] [--permission-mode full|auto|accept-edits] [--machine <id-or-name>] [--project <id-or-name>] [--group <id-or-name>]
bb specialists update <name> [--scope <id-or-name>] [--rename <new-name>] [--prompt <text>] [--description <text>] [--provider <id>|--clear-provider] [--model <id>|--clear-model] [--reasoning-level <level>|--clear-reasoning-level] [--permission-mode full|auto|accept-edits] [--machine <id-or-name>|--clear-machine] [--project <id-or-name>|--clear-project] [--group <id-or-name>|--clear-group] [--json]
bb specialists remove <name> [--project <id-or-name>|--global]
bb specialists handoff <name> --task <brief> [--provider <id>] [--model <id>] [--reasoning-level <level>] [--machine <id-or-name>] [--project <id-or-name>]

bb specialists group list [--json]
bb specialists group show <group> [--json]
bb specialists group add <name> [--id <slug>] [--description <text>] [--prompt <text>] [--json]
bb specialists group update <group> [--rename <name>] [--description <text>] [--prompt <text>|--clear-prompt] [--json]
bb specialists group remove <group> [--json]
```

- Names are lowercase letters, digits, and dashes, up to 32 characters. A
  leading `@` or `!` is ignored.
- Specialists can belong to a **group** (`--group <id-or-name>`). Groups are
  global and can hold both global and project-scoped specialists. When a group
  has a shared `basePrompt`, it is prepended before each member specialist's
  own prompt (separated by `\n\n---\n\n`) on every handoff. Removing a group
  ungroups its members without deleting them. Use `show --effective-prompt` to
  inspect the composed prompt.
- Specialists can be global (default) or scoped to a single BB project with
  `--project <id-or-name>`. Names must be unique between global and any
  individual project, but two different projects may use the same specialist
  name.
- Use `update` to edit an existing specialist in place (including renaming with
  `--rename` or changing scope with `--project` / `--clear-project`): omitted
  fields stay as they are, and `--clear-*` resets an optional field back to
  default. Do not remove and recreate a specialist to change it.
- `add` creates a specialist or replaces an existing one with the same name
  (resetting omitted optional fields).
- `--prompt` and `--task` may span lines. Pass multi-line text through a quoted
  heredoc, as above, so the shell does not expand backticks or `$(...)` in it.
- Omit `--provider` and `--model` to use the project's default for new threads.
- `handoff` must run inside a BB thread. It uses that thread as the parent.
- `handoff --provider/--model/--reasoning-level` override the specialist's
  saved settings for that handoff only. Omitted ones keep the saved values. A new
  `--provider` without `--model` uses that provider's default model. Model ids
  are not checked up front; an unknown one fails when the thread starts.
