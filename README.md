# Automerge History for Obsidian

Automatic version history for every note in your vault, built on [Automerge](https://automerge.org). Each change records **who** made it, so edits by agents like [Pi](https://github.com/earendil-works/pi) show up separately from your own.

- **Keystroke-level history.** Every editor change (typing, paste, undo, multi-cursor edits) is recorded as it happens, as an Automerge splice at the exact position, not as a diff between saved files. Changes are written to disk in batches about once a second. Edits made outside the editor (other apps, sync, agents) are recorded from the file about 3 s after they stop.
- **History sidebar.** A timeline for the active note with authors, time, and +/− counts. An author's consecutive edits are grouped into one entry until there's a 10-minute pause, and an agent's edits for one prompt are grouped together. The sidebar updates about a second after you pause. Click a version to see its diff, compare it with the current text, copy it, or restore it. Restoring adds a new version; nothing is lost.
- **Renames and deletes.** History follows renames, including renames made while Obsidian was closed (detected by content). Deleted notes can be restored from the trash (🗑 in the sidebar, or the *Restore a deleted note* command).
- **Authors.** Automerge 3.5 records an author on every change. You are one author, and other plugins can register their own (see [API](#api)).

## Install

Not yet in the community plugin directory. To install manually, build it (see [Develop](#develop)) and copy `main.js`, `manifest.json`, and `styles.css` into `<vault>/.obsidian/plugins/automerge-history/`, then enable **Automerge History** under Settings → Community plugins.

History is stored in `.automerge/` at the root of your vault.

## Settings

| Setting | Default | What it does |
|---|---|---|
| Snapshot after idle | 3 s | Seconds without edits before changes made outside the editor are recorded. |
| Snapshot at least every | 30 s | While a note keeps changing, still record this often. |
| Group edits within | 10 min | Consecutive edits by one author show as one timeline entry until a pause this long. |
| Tracked file types | `md, canvas, base` | Comma-separated extensions to keep history for. |
| Excluded folders | none | One vault folder per line. |
| Maximum file size | 2048 KB | Larger files are not tracked. |
| Your name | `You` | How your edits are labelled in history. |

## How it works

| Piece | What it does |
|---|---|
| One Automerge doc per note | `{ content: string }`. Editor changes become `splice`s. Changes from disk go through `updateText`, so Automerge works out the diff. |
| Agent edits | Applied with `changeAt` at the heads from when the agent started, so typing in the meantime is merged with the agent's change, not overwritten. |
| Index doc | Maps path → doc id, plus trash and author registry. Renames only change the index, so history survives them. |
| Storage | `.automerge/` in the vault, laid out like automerge-repo's storage: incremental chunks named by content hash, compacted into a snapshot once they outgrow it. Since chunk names never collide, a folder synced by iCloud/Dropbox merges cleanly. |
| Doc ids | automerge-repo format, so moving to a `Repo` (for sync) later only needs the existing `StorageAdapter`. |

The storage format, the doc store, the recorder (snapshots and attribution), and diffs are plain TypeScript in `src/core/` with no Obsidian dependency, and are unit-tested.

## API

Other plugins can record their writes under their own author:

```ts
const api = app.plugins.getPlugin("automerge-history")?.api; // undefined until history has loaded
const me = api?.registerAuthor({ key: "my-agent", name: "My Agent", kind: "agent" });

// Known files: user edits buffered so far are snapshotted first, then the file
// is read when you call end() and recorded as your change.
const edit = me?.beginEdit(["Projects/plan.md"], { label: "edit", context: "the prompt" });
await writeTheFile();
await edit?.end();

// Unknown files (e.g. a shell command): every note that changes before end(),
// except ones the user is typing in, is attributed to you.
const run = me?.beginEdit(null, { label: "bash" });

// Edits made in the editor (replacing a selection, inserting a completion):
// annotate the CodeMirror transaction. It's recorded under your author as its
// own entry; typing before and after stays the user's.
const credit = me?.editorAnnotation?.({ label: "Shorten", context: "the original text" });
view.dispatch({ changes, annotations: credit instanceof Annotation ? [credit] : [] });
```

See `src/api.ts` for the types (copy them, the file has no dependencies). The Pi Agent plugin uses this so Pi's `write`/`edit`/`bash` tool calls appear in history as **Pi**, along with the prompt that caused them, and so applied selection actions appear as e.g. **Pi · Alternatives**.

## Develop

```sh
npm install
npm test        # core unit tests (node --test, native TypeScript)
npm run dev     # watch build
npm run build   # typecheck + production build
```

Symlink this folder into `<vault>/.obsidian/plugins/automerge-history` and enable **Automerge History** under Community plugins. The first run records every note in the vault as its starting version.

`main.js` is about 5 MB because the Automerge WASM is inlined. Obsidian plugins ship as a single file, so it can't be split out.

## Not yet

- Cross-device sync: plan is automerge-repo with a WebSocket sync server, reusing the storage adapter.
- Branches: fork a note, edit, merge back.
- Binary attachments.
