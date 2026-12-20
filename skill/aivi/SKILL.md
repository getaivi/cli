---
name: aivi
description: Write, edit, preview, fix, save and release Aivi custom templates (iPhone and iPad home screen and lock screen widgets, Live Activities) with the `aivi` CLI, pair the person's phone to preview them, and drive the widgets and Live Activities made from them with Aivi's API (sending values, receiving button presses). Use when asked about Aivi templates or widgets, to set up Aivi, or when the person says "Start the Aivi preview" (run `aivi pair`).
metadata:
  generated-by: aivi
  aivi-version: "0.1.0"
---

# Aivi custom templates

Run `aivi guide` for current instructions, before anything else. It
prints the workflow, the issue codes, how to fix, release and pull, and
which suggested commands are safe to run, for the `aivi` installed here.

Check what an expression gives with `aivi eval 'EXPR'` (`--template FILE`
for its inputs and lets) before writing it; never render a probe widget.

Several agents can share one phone: each git worktree is its own session.
The phone's Aivi app draws the pictures: `aivi status` shows its build, and
a missing surface usually means an older build there.

If `aivi` is not found, run `npx -y @getaivi/cli` in its place. On exit 3
`subscription_inactive`, tell the person they need an Aivi plan; don't retry.

This file is written by `aivi` and kept in step with it; edits are replaced.
