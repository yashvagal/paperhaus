# How to walk this map

Open `AGENTS.md`, pick a cluster, read its `_index.md` (one line per card with its status), open only the card you need.

## Universes

| Universe | Meaning |
|---|---|
| live | In force. Build and cite against it. |
| leftover | Still present, no longer the main path. |
| ghost | Defined but nothing reads or writes it. Never build against it. |
| product | Output kept in the repo, not part of the running system. |

## How the cards were made

Generated from the code at 9993027 on 2026-12-06, then checked by hand. A table's writers and readers are every SQL statement or `.from('table')` call that names it, so queries built from variables are not listed. Re-run the pinned icm-architect helper after changing cards:

```bash
python3 -I /path/to/icm-architect/scripts/index.py map/objects/<cluster>
```
