---
name: chat-ux
description: Patterns from messaging software (Slack, Zulip, Telegram, Discord, Linear comments, iMessage, Signal, ChatGPT/Claude) for designing notrecode thread, composer, inbox and notification UX. Use when adding or changing how a thread reads, how a message is sent, quoted, edited or reacted to, how unread work is triaged, or how agents and people get notified.
---

# Chat UX for NOTREcode threads

A notrecode thread is a chat where the other side is usually an agent that acts. Borrow from messaging apps, but
translate: what a person needs from an agent thread is to know what needs them, what happened while away, and how to
say the next thing at the right moment.

## Rules

1. **The unit you read is the unit you finish.** A thread has a done state (resolve, as Zulip topics do) separate from
   archive. Filters and the sidebar URL state can show or hide resolved threads.
2. **Sort attention by what needs the person.** Questions, approvals and failures come before updates (Linear's
   Priority tab, Superhuman's split inbox). Every needs-you row is answerable in place, on desktop and phone, through
   the same typed command the thread uses; no "open the thread to answer".
3. **Land where reading starts.** Opening a thread goes to the first unread message, marks it with a divider and offers
   "Jump to latest" (Discord, Zulip "where you land"). A catch-up row says what happened since the last read; the cheap
   version needs no model.
4. **Three send verbs, not one.** Send (new turn), Steer (join the running turn), and Queue / later (when the turn
   ends, at a time, or as a reminder; Slack and Telegram scheduled send). Scheduled items are listed, editable and
   cancellable.
5. **Never rewrite silently.** Editing a sent prompt branches (ChatGPT `< 1/2 >`) on top of `threads.fork`; the old
   branch stays reachable. No unsend: an agent may already have acted.
6. **Quote a fragment and keep the anchor.** A quote carries message id and range; clicking it scrolls to and flashes
   the source (Telegram Replies 2.0). Replying in another thread keeps a link back.
7. **Reactions and pins are typed state, not decoration.** A small fixed set with meaning (useful / not useful feeds
   self-improve, pin, done). No free emoji picker.
8. **Mentions choose the audience.** `@agent` routes the turn; `@person` creates an inbox row; an agent either follows
   a thread or answers only when mentioned, per thread.
9. **Presence must change to be worth showing.** For an agent, "typing" is its live phase (thinking, running a named
   tool, waiting on approval). For people, "seen by" only on questions addressed to them.
10. **Notification control lives on the thread.** Follow / Default / Mute per thread, sender-side silent notices, a Do
    Not Disturb window; all decided by `notification-routing`, never by the producer.
11. **Long output collapses, short output does not.** Collapse long answers and tool output to a summary line with
    "Show all"; collapse state is per panel (AGENTS.md "Writing plugins" 7).
12. **Search is a view with typed filters** (`author:`, `is:resolved`, `project:`, `before:`) whose state lives in the
    URL, and a saved search is a sidebar entry.

## Before building

1. Check what exists: `plugins/threads` (fork, tree, search), `plugins/inbox` (unread, snooze), `plugins/presence`,
   `plugins/annotations` (quotes), `plugins/drafts`, `plugins/prompt-stash`, `plugins/thread-notify`,
   `plugins/notification-routing`, `plugins/side-chat`. Extend them through operations and contributions before adding
   a plugin.
2. Name the messaging app you borrowed from and what you took in the change description (AGENTS.md "Writing plugins" 9).
3. Every action above is a typed page command and an operation exposed on every channel; the phone layout (390 px,
   44 px targets) is part of the first version, not a follow-up.

## What not to copy

Free emoji, stickers, stories, name colors, read receipts on agent messages, unsend, and a channel layer above threads
(projects and spaces already group threads; one grouping system).
