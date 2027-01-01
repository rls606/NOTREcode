---
readme: plugins/texts/README.md
---

The words NOTREcode shows, in every language: each plugin's translations, your own rewordings, and a check of what is missing or stale. On by default; switched off, every surface shows the English in the code.

## Use cases

1. **Rewording a label you dislike**: `notre texts set keep-awake.idle "Nothing keeps this machine up"` changes what people read at once, checked against the English so a placeholder cannot go missing. `notre texts unset keep-awake.idle` brings the plugin's words back.
2. **Checking a translation before it ships**: `notre texts check --lang fr` names a dropped placeholder, a missing plural form, a translation made from an older English and a key no plugin declares.
3. **Seeing what agents read**: `notre texts --json` shows, for each key, the English in the code (what models read) next to the English people read after an override.
4. **Letting agents read a reworded tool text**: only a person may, with `notre texts set-for-models <key> true`.

## Key settings

1. `texts.language`: the language people read NOTREcode in; `auto` (default) follows the system or browser. Agents always read English.
2. `texts.overrides`: the texts this installation reworded, by language then key. Change them with `notre texts set` and `notre texts unset`, not by hand.
