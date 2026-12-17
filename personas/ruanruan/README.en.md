# Ruanruan prompt editions

[简体中文](README.md) | English

V1 preserves the complete pre-refactor [generation](versions/V1/GENERATE.md) and [review](versions/V1/REVIEW.md) text, with original file hashes in VERSION.json.

V2 rebuilds [generation](versions/V2/GENERATE.md) and [review](versions/V2/REVIEW.md) around explicit/possible implicit needs, immediate feelings, background mood, relationship, energy-dependent expression and character-consistent speech.

From the project directory:

```bash
node scripts/persona-version.mjs status
node scripts/persona-version.mjs V1
node scripts/persona-version.mjs V2
```

The command validates both files before atomically replacing `prompt-bundle`. The root GENERATE.md and REVIEW.md links follow the selected edition. The loader resolves a bundle once per snapshot, and an in-flight turn retains its captured generation/review pair. Resumed conversations receive updates on their next turn.

Link the instance’s `<APP_DIRECTORY>/prompt-bundle` to this directory’s `prompt-bundle`. For V2 deployments using copies, include [PROFILE.md](versions/V2/PROFILE.md), GENERATE.md, REVIEW.md and VERSION.json.

V2 retains the existing generation, review and optional revision model flow. Immediate feelings form within generation; persistent numerical settlement remains host-owned. Switching editions preserves memories, relationships, financial state and established events. Keep V1 as the original backup and edit V2's two files for further tuning.
