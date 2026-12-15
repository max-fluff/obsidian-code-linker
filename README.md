<p align="center">
  <img src="docs/images/banner.svg" alt="Code Linker — autocomplete code references, jump to the exact line" width="760">
</p>

# Code Linker

<p align="center">
  <a href="https://community.obsidian.md/plugins/code-linker"><img src="https://github.com/max-fluff/obsidian-linker-shared/raw/badges/code-linker-downloads.svg" alt="Obsidian downloads"></a>
  <a href="https://github.com/max-fluff/obsidian-code-linker/releases/latest"><img src="https://github.com/max-fluff/obsidian-linker-shared/raw/badges/code-linker-release.svg" alt="Latest release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/max-fluff/obsidian-code-linker?color=7c3aed" alt="License: MIT"></a>
</p>

An Obsidian plugin that autocompletes references to your **source code** and inserts a markdown link whose URL opens the file at the right line in your editor (VS Code, Rider, …) — or embeds the snippet right in the note.

<p align="center">
  <img src="docs/images/demo.gif" alt="Typing @@pays autocompletes PaymentService into a link to line 14, hovering it shows the source, and a code-link block embeds the snippet with its line numbers" width="760">
</p>

- **Fuzzy autocomplete** on a trigger (default `@@`): `hc` finds `HttpClient`. Files and type declarations are indexed with their lines, so a link lands on the declaration, not the top of the file.
- **Opens where you work.** VS Code, JetBrains IDEs, plain `file://`, GitHub and GitLab permalinks to the exact commit, or URL templates of your own. A portable `{root}` path keeps the vault working on a machine that keeps the repository elsewhere.
- **Read the code in the note.** Hover a link for the source around it; a ` ```code-link ` block embeds a snippet numbered by its real lines.
- **Links that survive a refactor.** Links pinned to a symbol are checked against the index and repaired in place when the code moves, with a preview.
- **Nine languages** out of the box — C#, TypeScript, JavaScript, Python, Java, C/C++, PHP, Go, Rust — and `.gitignore` is respected.

It's the source-code counterpart to [Reference Linker](https://community.obsidian.md/plugins/reference-linker), which does the same for PDFs and Office documents outside the vault.

**Install:** *Settings → Community plugins → Browse* → **Code Linker**, or open [its catalog page](https://community.obsidian.md/plugins/code-linker). Other ways are under [Installation](#installation).

> Desktop only. It reads your repositories from disk through Node's filesystem API, which isn't available on mobile.

## Contents

- [What it does](#what-it-does)
  - [Autocomplete as you type](#autocomplete-as-you-type)
  - [Inline filters](#inline-filters)
  - [Picker commands](#picker-commands)
  - [Selection commands and the context menu](#selection-commands-and-the-context-menu)
  - [Portable `{root}` links](#portable-root-links)
  - [Hover preview](#hover-preview)
  - [Inline embeds](#inline-embeds)
  - [Keeping links current](#keeping-links-current)
- [Languages](#languages)
- [Searchable entities](#searchable-entities)
- [Commands](#commands-command-palette-ctrlp)
- [Settings](#settings)
- [Link targets and URI templates](#link-targets-and-uri-templates)
- [Skipped contexts](#skipped-contexts)
- [Performance](#performance)
- [Public API](#public-api)
- [Development](#development)
- [Installation](#installation)
- [Compatibility](#compatibility)
- [Related plugins](#related-plugins)

## What it does

<p align="center">
  <img src="docs/images/hero.png" alt="A note with a code reference autocompleted and turned into a deep-link" width="700">
</p>

### Autocomplete as you type

An `EditorSuggest` autocomplete on a configurable trigger, with fuzzy / camelCase matching — `hc` finds `HttpClient`. It indexes file names plus type declarations, with their line numbers, so a suggestion drops you on the exact line. On a large index, [inline filters](#inline-filters) narrow the query. Suggestions are suppressed inside code blocks, inline code, frontmatter and existing links; table cells stay live (a pipe in the link is escaped automatically).

<p align="center">
  <img src="docs/images/suggest.png" alt="The autocomplete dropdown after typing the trigger and a fuzzy query" width="560">
</p>

Pick a match and get something like:

```markdown
[HttpClient](vscode://file/{root}/src/http-client.ts:5)
```

The note keeps the literal `{root}` and a relative path, so it stays portable; `{root}` is filled with your **Code root** when the link is opened (see [Portable `{root}` links](#portable-root-links)).

### Inline filters

Prefix a query — in the trigger or an [embed](#inline-embeds) target — so a common name doesn't match every file. No spaces; filters join with `:`, a class with `.`:

- `py:handler` — **by language** (a language id, an extension like `py`/`ts`/`cs`, or its name).
- `def:handler` — **by kind** (any kind listed under a language in settings).
- `Foo.bar` — **by class**: a `bar` in the same file as a `Foo`, so the class stands in for the file (co-location, not true nesting).

They combine — `py:def:Foo.handler` — and a filter with no name (`py:`, `Foo.`) just lists what passes.

### Picker commands

A full-screen picker you can bind to hotkeys, in three flavors:

- **Insert code link** — insert a markdown link at the cursor.
- **Insert code link as…** — same, but pick the editor for this one link without changing the default.
- **Open code file** — open the picked file in your editor, without inserting.
- **Copy code link** — copy the markdown link to the clipboard, with `{root}` resolved to the absolute path (a copied link is usually pasted outside the vault, where the portable token wouldn't resolve).

**Switch editor preset** lists your presets (and **Always ask**) so you can change the default without opening settings; picking JetBrains then asks which IDE. The same switcher is in the status bar when **Show editor in status bar** is on.

<p align="center">
  <img src="docs/images/picker-1.png" alt="The command palette filtered to the Code Linker commands" width="560">
  <br><sub>The commands in the palette.</sub>
</p>

<p align="center">
  <img src="docs/images/picker-2.png" alt="The full-screen fuzzy picker listing indexed files and types" width="560">
  <br><sub>The picker, matching files and type declarations.</sub>
</p>

### Selection commands and the context menu

Selection-driven commands resolve the selected name or path (or the token under the cursor) against the index, then act; a single match runs directly, several open the picker. Both are also in the editor's right-click menu:

- **Find and convert to link** — replace the selection with a link.
- **Find and open code** — open the matching file in your editor.

Right-clicking an existing code link (rather than a plain selection) adds link-specific items: **Copy code link** copies that link's resolved target to the clipboard (`{root}` filled in), a **Pin this code link** submenu chooses what it should track, **Unpin** stops tracking, and **Update this code link** appears once a pinned link has drifted (see [Keeping links current](#keeping-links-current)). Right-clicking a rendered embed offers the same pins, plus **Update** once it has drifted.

<p align="center">
  <img src="docs/images/context-menu-1.png" alt="The editor right-click menu showing Find and convert to link and Find and open code" width="420">
</p>

<p align="center">
  <img src="docs/images/context-menu-2.png" alt="The selected name turned into a portable code link" width="560">
  <br><sub>The selection becomes a portable link.</sub>
</p>

### Portable `{root}` links

`{root}` is **not** expanded when the link is inserted — the note keeps the literal text `{root}`, and the absolute code root is filled in only when the link is rendered (reading view) or opened (live preview). That keeps notes portable: the file on disk holds a relative path, and the machine-specific base comes from your current **Code root** setting. Use it (e.g. `file:///{root}/{path}`) when you don't want absolute paths baked into your notes.

### Hover preview

Hover a code link — in live preview or reading view — to preview the file around the target line, with that line highlighted and Prism syntax colours. The snippet is read straight from disk as a small window (3 lines before, 20 after by default, both configurable), so even a huge file previews instantly; links that don't point at a known code entry just show nothing. Toggle it with **Code preview on hover** in settings; in live preview hold Ctrl/Cmd to show it (like a note preview), while in reading view a plain hover is enough.

<p align="center">
  <img src="docs/images/hover.png" alt="The hover preview popover over a code link, showing the source around the target line with that line highlighted" width="560">
</p>

### Inline embeds

A fenced `code-link` block renders a snippet of a source file **inline** in the note, so the code lives next to your notes without being copied into them. The first line of the block is the target:

````markdown
```code-link
HttpClient
```
````

<p align="center">
  <img src="docs/images/embed.png" alt="Two rendered code-link embeds: a symbol resolved to its declaration with the line highlighted, and a titled line range, both numbered by their lines in the file" width="640">
</p>

- **A symbol name** (`HttpClient`) is resolved through the index to its declaration and shown with that line highlighted. Because it resolves on every render, it tracks the declaration as the code moves — the embed stays correct without you touching it. When a name collides across files, prefix an [inline filter](#inline-filters) (`py:handler`) to resolve it without a path.
- **A path with a line range** (`code-samples/http-client.ts:5-20`) shows exactly those lines.
- **A path with a single line** (`code-samples/http-client.ts:42`) shows that line (add `context: N` to pad it).
- **A bare path** (`code-samples/http-client.ts`) shows the file from the top (capped).

The command **Insert code embed** picks an entry, then offers the embed formats — by symbol, by declaration line, or a line range — and inserts the block. Optional `key: value` lines after the target tune it: `context: N` (grows the window by N lines on each side — around a symbol, a single line, or a range), `lines: 5-20` (override the range), `numbers: off` (a snippet says which lines of the file it is showing; this drops the gutter), and `title: …` (header label). The header is clickable and opens the file in your editor.

A snippet nearly always wants a line or two more than the block asked for, so an embed reads like a diff: **Show 10 more lines** sits above and below the snippet, and each opens up its own end. The strip is only there when there is more file on that side, and it says how much: three lines from the top of the file it offers three, not ten. What it opens up is a way of reading, not an edit — the block keeps saying what it said, **Refresh** puts it back, and `context: N` is how you make it stick.

The header carries a toolbar for the rest:

- **Wrap long lines** — for a file with lines wider than the note. The target line's highlight is placed by line height, so it steps aside once a line actually wraps — switching wrapping on for a snippet that fits changes nothing.
- **Copy snippet** — the lines as shown, to the clipboard.
- **Open** / **Refresh** — the file in your editor, and a re-read from disk.
- **⋯** — everything that edits the note: **Pin** / **Unpin**, and **Fix** when the pinned code has moved. They live behind one deliberate click rather than beside the pure ones, so a stray click can't rewrite your note. Right-clicking the embed opens the same menu. In reading view the menu is the pure half only — a note being read is not a note being edited, and there is no editor there to undo a write in.

Embeds re-render whenever the index rebuilds, so with **Auto-refresh index** on, an open embed updates after you edit the file on disk. A symbol embed re-resolves its line; a range embed re-reads the file's current contents (the line range itself stays fixed).

### Keeping links current

A link stores the line as it was when you inserted it. As the code moves, that line drifts. Tracking is opt-in: **pin** a link and the plugin will watch it. Nothing else is touched — an unpinned link is never marked and never rewritten.

Right-click a code link (or use the command palette) and choose what it should hold on to. The pins add up, so you can pin as tightly as you mean:

| Pin | Written as | The line must… |
| --- | --- | --- |
| **Pin to symbol “Player”** | `sym:Player` | declare something called `Player` |
| **Pin to kind “class”** | `kind:class` | declare a class |
| **Pin to this exact line** | `line:16ay76l` | still read the way it read when you pinned it |

They land in the link's markdown title, not its text:

```markdown
[the player](vscode://file/{root}/src/Player.cs:4 "sym:Player kind:class")
```

So **the text is yours** — rename it to anything and the link still tracks. A title that isn't a pin (your own tooltip) is left alone.

The pins have opposite weak spots, which is why you can combine them: a symbol survives edits to its own line but not a rename; a line survives a rename but not being rewritten.

Once pinned:

- **Mark stale links** (on by default) underlines pinned links that need attention, in reading view and live preview alike: a **warning-coloured** underline when the code moved and can be fixed, and an **error-coloured** one when nothing in the file meets the pin any more — the symbol was renamed or removed, or the line rewritten. A link whose file the index doesn't know — outside your scan folders, or not yet indexed — is left unmarked, not flagged.
- Rename or move a pinned file and the link follows it: the symbol turns up in its new file, so the link is marked fixable rather than broken, as long as the match is unambiguous.
- **Update code links in this note** / **…in the whole vault** open a preview first. Every change is listed per note with a checkbox, moves show the new path, and links that can't be fixed are listed apart. Tick what you want and apply — a note you edited since opening the preview is skipped, not overwritten.
- Right-click a drifted link and choose **Update this code link** to fix just that one.
- **Unpin this code link** stops the tracking. Moved a line on purpose? Pin it again — the new pin replaces the argument.

Moving to another line matching the pin is not drift: a link pinned to `sym:TakeDamage` is happy on either `TakeDamage`.

Notes written before pinning existed can catch up in one go: **Pin unpinned code links and embeds in this note** / **…in the whole vault** ask what to pin to — symbol, kind, exact line, or a combination (symbol + line by default) — and pin every unpinned link and embed on its line.

Embeds work the same way, with the pin written as a `bind:` line:

````markdown
```code-link
src/Player.cs:9
bind: sym:TakeDamage line:1xg3bnk
```
````

A symbol embed (`TakeDamage` on its own) re-resolves on every render and needs no pin. One frozen to a `path:line` or a range does — pin it from the block's right-click menu. A drifted embed says so in its header; right-click it and choose **Update this code link** to bring it up to date, or run one of the update commands.

## Languages

All built-in languages are enabled by default. Only **enabled** languages are scanned: their extensions decide which files are read, and their patterns decide which declarations become entries (files always get a top-of-file entry). Built-ins ship for C#, TypeScript, JavaScript, Python, Java, C/C++, PHP, Go and Rust; toggle them on/off with the toggles in settings. The built-ins live as [`languages/*.json`](languages) and are bundled into `main.js` at build time.

<p align="center">
  <img src="docs/images/languages-1.png" alt="The Languages setting: each language with its file extensions and an enable toggle" width="680">
</p>

To add or override a language, set **Custom languages → Languages file** to a path in your vault and press **Create file** to write a starter template (the example below). Edit and save it — the plugin reloads on save (or click **Reload & rebuild**). An entry whose `id` matches a built-in replaces it.

```json
[
  {
    "id": "kotlin",
    "name": "Kotlin",
    "extensions": [".kt", ".kts"],
    "prism": "kotlin",
    "patterns": [
      { "re": "^\\s*(?:(?:public|private|internal|open|abstract|sealed|data)\\s+)*(class|interface|object)\\s+([A-Za-z_]\\w*)", "kindGroup": 1, "nameGroup": 2 },
      { "re": "^\\s*(?:(?:public|private|internal|override|suspend|inline)\\s+)*fun\\s+([A-Za-z_]\\w*)", "kind": "fn", "nameGroup": 1 }
    ]
  }
]
```

Each pattern uses either `kindGroup` + `nameGroup` (the kind is read from the match) or `kind` (a fixed label) + `nameGroup` (defaults to group 1). `flags` is optional. Remember to double-escape backslashes inside JSON.

The optional `prism` field is the [Prism](https://prismjs.com/#supported-languages) language id used to syntax-highlight this language in the [hover preview](#hover-preview) (e.g. `"kotlin"`, `"swift"`, `"lua"`). Without it the preview falls back to a generic c-like highlight. Obsidian loads Prism grammars on demand, so a language is reliably coloured once any code block of it has been rendered in a note.

The languages file is your own trusted config: its patterns are compiled and run as-is, with no safety validation. Anchor them (`^…`) and avoid nested quantifiers so a greedy regex can't bog down indexing. Lines longer than 2000 characters are skipped during parsing.

## Searchable entities

Each enabled language lists the entity kinds it actually put in the index (e.g. `class`, `struct`, `file`) right under its toggle in settings. Turn a kind off to hide just that language's entities of that kind from suggestions — so you can keep C# `class` while hiding Go `func`. This is a query-time filter: toggling it is instant and never triggers a re-scan.

<p align="center">
  <img src="docs/images/languages-2.png" alt="A language expanded to show its entity kinds, each with a count and an enable toggle" width="680">
</p>

## Commands (command palette, Ctrl+P)

- **Insert code link** — insert a link at the cursor.
- **Insert code link as…** — insert one link with a one-off editor choice, leaving the default alone.
- **Open code file** — open the picked file without inserting.
- **Copy code link** — copy a link with `{root}` resolved to the absolute path (copied links usually land outside the vault).
- **Insert code link to a line** — pick a file, then a line, for something the index has no name for.
- **Insert code embed** — insert a `code-link` block, choosing the format (by symbol, declaration line, or line range).
- **Convert selection to code link** / **Find and open code** — resolve the selection against the index, then convert it or open the file (one match acts directly, several open the picker).
- **Switch editor preset** — change the default editor without opening settings.
- With the cursor on a code link: **Pin code link to its symbol / kind / exact line**, **Unpin code link**, **Update this code link**, **Copy code link** (see [Keeping links current](#keeping-links-current)).
- **Update code links in this note** / **…in the whole vault** — preview and apply fixes to drifted pinned links and embeds.
- **Pin unpinned code links and embeds in this note** / **…in the whole vault** — catch up notes written before pinning existed.
- **Open the code index panel** — see [The index panel](#the-index-panel).
- **Rebuild code index**.

### The index panel

The panel in the right sidebar answers the two questions the modals cannot: what the scan actually found, and which links no longer land.

The top half is the index itself — every language with the number of entries under it, and the kinds inside each once you open one. A search box finds a symbol by name and offers to open the file or copy a link to it, without inserting anything into a note.

The bottom half is the state of the links already written. It reads every note in the vault, so it only runs when you press **Scan** — nothing happens on its own. What comes back is one row per note, with how many of its links drifted and how many are broken, and **Fix all** hands the drifted ones to the same preview the update commands use. Scanning is a dry run of exactly that rewrite: it reads and never writes.

A broken link is one whose file the index knows and whose target is no longer there. A link into a file the index has never heard of is left unjudged rather than reddened — one mistyped code root would otherwise condemn every link at once.


### Priority among linker plugins

Install more than one linker and they will sometimes claim the same word or the same link. It goes to whichever sits highest in **Settings → Maintenance → Priority among linker plugins**, and the loser stands aside — no double highlight, one entry in the right-click menu, one merged list of suggestions while you type.

The list appears only when another linker is installed. Each plugin moves itself, so reordering may take a move from more than one settings tab; every arrangement is reachable that way.

The selection commands and the link actions are also in the editor's right-click menu — see [Selection commands and the context menu](#selection-commands-and-the-context-menu).

## Settings

**Indexing**
| Setting | Default | What it does |
| --- | --- | --- |
| **Code root** | vault's parent folder | Base folder the scan paths resolve against. Empty = the folder containing the vault. |
| **Scan folders** | whole code root | One path per line, relative to the code root. Folders that don't exist are flagged here and in a notice on rebuild. |
| **Skip folders** | `obj`, `bin`, `.git`, `Library`, `Temp`, `node_modules` | One per line. A bare name (`node_modules`) is skipped at any depth; a path with a slash (`src/generated`) skips only that folder, relative to the code root. |
| **Respect .gitignore** | on | Also skip paths a `.gitignore` excludes, so build output and vendored code stay out of the index without listing them by hand. Only appears once the scan has actually met a `.gitignore`. |
| **Max file size (KB)** | `2048` | Files larger than this are indexed by name only, not parsed for declarations (`0` = no limit). |
| **Auto-refresh index** | on | Watch the scan folders and rebuild when code changes. Linux has no recursive watch, so there the plugin falls back to watching each directory of the tree (adding new ones as they appear); a very large or deep tree can exhaust the OS watch limit, and the plugin says so if it does. |

**Suggestions**
| Setting | Default | What it does |
| --- | --- | --- |
| **Trigger** | `@@` | Text that starts a suggestion. |
| **Min characters** | `1` | How many characters to type after the trigger before suggestions appear. |
| **Max results** | `12` | Most suggestions to show at once. |

**Editor & links**
| Setting | Default | What it does |
| --- | --- | --- |
| **Editor link preset** | Always ask | file:// / VS Code / JetBrains / GitHub or GitLab permalink / one of your own editors, or **Always ask** to pick the format on every insert. See [Link targets and URI templates](#link-targets-and-uri-templates). |
| **JetBrains IDE** | IntelliJ IDEA | Which IDE a `{jetbrainsProduct}` template opens. Shown when the selected preset uses that placeholder; set it to **Always ask** to pick the IDE on every insert. |
| **Shown in the picker** | GitHub/GitLab hidden unless your repo uses them | Foldable toggles for the built-in presets. Hiding one drops it from the pickers (not the default dropdown), and recently picked presets sort to the top. GitHub and GitLab start hidden; on first run each reveals itself only if the code root's git remote is on that host. Your own editors always show. |
| **Your editors** | — | Foldable list of named URL templates you add; each appears in the preset dropdown. |
| **Show editor in status bar** | off | Show the active preset in the status bar; click it to switch editors without opening settings. |
| **Editor context menu** | on | Add the **Find and convert to link** and **Find and open code** items to the editor's right-click menu (plus **Copy code link** when you right-click an existing code link). |

**Preview & embeds**
| Setting | Default | What it does |
| --- | --- | --- |
| **Code preview on hover** | on | Preview the file around a code link's line on hover (Ctrl/Cmd in live preview). |
| **Preview lines before / after** | `3` / `20` | Size of the previewed window around the target line. `-1` = no limit (to the start/end of the file). |

**Stale links**
| Setting | Default | What it does |
| --- | --- | --- |
| **Mark stale links** | on | Underline pinned links whose code moved and can be fixed (warning colour) or whose pin no longer matches its file (error colour). A link whose file isn't indexed, like any unpinned link, is left unmarked. See [Keeping links current](#keeping-links-current). |

**Scan vs. skip folders.** *Scan folders* say where indexing **starts** — specific paths relative to the code root; leave the list empty to scan the whole code root. *Skip folders* then **prune** what's found, and take two forms:

- a **bare name** (`node_modules`, `.git`, `obj`) is skipped wherever it appears, at any depth;
- a **path with a slash** (`projA/Source`) skips only that one folder, relative to the code root.

So if you have two `Source` folders and want to ignore just one, list `projA/Source` — a bare `Source` would drop both.

With **Respect .gitignore** on, a `.gitignore` prunes the scan too: files are read from each scan root downward (a `.gitignore` above the scan root isn't consulted), and negation (`!keep.log`), directory-only patterns (`build/`) and the `*`, `?`, `**` wildcards are honoured. It stacks with *Skip folders* rather than replacing it, so your own skip list still applies.

### Styling

Everything the plugin draws is exposed to the [Style Settings](https://github.com/mgmeyers/obsidian-style-settings) plugin under a *Code Linker* section. Without Style Settings, or left at default, it follows your theme's colours.

| Section | What you can set |
|---|---|
| **Links** | colour and underline for the links the plugin inserts — both follow your theme's own until you change them — and *Hue shift*, which shifts the hue of that colour |
| **Stale and broken links** | the two underline colours, their style and thickness, and an optional symbol beside the link for themes where a thin underline is hard to see |
| **Previews and embeds** | how tall and wide a hover preview grows, how tall an embed grows, how visible its toolbar is when idle, the target line's highlight, and the snippet's line height and text size |
| **Autocomplete**, **Side panel** | hide the path column in suggestions; row density and text size in the index panel |

Every colour picker opens on the colour actually in use and follows your theme until you pick one; every option is a plain CSS variable or a class on `body`, so a snippet in `.obsidian/snippets/` does just as well:

- **Links** — `--code-linker-link-color`, `--code-linker-hue-shift`, `--code-linker-underline`; `body.code-linker-hue-shifted`
- **Stale and broken** — `--code-linker-stale-color`, `--code-linker-broken-color`, `--code-linker-mark-underline-style`, `--code-linker-mark-underline-width`, `--code-linker-stale-symbol`, `--code-linker-broken-symbol`; `body.code-linker-mark-after`
- **Previews and embeds** — `--code-linker-hover-height`, `--code-linker-hover-width`, `--code-linker-embed-height`, `--code-linker-embed-tools-idle`, `--code-linker-highlight-color`, `--code-linker-snippet-line-height`, `--code-linker-snippet-font-size`
- **Autocomplete and panel** — `--code-linker-panel-font-size`; `body.code-linker-hide-suggestion-path`, `body.code-linker-dense`, `body.code-linker-roomy`

*Hue shift* shifts the hue of the link colour by the angle you set. Lightness and saturation stay the same. It shifts the colour you picked. If you picked none, it shifts the link colour of the note the link is in, including a colour set by a `cssclass`. So the link follows the theme, the accent colour and the note. 0 turns it off. It needs an Obsidian installer with relative colour support; on older installers the colour is not shifted.

A stale or broken link can also say so in words: type a character or an emoji into *Stale-link symbol* or *Broken-link symbol*, shown before the link unless you turn on *Put the symbol after the link*.

The target line's highlight is placed by the snippet's line height, so the two can't drift apart. It follows your theme's selection colour, taken down to where the code drawn on top of it stays readable; *Preview line highlight* sets it outright, at whatever strength you choose. Set `--code-linker-embed-tools-idle` to `0` and an embed's toolbar stays out of the way until you hover it.

## Link targets and URI templates

The link target is a URI template with presets:

- **file://** (default) — `file:///{root}/{path}`, opens in the OS default app. Uses the portable `{root}` token.
- **VS Code** — `vscode://file/{root}/{path}:{line}`, using the portable `{root}` token.
- **JetBrains** — `jetbrains://{jetbrainsProduct}/navigate/reference?project={project}&path={path}:{line}`, where `{jetbrainsProduct}` is the IDE you pick in the **JetBrains IDE** setting.
- **GitHub permalink** — `{gitRemote}/blob/{gitSha}/{path}#L{line}`, a link to the exact commit, e.g. `https://github.com/org/repo/blob/<sha>/src/http-client.ts#L5`.
- **GitLab permalink** — `{gitRemote}/-/blob/{gitSha}/{path}#L{line}` (GitLab serves blobs under `/-/blob`).
- **Your editors** — add named presets of your own (Cursor, PyCharm, Sublime, …) using the placeholders below; they show up alongside the built-ins in the dropdown.

The permalink presets read `.git` (no git binary) to fill `{gitRemote}`, `{gitSha}` and `{gitBranch}` at insert time, pinning the link to that commit. The repo is found by walking up from the file, so a vault spanning several repos links each file to its own. A file with no git remote is refused with a notice rather than left as a broken link.

### Placeholders

| Placeholder | What it becomes | Example |
| --- | --- | --- |
| `{path}` | File path **relative** to the code root (relative to the repo root in a permalink preset) | `src/http-client.ts` |
| `{abs}` | Full **absolute** path on disk, URL-encoded | `C:/Users/you/code/src/http-client.ts` |
| `{root}` | The absolute code root, filled in when the link opens — see [Portable `{root}` links](#portable-root-links) | `C:/Users/you/code` |
| `{line}` | The declaration's line | `5` |
| `{name}` | The symbol (or file) name | `HttpClient` |
| `{fqn}` | Fully-qualified name — package, enclosing types and the symbol — for languages that track it (Java is built in); otherwise the `{name}` value | `com.example.HttpClient.send` |
| `{project}` | First path segment (an IDE "project" guess) | `src` |
| `{jetbrainsProduct}` | The chosen JetBrains IDE; any template using it gets the IDE picker | `webstorm` |
| `{gitRemote}` | The repo's remote as an `https://` base | `https://github.com/org/repo` |
| `{gitSha}` | The commit **at insert time** — frozen, so the link is a true permalink | `9dfc04d…` |
| `{gitBranch}` | The branch at insert time (or the commit if HEAD is detached) | `main` |

`{abs}` bakes a machine-specific absolute path into the note; `{root}/{path}` is the portable equivalent — the note keeps the relative `{path}` and each machine fills in its own `{root}`. Git placeholders are web URLs, so they're already portable; `{gitSha}` freezes the link to one commit, while `{gitBranch}` follows the branch.

The older `{product}` name still resolves as `{jetbrainsProduct}`, so JetBrains templates from an earlier version keep working.

The inserted markdown is always `[name](uri)`.

## Skipped contexts

Suggestions never fire inside code blocks (` ``` ` and `~~~`), inline code, frontmatter, or existing `[[...]]` and `[..](..)` links. When a link is written into a Markdown table cell, the pipe is escaped so the table isn't broken.

## Performance

The index is cached to disk, so startup is instant; a rebuild — on demand (**Rebuild code index**) or automatically when **Auto-refresh index** is on — only re-reads files whose modification time changed. The per-keystroke check that suppresses suggestions in code, links and frontmatter tests just the cursor position, not the whole document.

## Public API

The in-memory index is exposed at `app.plugins.plugins['code-linker'].api`, so other plugins and DataviewJS can read it without re-scanning:

| Method | Returns |
| --- | --- |
| `getEntries()` | every entry — `{ name, kind, lang, path, line }`, plus `fqn` for languages that track it |
| `getFiles()` | one row per file — `{ name, path, lang, entries }` |
| `getStats()` | `{ files, entries, byLang, byKind }` |
| `getLanguages()` | enabled languages — `{ id, name, extensions }` |
| `find(text)` | entries matching a name or path tail |
| `linkFor(entry)` | the portable `[name](uri)` markdown link |
| `uriFor(entry)` | a ready-to-open absolute URI (`{root}` resolved) |
| `onChange(cb)` | subscribe to rebuilds; returns an unsubscribe function |
| `version`, `codeRoot()` | plugin version; the resolved code root |

The arrays are copies, so mutating them won't touch the live index. A DataviewJS example — count indexed files per language:

````md
```dataviewjs
const api = app.plugins.plugins['code-linker']?.api;
if (!api) { dv.paragraph('Code Linker is not enabled.'); }
else {
  const { byLang } = api.getStats();
  dv.table(['Language', 'Entries'], Object.entries(byLang));
}
```
````

## Development

The plugin is written as small CommonJS modules in `src/` and bundled into `main.js` by esbuild. `main.js` is generated — edit `src/` and rebuild rather than editing it directly.

Generic code shared with the sibling linker plugins lives in `src/shared/`, a git submodule of [obsidian-linker-shared](https://github.com/max-fluff/obsidian-linker-shared). Clone with `--recurse-submodules` so the build can find it:

```sh
git clone --recurse-submodules https://github.com/max-fluff/obsidian-code-linker
npm install      # once, installs esbuild
npm run build    # bundle src/ -> main.js
```

In an existing clone without the submodule, run `git submodule update --init` first.

`src/` layout:

- `main.js` — the plugin: settings, language compilation, folder scan, link building.
- `suggest.js` — the `EditorSuggest` that drives autocomplete.
- `settings-tab.js` — the settings UI.
- `builtin-languages.js` — built-in language definitions (bundled from `languages/*.json`).
- `modal.js` — the command's `FuzzySuggestModal` picker.
- `index-view.js` — the sidebar panel: the index by language and kind, and the vault's stale and broken links.
- `hover.js` — the file-snippet popover shown on hover.
- `embed.js` — the inline ` ```code-link ` block renderer.
- `render.js` — Prism-highlighted snippet rendering shared by hover and embeds.
- `actualize.js` — drift detection for pinned links and embeds, and the "Update code links" actions.
- `api.js` — the public API mixed into the plugin prototype.
- `constants.js` — defaults and URI presets.
- `git.js` — reads `.git` to resolve a file's remote/commit/branch for the permalink presets.
- `shared/` — git submodule shared with the sibling linker plugins: the interop layer that decides which plugin owns a contested link, the deep-link grammar, markdown helpers, the i18n engine, shared styles and the test harness. See [`src/shared/README.md`](src/shared/README.md).
- `locales/` — interface strings (English and Russian), fed to the shared i18n engine.

To deploy into a test vault on each build, create `esbuild.local.mjs` exporting `deployTargets` (a list of plugin folders to copy the build into). `node_modules/`, `package-lock.json` and `esbuild.local.mjs` are git-ignored.

## Installation

This plugin is desktop-only (it reads the filesystem).

**From Obsidian (recommended).** Open *Settings → Community plugins → Browse*, search for **Code Linker**, then *Install* and *Enable*, and set **Scan folders** in its settings. You can also open its catalog page directly: [community.obsidian.md/plugins/code-linker](https://community.obsidian.md/plugins/code-linker).

**Manually.** Download `main.js`, `manifest.json` and `styles.css` from the [latest release](https://github.com/max-fluff/obsidian-code-linker/releases/latest) into `<vault>/.obsidian/plugins/code-linker/`, then enable the plugin in *Settings → Community plugins*.

**Beta builds via [BRAT](https://github.com/TfTHacker/obsidian42-brat).** Add the repository `max-fluff/obsidian-code-linker` to test unreleased changes before they reach the catalog.

## Compatibility

Requires Obsidian 1.4.0 or newer. Desktop-only — the index is built by reading the filesystem through Node's API, which isn't available on mobile. On Linux, where Node has no recursive `fs.watch`, **Auto-refresh index** falls back to watching each directory of the scan tree; it works, but a very large or deep tree can hit the OS watch limit (the plugin says so, and a manual rebuild always works). Interface in English and Russian, following Obsidian's language.

## Related plugins

Also by the author — the rest of the linker family. Two of them autocomplete a name into a deep-link that lands on the exact spot; two highlight words already in your notes and link them.

**[Reference Linker](https://community.obsidian.md/plugins/reference-linker)** — this plugin's document counterpart: autocompletes links to external documents (PDF, Office, images) and inserts a deep-link that opens them at the right page in an external viewer — a section on its page instead of a symbol on its line. Desktop-only.

<p align="center">
  <a href="https://community.obsidian.md/plugins/reference-linker">
    <img src="docs/images/reference-linker-banner.svg" alt="Reference Linker — autocomplete document references, jump to the exact page" width="480">
  </a>
</p>

**[Glossary Linker](https://community.obsidian.md/plugins/glossary-linker)** — highlights glossary terms in any word form, turns them into real links, and learns new aliases from links you've already made. Works on desktop and mobile.

<p align="center">
  <a href="https://community.obsidian.md/plugins/glossary-linker">
    <img src="docs/images/glossary-linker-banner.svg" alt="Glossary Linker — highlight terms in any word form, then link them" width="480">
  </a>
</p>

**[Heading Linker](https://community.obsidian.md/plugins/heading-linker)** — the file-based sibling of Glossary Linker: each heading inside a chosen file is a term, matched in any word form and turned into a link. Works on desktop and mobile.

<p align="center">
  <a href="https://community.obsidian.md/plugins/heading-linker">
    <img src="docs/images/heading-linker-banner.svg" alt="Heading Linker — highlight words in any form, link them to headings" width="480">
  </a>
</p>

## License

MIT, see [`LICENSE`](LICENSE).
