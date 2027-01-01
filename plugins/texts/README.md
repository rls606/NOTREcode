# Texts

The words notrecode shows, in every language. Each plugin declares its texts with `defineTexts`
(`@notrecode/runtime-contracts/texts`) and hands them, with its own `texts/<lang>.json`, to this plugin through
`contributeTexts` (`@notrecode/runtime-contracts/texts-contribution`). This plugin layers them under the installation's
overrides (the `texts.overrides` setting) and answers:

| Operation             | What it does                                                                                       |
| --------------------- | -------------------------------------------------------------------------------------------------- |
| `texts.list`          | Every text by key: the English in the code, the English people read, each language's state.        |
| `texts.check`         | Syntax, placeholders, plural forms, stale translations, English overrides, keys nobody declares.   |
| `texts.catalogue`     | One plugin's merged texts in one language, with a hash: what a surface on another machine fetches. |
| `texts.set` / `unset` | Rewords one text in one language for this installation, checked against the English; or resets it. |
| `texts.setForModels`  | Lets models read an English override. Person only: a reworded tool text changes what agents do.    |

Models and logs always read the source English (`Text.en`) unless a person set `forModels`. The pseudo-language
`en-XA` accents and pads every text, to spot a string that is not declared or gets clipped.

Switched off, every surface shows the English in the code. Design and slices: `plans/work/i18n.md`.

Status: not yet a built-in entry (slice T1 continues: `plans/work/i18n.md`).
