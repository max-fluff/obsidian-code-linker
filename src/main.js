'use strict';
// Code Linker — autocomplete references to source-code files and types.
//
// Type the trigger (default "@@") followed by a class/file name; pick a match
// to insert a markdown link whose URL opens the file at its line in your editor.
//
// The plugin scans the configured folders itself (Node fs, desktop only) and
// keeps the index in memory — no external build step or index file.

const { Plugin, Notice, normalizePath, MarkdownView } = require('obsidian');
const { EditorView } = require('@codemirror/view');
const { Prec } = require('@codemirror/state');
const fs = require('fs');
const fsp = fs.promises;
const readline = require('readline');
const nodePath = require('path');

const { PRESETS, PRISM_LANG, JETBRAINS_PRODUCTS, DEFAULT_SETTINGS, LANGUAGES_TEMPLATE, parseSkip, underSkip, pathInTarget } = require('./constants');
const { compileGitignore, isIgnored } = require('./gitignore');
const { watchTree } = require('./shared/fs-watch');
const { splitLines, inTableCell, inCode, inLink, linkRegex, splitTarget, withTitle } = require('./shared/markdown');
const { LINE_RE, ANCHORS, hashLine, parseBinding, formatBinding, bindStateFrom, bindingOwner, ownsBinding } = require('./shared/binding');
const { fillRoot: fillRootToken, ownsRootToken, rootTokenIn, namespaceRoot } = require('./shared/root-token');
const { menuSection } = require('./shared/menu');
const { buildMenu } = require('./shared/menu-verbs');
const { registerActions, menuActions } = require('./shared/actions');
const { LINK_ACTIONS } = require('./link-actions');
const { ownsLink } = require('./shared/link-owner');
const { resolveGit, resolveGitDir } = require('./git');
const { createFqnTracker } = require('./fqn');

// Which root token and which bindings are this plugin's, as the shared modules name them.
const OWNER = 'code';
// The other sigil linker. Its presence is what turns a bare {root} from "obviously ours"
// into a question, so it's worth asking about rather than assuming.
const SIBLING_ID = 'reference-linker';

// Templates whose {gitRemote}/{gitSha}/{gitBranch} resolve from the file's git repo.
const GIT_PLACEHOLDER = /{(?:gitRemote|gitSha|gitBranch)}/;
// {line} together with the punctuation that introduces it (":" or "#L"), so a link to a
// whole file can drop the lot instead of claiming line 1.
const LINE_TOKEN = /[^\w{}]*[A-Za-z]*\{line\}/;
// Templates with a JetBrains-IDE placeholder — {jetbrainsProduct}, or the older {product}.
const PRODUCT_PLACEHOLDER = /{(?:jetbrainsProduct|product)}/;

// A declaration line is never this wide; the cap bounds backtracking from a
// greedy user regex on a minified file so indexing can't hang.
const MAX_PARSE_LINE_LENGTH = 2000;
const { BUILTIN_LANGUAGES } = require('./builtin-languages');
const { CodeIndexSuggest } = require('./suggest');
const facets = require('./shared/facets');
const { VALUE, TOKEN } = facets;
const { HoverPreview } = require('./hover');
const { registerEmbed, parseSpec, splitPathRange, resolvePath } = require('./embed');
const { containedPath } = require('./shared/contained-path');
const actualize = require('./actualize');
const { CodeLinkModal, PresetPickerModal, LinePromptModal, PinAnchorModal } = require('./modal');
const { CodeIndexView, INDEX_VIEW_TYPE } = require('./index-view');
const { CodeLinkerSettingTab } = require('./settings-tab');
const { initI18n, withFamily, t, plural } = require('./shared/i18n');
const { announceStyleSettings } = require('./shared/style-settings');
const { trackThemeColors, SIGIL_COLORS, SIGIL_PICKS } = require('./shared/theme-colors');
const api = require('./api');
const indexEvents = require('./shared/index-events');

class CodeLinkerPlugin extends Plugin {
  async onload() {
    initI18n(withFamily('sigil', { en: require('./locales/en'), ru: require('./locales/ru') }));
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    this.setIndex([]);
    this.languages = [];
    this.languageErrors = [];
    this.customRaw = '';
    this.scanWatcher = null;
    this.fileCache = new Map();
    this.lineMaps = new Map(); // per-file line hashes, built on demand for line links
    this.cacheSignature = '';
    this._indexListeners = new Set(); // API onChange subscribers; needed before the first rebuild
    await this.loadLanguagesFile();
    this.migrateSettings();
    this.initPresetVisibility();
    await this.loadCache();
    this.hover = new HoverPreview(this);

    this.registerEditorSuggest(new CodeIndexSuggest(this.app, this));
    // Links keep a portable {root} token in the note; the absolute code root is
    // filled in only when the link is shown or opened, so notes stay portable.
    // Reading view: rewrite the rendered href so Obsidian opens the real file.
    this.registerMarkdownPostProcessor((el) => this.resolveRootLinks(el));
    // Live Preview renders links in CM6 as <span class="cm-link"> with no href, so
    // the post-processor can't reach them and Obsidian would open the literal
    // {root} URL. A high-precedence CM6 handler suppresses that and re-opens the
    // resolved URL through Obsidian's own window.open path — same native prompt as
    // any other external link. Suppress on mousedown (where Obsidian acts) and
    // open on click/auxclick, like a normal link.
    this.registerEditorExtension(
      Prec.highest(
        EditorView.domEventHandlers({
          mousedown: (evt, view) => this.onEditorLink(evt, view, false),
          click: (evt, view) => this.onEditorLink(evt, view, true),
          auxclick: (evt, view) => this.onEditorLink(evt, view, true),
        })
      )
    );
    // Inline ```code-link embeds, and the Live Preview underline for drifted links.
    registerEmbed(this);
    this.registerEditorExtension(actualize.staleLinksExtension(this));
    // Re-scan open editors' stale marks when the index rebuilds (embeds re-render via
    // their own onIndexChange subscription).
    this.register(this.onIndexChange(() => this.refreshStale()));
    this.lastX = 0;
    this.lastY = 0;
    this.registerDomEvent(document, 'mousemove', (evt) => this.onHoverMove(evt));
    this.registerDomEvent(document, 'keydown', (evt) => {
      if (evt.key === 'Control' || evt.key === 'Meta') this.onHoverKey();
    });
    // Scrolling inside the popover must not dismiss it; only scrolls elsewhere do.
    this.registerDomEvent(document, 'scroll', (evt) => {
      if (!this.hover.contains(evt.target)) this.hover.hide();
    }, { capture: true });
    this.registerDomEvent(window, 'blur', () => this.hover.hide());
    this.registerDomEvent(document, 'keyup', (evt) => { if (evt.key === 'Escape') this.hover.hide(); });
    this.addSettingTab(new CodeLinkerSettingTab(this.app, this));
    announceStyleSettings(this);
    trackThemeColors(this, 'code-linker', Object.assign({
      // The band is drawn behind the snippet, so the theme's selection colour is taken down
      // to where the code on top of it stays readable.
      'highlight-color': { from: 'var(--text-selection, var(--text-highlight-bg))', maxAlpha: 0.35 },
    }, SIGIL_COLORS), SIGIL_PICKS);
    this.statusEl = this.addStatusBarItem();
    this.editorStatusEl = this.addStatusBarItem();
    this.editorStatusEl.addClass('mod-clickable');
    this.editorStatusEl.setAttribute('aria-label', t('status.editorTooltip'));
    this.registerDomEvent(this.editorStatusEl, 'click', () => this.switchPreset());
    this.updateStatusBar();
    this.registerView(INDEX_VIEW_TYPE, (leaf) => new CodeIndexView(leaf, this));
    this.applyRibbonIcon();
    this.addCommand({ id: 'open-code-index', name: t('cmd.openIndex'), callback: () => this.activateIndexView() });
    this.addCommand({ id: 'rebuild-code-index', name: t('cmd.rebuildIndex'), callback: () => this.rebuildIndex(true) });
    this.addCommand({ id: 'insert-code-link', name: t('cmd.insertLink'), editorCallback: (editor) => this.pickEntry((e) => this.withFormat(this.settings.askOnInsert, (tpl) => this.insertLink(editor, e, tpl))) });
    this.addCommand({ id: 'insert-code-link-as', name: t('cmd.insertLinkAs'), editorCallback: (editor) => this.pickEntry((e) => this.withFormat(true, (tpl) => this.insertLink(editor, e, tpl))) });
    this.addCommand({ id: 'switch-editor-preset', name: t('cmd.switchPreset'), callback: () => this.switchPreset() });
    this.addCommand({ id: 'open-code-file', name: t('cmd.openFile'), callback: () => this.pickEntry((e) => this.withFormat(this.settings.askOnInsert, (tpl) => this.openEntry(e, tpl))) });
    this.addCommand({ id: 'copy-code-link', name: t('cmd.copyLink'), callback: () => this.pickEntry((e) => this.withFormat(this.settings.askOnInsert, (tpl) => this.copyLink(e, tpl))) });
    this.addCommand({ id: 'convert-selection-to-link', name: t('cmd.convertSelection'), editorCallback: (editor) => this.convertSelection(editor) });
    this.addCommand({ id: 'open-selected-code', name: t('cmd.openSelection'), editorCallback: (editor) => this.openSelection(editor) });
    this.addCommand({ id: 'insert-code-link-line', name: t('cmd.insertLineLink'), editorCallback: (editor) => this.withFormat(this.settings.askOnInsert, (tpl) => this.insertLineLink(editor, tpl)) });
    // The right-click items on a code link and their palette twins are one list — see
    // shared/actions.js.
    registerActions(this, LINK_ACTIONS);
    this.addCommand({ id: 'pin-links-note', name: t('cmd.pinLinksNote'), callback: () => this.pickPinAnchors((a) => this.pinLinksInActiveNote(a)) });
    this.addCommand({ id: 'pin-links-vault', name: t('cmd.pinLinksVault'), callback: () => this.pickPinAnchors((a) => this.pinLinksInVault(a)) });
    this.addCommand({ id: 'insert-code-embed', name: t('cmd.insertEmbed'), editorCallback: (editor) => this.pickEntry((e) => this.insertEmbed(editor, e)) });
    this.addCommand({ id: 'update-links-note', name: t('cmd.updateLinksNote'), callback: () => this.updateLinksInActiveNote() });
    this.addCommand({ id: 'update-links-vault', name: t('cmd.updateLinksVault'), callback: () => this.updateLinksInVault() });

    this.registerEvent(
      this.app.workspace.on('editor-menu', (nativeMenu, editor) => buildMenu(this, nativeMenu, (menu) => {
        if (!this.settings.contextMenu) return;
        // Convert writes a link, so it's offered only where that's safe (not in a link,
        // code, or frontmatter); open is read-only, so it's offered anywhere but a link.
        //
        // Both sigil linkers offer these two verbs on any word, so with the sibling installed
        // the menu used to carry two near-identical lines per verb. Now the verb is the entry
        // and each plugin names its own destination inside it — one "Find and open" with
        // "Code" and "Document" under it, rather than two entries the reader has to tell
        // apart. Alone, nothing is nested and the wording says which kind of link it makes.
        if (this.selectionTarget(editor, true)) {
          this.selectionItem(menu, 'convert', 'link', () => this.convertSelection(editor));
        }
        if (this.selectionTarget(editor, false)) {
          this.selectionItem(menu, 'open', 'file-search', () => this.openSelection(editor));
        }
        // Right-clicking one of our code links: copy its resolved target, fix a drifted one,
        // pin or unpin it. Declared once with their palette twins — see shared/actions.js.
        menuActions(this, menu, LINK_ACTIONS, 'editor', editor);
      }))
    );

    // Recompile + rebuild when the languages file is edited.
    this.registerEvent(
      this.app.vault.on('modify', async (f) => {
        if (f && f.path === this.languagesFilePath()) {
          await this.loadLanguagesFile();
          this.rebuildIndex(false);
        }
      })
    );

    // The disk cache (loaded above) gives an instant index on startup; this
    // background rebuild validates it against the filesystem and refreshes.
    this.app.workspace.onLayoutReady(() => this.rebuildIndex(false));

    // Published last, and deliberately so. app.plugins.plugins['code-linker'].api is how the
    // reference linker finds us and decides a link we both recognise is ours — so a load that
    // throws before this point leaves no provider behind, and the sibling keeps offering its
    // own actions instead of standing down for a plugin that never came up.
    this.api = this.buildApi();
  }

  onunload() {
    this.stopWatchers();
    clearTimeout(this.watchTimer);
    if (this.hover) this.hover.destroy();
  }

  migrateSettings() {
    if (this.settings.enabledLanguages == null) {
      this.settings.enabledLanguages = this.languages.map((l) => l.id);
    }
    // Old skip lists were comma-separated; normalize to one-per-line (matches scan folders).
    this.settings.skipDirs = (this.settings.skipDirs || '').split(/[\n,]+/).map((s) => s.trim()).filter(Boolean).join('\n');
    // The file preset used to inline an absolute path; switch old saves to the portable form.
    if (this.settings.uriTemplate === 'file:///{abs}') this.settings.uriTemplate = PRESETS.file;
    // {product} was renamed to {jetbrainsProduct}; re-point the old built-in default so it
    // still reads as the JetBrains preset. {product} keeps resolving, so custom ones are fine.
    if (this.settings.uriTemplate === 'jetbrains://{product}/navigate/reference?project={project}&path={path}:{line}') {
      this.settings.uriTemplate = PRESETS.jetbrains;
    }
    // {root} became {code-root} so a link says whose it is. Templates are our own setting,
    // so a {root} in one can only ever have meant our root — rewriting it is safe, and it
    // has to happen before the preset check below or a migrated preset would be filed as
    // "Custom". Notes already written keep their bare {root}: it still resolves, and
    // rewriting someone's vault is not a migration anyone asked for.
    this.settings.uriTemplate = namespaceRoot(this.settings.uriTemplate, OWNER);
    for (const e of this.settings.editors || []) e.template = namespaceRoot(e.template, OWNER);

    // The "Custom" preset is gone; preserve a custom template as a named editor so it stays selectable.
    const tpl = this.settings.uriTemplate;
    const editors = this.settings.editors || (this.settings.editors = []);
    const known = Object.values(PRESETS).includes(tpl) || editors.some((e) => e.template === tpl);
    if (!known) editors.push({ name: 'Custom', template: tpl });
  }

  // Our own {code-root} is always ours to fill. A bare {root} predates the namespacing and
  // Reference Linker used to fill it too, so it takes a verdict — see legacyRootIsOurs.
  // The default claims it, which is what every call about our own links wants; only the
  // render path, where another plugin's links go past, asks first.
  fillRoot(v, claimLegacy = true) {
    const root = encodeURI(this.codeRoot().split(nodePath.sep).join('/'));
    return fillRootToken(v, { owner: OWNER, root, claimLegacy });
  }

  siblingLinkerInstalled() {
    const plugins = this.app.plugins && this.app.plugins.plugins;
    return !!(plugins && plugins[SIBLING_ID]);
  }

  // Whether a bare {root} in a rendered link is ours to resolve. The binding settles it
  // when there is one. Failing that, being the only linker installed makes every legacy
  // link ours, which keeps a solo vault behaving exactly as it always did. Otherwise the
  // link has to point at something inside our root to count as ours.
  legacyRootIsOurs(url, title) {
    const owner = bindingOwner(title);
    if (owner) return owner === OWNER;
    if (!this.siblingLinkerInstalled()) return true;
    return !!this.targetIndexedFile(this.decodeTarget(url));
  }

  // Whether a raw link target is one of ours. linkState() can't answer this — it returns
  // null both for another plugin's link and for ours with no line to judge. A binding of ours
  // settles it on its own, which is what a link written against a template without the root
  // token has to go on. The legacy verdict is asked for last, since it can reach the index and
  // every ordinary link in the note goes past here.
  ownsLink(target) {
    const { url, title } = splitTarget(target);
    if (ownsBinding(title, OWNER)) return true;
    const owner = rootTokenIn(url);
    if (owner === OWNER) return true;
    return owner === 'legacy' && this.legacyRootIsOurs(url, title);
  }

  resolveRootLinks(el) {
    const links = el.querySelectorAll ? el.querySelectorAll('a') : [];
    for (const a of links) {
      const title = a.getAttribute('title') || '';
      let ours = false;
      for (const attr of ['href', 'data-href']) {
        const v = a.getAttribute(attr);
        if (!v) continue;
        const out = this.fillRoot(v, this.legacyRootIsOurs(v, title));
        if (out !== v) { a.setAttribute(attr, out); ours = true; }
      }
      // Filling the token is the one moment the anchor is known to be ours: afterwards the
      // href is an ordinary path and nothing tells it from anyone else's. A binding of ours
      // says so too, and outlives the substitution.
      if (ours || ownsBinding(title, OWNER)) a.classList.add('code-linker-link');
    }
    this.markStaleAnchors(el);
  }

  // A rendered anchor back in raw [text](url "title") form: reading view parses the title
  // into its own attribute, while Live Preview only ever sees the raw line.
  anchorTarget(a) {
    const href = a.getAttribute('href') || a.getAttribute('data-href') || '';
    const title = a.getAttribute('title') || '';
    return withTitle(href, title);
  }

  // Toggle the drifted/broken-link underline on every rendered anchor in `el`. toggle (not
  // add) so re-running after an index rebuild also clears links that are now current.
  markStaleAnchors(el) {
    const links = el.querySelectorAll ? el.querySelectorAll('a') : [];
    for (const a of links) {
      const state = this.settings.markStaleLinks ? this.linkState(this.anchorTarget(a)) : null;
      a.classList.toggle('code-linker-stale', state === 'stale');
      a.classList.toggle('code-linker-broken', state === 'broken');
    }
  }

  // After an index rebuild, refresh stale marks in both render modes: the CM6 effect for
  // Live Preview, and a re-scan of rendered anchors for Reading view (its post-processor
  // doesn't re-run on its own).
  refreshStale() {
    actualize.refreshStaleLinks(this.app);
    this.app.workspace.iterateAllLeaves((leaf) => {
      const view = leaf.view;
      if (view && view.getViewType && view.getViewType() === 'markdown' && view.containerEl) {
        this.markStaleAnchors(view.containerEl);
      }
    });
  }

  hoverEnabled() {
    return this.settings.hoverPreview;
  }

  // Pointer tracking that mirrors a real page preview. Rendered (Reading view) links
  // preview on plain hover; the editor (Live Preview) needs the modifier — same split
  // as native page preview. Idle in the editor (nothing shown, no modifier, not over a
  // rendered link) does no work beyond storing the position. While a preview is up it
  // follows the pointer so it stays until you leave the link (entering it keeps it).
  onHoverMove(evt) {
    this.lastX = evt.clientX;
    this.lastY = evt.clientY;
    if (!this.hoverEnabled()) return;
    if (evt.buttons) return;
    // evt.target is already the element under the pointer for a mousemove; using it
    // avoids elementFromPoint's synchronous layout flush on every pointer move.
    const el = evt.target;
    if (this.hover.contains(el)) { this.hover.cancelHide(); return; }
    const mod = evt.ctrlKey || evt.metaKey;
    // A rendered anchor can preview without the modifier, so we must resolve over one
    // even when idle; the editor's modifier-gated links don't, so skip the work there.
    const overAnchor = !!(el && el.closest && el.closest('a'));
    if (!this.hover.isVisible() && !this.hover.pendingKey && !mod && !overAnchor) return;
    const hit = this.entryAtPoint(el, evt.clientX, evt.clientY);
    if (hit && (!hit.requireMod || mod)) {
      this.hover.cancelHide();
      this.hover.schedule(hit.entry, evt.clientX, evt.clientY);
    } else if (this.hover.isVisible() || this.hover.pendingKey) {
      this.hover.leave();
    }
  }

  // Pressing the modifier while already hovering a link shows it — the other order
  // (modifier first, then move onto the link) is handled by onHoverMove.
  onHoverKey() {
    if (!this.hoverEnabled()) return;
    const el = document.elementFromPoint(this.lastX, this.lastY);
    if (this.hover.contains(el)) return;
    const hit = this.entryAtPoint(el, this.lastX, this.lastY);
    if (hit) this.hover.schedule(hit.entry, this.lastX, this.lastY);
  }

  // The code entry under a screen point as { entry, requireMod }, across both render
  // modes, or null. Reading view carries the URL on a rendered anchor and previews on
  // plain hover; Live Preview's CM6 link span has no href (recovered from the editor at
  // those coordinates) and requires the modifier, like a link in the editor natively.
  entryAtPoint(el, x, y) {
    if (!el || !el.closest) return null;
    const a = el.closest('a');
    if (a && !(a.classList && a.classList.contains('internal-link'))) {
      const entry = this.entryUnderPointer(this.anchorTarget(a));
      if (entry) return { entry, requireMod: false };
    }
    if (el.closest('.cm-link')) {
      const view = typeof EditorView.findFromDOM === 'function' ? EditorView.findFromDOM(el) : this.activeCm();
      const ref = view && this.codeRefAt(view, x, y);
      if (ref) {
        const entry = this.entryUnderPointer(ref.target);
        if (entry) return { entry, requireMod: true };
      }
    }
    return null;
  }

  // The CM6 EditorView of the active Markdown editor, used as a fallback when
  // EditorView.findFromDOM isn't available to map a point to its editor.
  activeCm() {
    const mv = this.app.workspace.getActiveViewOfType(MarkdownView);
    return mv && mv.editor && mv.editor.cm;
  }

  // Resolve a hovered link's display name + target to an index entry, or null
  // (so non-code links — a wiki link, a web link, a custom Unity-scene link —
  // simply show nothing). The entry's relative path must appear in the target,
  // which every preset embeds via {path}/{abs}; that rejects unrelated links even
  // when their text matches a symbol name. Ties are broken by the line in the
  // target, preferring a declaration over the bare file entry.
  entryUnderPointer(target) {
    const { url } = splitTarget(target);
    if (!url) return null;
    const rel = this.targetIndexedFile(this.decodeTarget(url));
    const entries = rel ? (this.fileCache.get(rel) || { entries: [] }).entries : [];
    if (!entries.length) return null;
    const m = LINE_RE.exec(url);
    if (!m) return entries[0]; // no line: the file itself
    const line = parseInt(m[1], 10);
    // Hover answers "where does this take me?", so it follows the line the link holds —
    // not its binding, whose business is drift, and not its text, which is prose.
    return entries.find((e) => e.line === line && e.kind !== 'file')
      || { name: entries[0].name, path: rel, line, kind: 'line', lang: entries[0].lang };
  }

  // CM6 link handler for Live Preview. Suppresses Obsidian's open of the literal
  // {root} URL; opens the resolved one on click/auxclick. Returns true when handled.
  onEditorLink(evt, view, open) {
    if (evt.button !== 0 && evt.button !== 1) return false; // left/middle only; keep right-click menu
    const uri = this.rootUriAt(evt, view);
    if (!uri) return false;
    // return true only prevents CM6's default; stopPropagation keeps the event from
    // reaching Obsidian's document-level opener (which would open the literal URL).
    evt.preventDefault();
    evt.stopPropagation();
    // window.open routes through Obsidian's handler, so the user gets the same native
    // confirmation as any other external link — for editor schemes and file:// alike.
    if (open) window.open(uri);
    return true;
  }

  // The markdown link at screen coords in Live Preview, as { name, target }. The
  // rendered span has no href, so map the coords to a document position and read it.
  codeRefAt(view, x, y) {
    if (typeof view.posAtCoords !== 'function') return null;
    const offset = view.posAtCoords({ x, y });
    if (offset == null) return null;
    const line = view.state.doc.lineAt(offset);
    const ch = offset - line.from;
    const re = linkRegex();
    let m;
    while ((m = re.exec(line.text))) {
      if (ch < m.index || ch > m.index + m[0].length) continue;
      return { name: m[1], target: m[2].trim() };
    }
    return null;
  }

  // The link under the click resolved, if the token it carries is ours — else null, so a
  // plain link falls through to Obsidian's own opener and the other linker's link falls
  // through to that plugin. Both register a highest-precedence handler, so each has to
  // claim only its own; otherwise the winner comes down to which plugin loaded first.
  rootUriAt(evt, view) {
    const el = evt.target;
    if (!el || !el.closest || !el.closest('.cm-link')) return null;
    const ref = this.codeRefAt(view, evt.clientX, evt.clientY);
    if (!ref) return null;
    // The url alone: Live Preview reads the raw line, so without splitting the title off
    // it would travel into the opened URL and the editor would be handed a bad path.
    const { url, title } = splitTarget(ref.target);
    const claimLegacy = this.legacyRootIsOurs(url, title);
    return ownsRootToken(url, OWNER, claimLegacy) ? this.fillRoot(url, claimLegacy) : null;
  }

  // Absolute base folder the scan paths are resolved against.
  codeRoot() {
    if (this.settings.codeRoot) return this.settings.codeRoot;
    const adapter = this.app.vault.adapter;
    const base = adapter && typeof adapter.getBasePath === 'function' ? adapter.getBasePath() : '';
    return base ? nodePath.dirname(base) : '';
  }

  // Absolute path of a code-root-relative path taken from a note, or null when the note
  // is pointing outside the code root — see shared/contained-path. Every read a note can
  // steer goes through here.
  codePath(rel) {
    return containedPath(this.codeRoot(), rel, this.fileCache.has(rel));
  }

  // Vault-relative, normalized path of the custom languages file (or "" if unset).
  languagesFilePath() {
    const raw = (this.settings.languagesFile || '').trim();
    return raw ? normalizePath(raw) : '';
  }

  cacheFilePath() {
    return normalizePath(`${this.manifest.dir}/index-cache.json`);
  }

  // A fingerprint of what the scan would produce: enabled languages, their
  // extensions and patterns. When it changes, the per-file entry cache is stale
  // even if file mtimes haven't moved (e.g. a regex was edited), so we drop it.
  indexSignature() {
    const enabled = new Set(this.settings.enabledLanguages || []);
    const parts = [];
    for (const lang of this.languages) {
      if (!enabled.has(lang.id)) continue;
      const pats = lang.patterns.map((p) => [p.regex.source, p.regex.flags, p.kind, p.kindGroup, p.nameGroup]);
      const part = [lang.id, lang.extensions, pats];
      if (lang.fqn) part.push([lang.fqn.package ? lang.fqn.package.source : '', lang.fqn.separator, [...lang.fqn.containers]]);
      parts.push(part);
    }
    // The size limit gates parsing too, so changing it must invalidate the cache.
    return JSON.stringify([this.settings.maxFileSizeKb, parts]);
  }

  async loadCache() {
    try {
      const p = this.cacheFilePath();
      if (!(await this.app.vault.adapter.exists(p))) return;
      const data = JSON.parse(await this.app.vault.adapter.read(p));
      if (!data || data.version !== 1 || !data.files) return;
      this.cacheSignature = data.signature || '';
      this.fileCache = new Map(Object.entries(data.files));
      this.setIndex(this.flattenCache());
    } catch {
      /* corrupt cache: ignore, the rebuild will repopulate it */
    }
  }

  async saveCache() {
    try {
      const files = {};
      for (const [rel, v] of this.fileCache.entries()) files[rel] = v;
      const data = { version: 1, signature: this.cacheSignature, files };
      await this.app.vault.adapter.write(this.cacheFilePath(), JSON.stringify(data));
    } catch {
      /* best-effort: a missing cache only costs a slower next startup */
    }
  }

  flattenCache() {
    const out = [];
    for (const v of this.fileCache.values()) for (const e of v.entries) out.push(e);
    out.sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
    return out;
  }

  // Set the index and its name lookup together. byName groups entries by lowercased
  // name so resolving a link/symbol scans only the same-named entries, not the whole
  // index (the hot paths — hover, stale marks, embeds — call this per event).
  setIndex(entries) {
    this.index = entries;
    this.byName = new Map();
    this.kinds = new Set(); // kind labels present, for inline `kind:`/bare-token filters
    for (const e of entries) {
      const k = e.name.toLowerCase();
      const a = this.byName.get(k);
      if (a) a.push(e); else this.byName.set(k, [e]);
      this.kinds.add(e.kind);
    }
  }

  // Index entries whose (lowercased) name equals `name` — the candidate set a bare
  // symbol resolves against.
  entriesByName(name) {
    return this.byName.get(String(name).toLowerCase()) || [];
  }

  // An inline filter token as a language id: its id, an extension without the dot
  // (`py` -> `.py`), or its lower-cased name. Custom languages match for free.
  resolveLangToken(token) {
    const tok = String(token || '').toLowerCase();
    const l = tok && this.languages.find((l) =>
      l.id === tok || l.name.toLowerCase() === tok || l.extensions.includes('.' + tok));
    return l ? l.id : null;
  }

  // Every way an entry can be addressed, built once: the suggest asks per entry over the whole
  // index. `sym:` is worth having despite matching what a bare name does, because it is the
  // only way to ask for a symbol whose own name is a language or kind token.
  // `pinFrom` reads an anchor's value off a spot in a file rather than off an index entry,
  // because that is what this plugin pins from: `store` goes into the title, `show` is what the
  // menu says it pinned to. Null when the anchor can't be met there.
  buildFacets() {
    const decl = (site) => this.declAtSite(site);
    return [
      { name: 'lang', typed: VALUE, resolve: (t) => this.resolveLangToken(t), of: (e) => e.lang },
      {
        name: 'kind',
        typed: VALUE,
        resolve: (t) => (this.kinds.has(t) ? t : null),
        of: (e) => e.kind,
        anchor: 'kind',
        pinFrom: (site) => { const d = decl(site); return d && d.kind ? { store: d.kind, show: d.kind } : null; },
      },
      {
        name: 'sym',
        typed: TOKEN,
        of: (e) => e.name,
        anchor: 'sym',
        pinFrom: (site) => { const d = decl(site); return d ? { store: d.name, show: d.name } : null; },
      },
      {
        name: 'line',
        anchor: 'line',
        // A blank line hashes to nothing the index keeps, so that pin is broken at birth.
        pinFrom: (site) => (site.text.trim() ? { store: hashLine(site.text), show: String(site.line) } : null),
      },
    ];
  }

  pinnable(anchor) {
    return this.facets().find((f) => f.anchor === anchor && f.pinFrom) || null;
  }

  facets() {
    if (!this.queryFacets) this.queryFacets = this.buildFacets();
    return this.queryFacets;
  }

  // The container is a suffix of the name rather than a prefix of the query, so it is read
  // here and not by the shared grammar: "Foo.bar" is bar declared beside Foo.
  parseQuery(raw) {
    const q = facets.parseQuery(raw, this.facets());
    const segs = q.name.split('.');
    q.name = segs[segs.length - 1];
    q.container = segs.length > 1 && segs[segs.length - 2] ? segs[segs.length - 2] : null;
    return q;
  }

  matchTextFor(e, f) {
    return facets.matchText(e, f, this.facets());
  }

  entriesForQuery(f) {
    return facets.entriesFor(this, f, this.facets());
  }

  // Whether an entry passes a parsed inline filter (the caller matches the name). A
  // container must be declared in the same file — its class name stands in for the path.
  entryPassesFilter(e, f) {
    if (!facets.passes(e, f, this.facets())) return false;
    if (f.container) {
      const v = this.fileCache.get(e.path);
      const lc = f.container.toLowerCase();
      if (!v || !v.entries.some((x) => x !== e && x.name.toLowerCase() === lc)) return false;
    }
    return true;
  }

  // Decode a link target and return { dec, cand }: the decoded string and the entries
  // whose display name matches and whose path appears in it — the shared first step of
  // resolving a link. Callers apply their own tie-break (hover uses the stored line,
  // actualization must not).
  // A link url as a plain comparable path string: {root} filled in, percent-escapes
  // undone, backslashes normalised.
  decodeTarget(url) {
    let dec = this.fillRoot(url);
    try { dec = decodeURIComponent(dec); } catch { /* malformed escape: match on the raw form */ }
    return dec.split('\\').join('/');
  }

  linkCandidates(name, target) {
    const dec = this.decodeTarget(target);
    const named = this.entriesByName(name).filter((e) => e.name === name && pathInTarget(dec, e.path));
    // A shorter path can be a boundary-tail of the real one (Foo.cs inside src/Foo.cs);
    // the longest matching path is the file the link actually points at.
    const bestLen = named.reduce((mx, e) => Math.max(mx, e.path.length), 0);
    const cand = named.filter((e) => e.path.length === bestLen);
    return { dec, cand };
  }

  // The longest indexed file path a link target points at, or null — lets linkState tell a
  // broken link (file indexed, symbol gone) from an unrelated one. Only runs for links that
  // don't resolve, so the file scan stays off the hot path.
  targetIndexedFile(dec) {
    let best = null;
    for (const rel of this.fileCache.keys()) {
      if ((!best || rel.length > best.length) && pathInTarget(dec, rel)) best = rel;
    }
    return best;
  }

  // Line hashes for one file, as hash -> line numbers. Kept in memory only: it's derived
  // from the file, and only files carrying a line binding are ever read, so the on-disk
  // index cache stays as small as it is.
  lineMap(rel) {
    const abs = this.codePath(rel);
    if (!abs) return null;
    let stat;
    try { stat = fs.statSync(abs); } catch { return null; }
    const hit = this.lineMaps.get(rel);
    if (hit && hit.mtimeMs === stat.mtimeMs) return hit.map;
    let text;
    try { text = fs.readFileSync(abs, 'utf8'); } catch { return null; }
    const map = new Map();
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].trim()) continue; // a blank line anchors nothing
      const h = hashLine(lines[i]);
      const a = map.get(h);
      if (a) a.push(i + 1); else map.set(h, [i + 1]);
    }
    this.lineMaps.set(rel, { mtimeMs: stat.mtimeMs, map });
    return map;
  }

  // The indexed entries of one file.
  entriesIn(rel) {
    return rel ? (this.fileCache.get(rel) || { entries: [] }).entries : [];
  }

  lineHitsIn(rel, hash) {
    const map = rel && this.lineMap(rel);
    return (map && map.get(hash)) || [];
  }

  // The lines of `rel` meeting every anchor of a binding — anchors are requirements, so
  // they intersect.
  bindingHitsIn(rel, b) {
    const sets = [];
    if (b.sym) sets.push(this.entriesIn(rel).filter((e) => e.name === b.sym).map((e) => e.line));
    if (b.kind) sets.push(this.entriesIn(rel).filter((e) => e.kind === b.kind).map((e) => e.line));
    if (b.hash) sets.push(this.lineHitsIn(rel, b.hash));
    if (!sets.length) return [];
    return [...new Set(sets.reduce((a, s) => a.filter((n) => s.includes(n))))];
  }

  // What a binding says about a spot in `rel`: null when it still sits on a match,
  // { state: 'stale', line } with where it moved to, or { state: 'broken' } when nothing
  // in the file meets it any more. Judges within one file the index knows; the caller
  // decides what an unknown file means.
  bindState(rel, b, storedLine) {
    return bindStateFrom(this.bindingHitsIn(rel, b), storedLine);
  }

  // What a link's binding says, as three states. Broken is reserved for a file the index
  // *has* whose binding is truly gone — never for a file it doesn't know (wrong code root,
  // an unindexed folder, a moved file). An unknown file is judged silently: stale if the
  // binding turns up elsewhere, else no verdict at all, so nothing is marked on a guess.
  urlBindState(url, b, storedLine) {
    const dec = this.decodeTarget(url);
    const rel = this.targetIndexedFile(dec);
    const here = rel ? this.bindState(rel, b, storedLine) : null;
    if (here && here.state === 'stale') return here;          // moved within its own file
    if (here && here.state === 'broken') return this.movedBindState(url, dec, b, rel, storedLine) || here;
    if (!rel) return this.movedBindState(url, dec, b, null, storedLine);
    return here;                                              // null: still current
  }

  // Where a link's code moved to, as a stale state carrying the rewritten url, or null when
  // there's no confident move. Reported only when fixable: the new file must satisfy the
  // binding and the old path must be locatable in the url to rewrite.
  movedBindState(url, dec, b, fromRel, storedLine) {
    const rel2 = this.moveTarget(dec, b, fromRel);
    if (!rel2) return null;
    const hits = this.bindingHitsIn(rel2, b);
    if (!hits.length) return null;
    const oldRel = this.urlPathAnchor(url, fromRel);
    if (oldRel == null) return null;
    const line = hits.reduce((a, n) => (Math.abs(n - storedLine) < Math.abs(a - storedLine) ? n : a));
    const rewritten = url.split(oldRel).join(rel2).replace(LINE_RE, ':' + line);
    return { state: 'stale', line, url: rewritten, move: { from: oldRel, to: rel2 } };
  }

  // The one indexed file a moved binding now lives in, or null when it's ambiguous or
  // unfound. Two signals, each for a different refactor: a unique declaration of the symbol
  // (the file was renamed) or a lone file with the same basename (the file was moved).
  moveTarget(dec, b, fromRel) {
    if (b.sym) {
      const e = this.uniqueSymbolEntry(b.sym);
      if (e && e.path !== fromRel && this.bindingHitsIn(e.path, b).length) return e.path;
    }
    const base = (dec.split('/').pop() || '').split(/[:#?]/)[0];
    if (base) {
      const cands = [];
      for (const rel of this.fileCache.keys()) {
        if (rel !== fromRel && rel.split('/').pop() === base && this.bindingHitsIn(rel, b).length) cands.push(rel);
      }
      if (cands.length === 1) return cands[0];
    }
    return null;
  }

  // The code-root-relative path as it sits verbatim in the url, so a move can swap just that
  // run: `fromRel` when the old file is still indexed, else the run after the {root}/ or
  // path= anchor. Git permalinks never reach here (their `#L` line dodges LINE_RE), so only
  // the `:line` presets need handling. Null when it can't be located — then the move is left
  // silent rather than half-rewritten.
  urlPathAnchor(url, fromRel) {
    if (fromRel && url.includes(fromRel)) return fromRel;
    const m = /(?:\{root\}\/|path=)(.+?)(?::\d+)?$/.exec(url);
    return m && url.includes(m[1]) ? m[1] : null;
  }

  // The single entry a bare symbol resolves to (a declaration preferred over the file
  // entry), or null when the name spans several files (ambiguous) or is unknown.
  uniqueSymbolEntry(name) {
    const named = this.entriesByName(name);
    if (!named.length) return null;
    if (new Set(named.map((e) => e.path)).size > 1) return null;
    return named.find((e) => e.kind !== 'file') || named[0];
  }

  // Extensions of currently enabled languages, used to filter watch events.
  watchedExts() {
    const enabled = new Set(this.settings.enabledLanguages || []);
    const exts = new Set();
    for (const lang of this.languages) {
      if (enabled.has(lang.id)) for (const e of lang.extensions) exts.add(e);
    }
    return exts;
  }

  startWatchers() {
    this.stopWatchers();
    this.watchUnsupported = false;
    if (!this.settings.autoRefresh) return;
    const root = this.codeRoot();
    if (!root) return;
    const roots = this.scanFolders().map((r) => ({ dir: nodePath.join(root, r), rel: String(r || '').split('\\').join('/').replace(/\/+$/, '') }));
    this.scanWatcher = watchTree(roots, {
      onEvent: (rel, filename) => this.onWatchEvent(rel, filename),
      // Recursive watching isn't available on Linux; the shared watcher falls back to
      // per-directory watches and tells us so, so the notice fires once.
      onUnsupported: () => {
        this.watchUnsupported = true;
        if (!this.watchUnsupportedNotified) { this.watchUnsupportedNotified = true; new Notice(t('notice.watchUnsupported')); }
      },
      // Keep the Linux fallback out of node_modules and the like — the same prune the scan makes.
      shouldDescend: (rel) => !underSkip(rel, parseSkip(this.settings.skipDirs)),
    });
  }

  stopWatchers() {
    if (this.scanWatcher) { this.scanWatcher.close(); this.scanWatcher = null; }
  }

  // Debounce a background rebuild on a scan-folder change. `rel` is the changed path relative
  // to the code root; skip-dir noise (node_modules) and files we don't index are dropped
  // cheaply before scheduling.
  onWatchEvent(rel, filename) {
    if (filename) {
      if (underSkip(rel, parseSkip(this.settings.skipDirs))) return;
      const ext = nodePath.extname(rel).toLowerCase();
      if (ext && !this.watchedExts().has(ext)) return;
    }
    clearTimeout(this.watchTimer);
    this.watchTimer = setTimeout(() => this.rebuildIndex(false), 1500);
  }

  async loadLanguagesFile() {
    const path = this.languagesFilePath();
    this.customRaw = '';
    if (path) {
      try {
        if (await this.app.vault.adapter.exists(path)) {
          this.customRaw = await this.app.vault.adapter.read(path);
        }
      } catch {
        /* leave customRaw empty */
      }
    }
    this.compileLanguages();
  }

  // Write the starter languages file at the configured path (if it doesn't exist yet),
  // then load and index it. Backs the "Create file" button in settings.
  async createLanguagesFile() {
    const path = this.languagesFilePath();
    if (!path) { new Notice(t('notice.langFileNoPath')); return; }
    if (this.app.vault.getAbstractFileByPath(path)) { new Notice(t('notice.langFileExists')); return; }
    try {
      await this.app.vault.create(path, LANGUAGES_TEMPLATE);
    } catch (e) {
      new Notice(t('notice.langFileError', { error: e && e.message }));
      return;
    }
    await this.loadLanguagesFile();
    await this.rebuildIndex(false);
    new Notice(t('notice.langFileCreated', { path }));
  }

  // Open the languages file for editing. It's JSON, which Obsidian can't show in a leaf
  // (that opens a blank tab), so hand it to the OS default editor.
  openLanguagesFile() {
    const path = this.languagesFilePath();
    if (!path || !this.app.vault.getAbstractFileByPath(path)) return;
    if (typeof this.app.openWithDefaultApp === 'function') { this.app.openWithDefaultApp(path); return; }
    const adapter = this.app.vault.adapter;
    const base = adapter && typeof adapter.getBasePath === 'function' ? adapter.getBasePath() : '';
    if (base) window.open('file:///' + encodeURI(nodePath.join(base, path).split(nodePath.sep).join('/')));
  }

  // Merge built-ins with the languages file, compile every regex.
  compileLanguages() {
    const merged = new Map();
    for (const l of BUILTIN_LANGUAGES) merged.set(l.id, l);
    this.languageErrors = [];

    const raw = (this.customRaw || '').trim();
    if (raw) {
      let arr = null;
      try {
        arr = JSON.parse(raw);
      } catch (e) {
        this.languageErrors.push({ id: '(languages file)', error: 'invalid JSON: ' + e.message });
      }
      if (Array.isArray(arr)) {
        for (const def of arr) {
          if (!def || typeof def.id !== 'string') {
            this.languageErrors.push({ id: (def && def.id) || '(unknown)', error: 'missing string id' });
            continue;
          }
          merged.set(def.id, def);
        }
      } else if (arr != null) {
        this.languageErrors.push({ id: '(languages file)', error: 'expected a JSON array' });
      }
    }

    const out = [];
    for (const def of merged.values()) {
      const extensions = Array.isArray(def.extensions) ? def.extensions.map((e) => String(e).toLowerCase()) : [];
      const patterns = [];
      for (const p of def.patterns || []) {
        try {
          // `d` gives the match's capture positions, which the FQN tracker uses to tell
          // a container's body brace apart from braces in its annotations.
          const flags = p.flags || '';
          const wantsFqn = def.fqn && typeof def.fqn === 'object';
          const withIndices = wantsFqn && !flags.includes('d') ? flags + 'd' : flags;
          patterns.push({
            regex: new RegExp(p.re, withIndices),
            kind: p.kind,
            kindGroup: p.kindGroup,
            nameGroup: p.nameGroup,
          });
        } catch (e) {
          this.languageErrors.push({ id: def.id, error: `bad regex: ${e.message}` });
        }
      }
      // Optional: fully-qualified names (the {fqn} placeholder). `package` captures the
      // prefix; `containers` are the declaration kinds that open a named scope.
      let fqn = null;
      if (def.fqn && typeof def.fqn === 'object') {
        let packageRe = null;
        if (typeof def.fqn.package === 'string') {
          try {
            packageRe = new RegExp(def.fqn.package);
          } catch (e) {
            this.languageErrors.push({ id: def.id, error: `bad fqn package regex: ${e.message}` });
          }
        }
        fqn = {
          package: packageRe,
          separator: typeof def.fqn.separator === 'string' && def.fqn.separator ? def.fqn.separator : '.',
          containers: new Set(Array.isArray(def.fqn.containers) ? def.fqn.containers.map(String) : []),
        };
      }
      // Optional: the Prism grammar id used to highlight this language in hover
      // previews (e.g. "rust"). Built-ins are mapped by PRISM_LANG instead.
      const prism = typeof def.prism === 'string' ? def.prism.trim() : '';
      out.push({ id: def.id, name: def.name || def.id, extensions, patterns, prism, fqn });
    }
    this.languages = out;
  }

  // The Prism grammar id for a language id: a custom language's own `prism` field
  // wins, then the built-in mapping, then the id itself (so e.g. "rust" works when
  // Prism has it). hover.js falls back to plain text / c-like when it doesn't.
  prismIdFor(langId) {
    const lang = this.languages.find((l) => l.id === langId);
    if (lang && lang.prism) return lang.prism;
    return PRISM_LANG[langId] || langId;
  }

  // Empty the index (nothing to scan) and persist, telling whoever's listening.
  async resetIndex(noticeKey, notify) {
    this.setIndex([]);
    this.fileCache = new Map();
    await this.saveCache();
    this.notifyIndexChange();
    if (notify) new Notice(t(noticeKey));
  }

  async rebuildIndex(notify) {
    this.stopWatchers();
    const root = this.codeRoot();
    if (!root) {
      if (notify) new Notice(t('notice.noCodeRoot'));
      return;
    }
    const roots = this.scanFolders();

    // extension -> [enabled languages that claim it]
    const enabled = new Set(this.settings.enabledLanguages || []);
    const byExt = new Map();
    for (const lang of this.languages) {
      if (!enabled.has(lang.id)) continue;
      for (const ext of lang.extensions) {
        if (!byExt.has(ext)) byExt.set(ext, []);
        byExt.get(ext).push(lang);
      }
    }
    if (!byExt.size) {
      await this.resetIndex('notice.noLanguages', notify);
      return;
    }

    // Reuse cached entries only while the config fingerprint matches; otherwise
    // every file is re-parsed (file mtimes don't move when patterns change).
    const signature = this.indexSignature();
    const old = signature === this.cacheSignature ? this.fileCache : new Map();
    // Update the status bar every 200th file, not every file, to spare layout.
    let seen = 0;
    const onFile = () => { if (++seen % 200 === 0) this.statusEl.setText(t('status.indexing', { n: seen })); };
    const scan = { root, byExt, skip: parseSkip(this.settings.skipDirs), old, next: new Map(), onFile, gitignore: !!this.settings.useGitignore, ignores: [], sawGitignore: false };
    try {
      for (const r of roots) {
        await this.walk(nodePath.join(root, r), scan);
      }
    } catch (err) {
      this.statusEl.setText('');
      if (notify) new Notice(t('notice.scanFailed', { error: err && err.message }));
      return;
    }
    this.statusEl.setText('');

    this.fileCache = scan.next;
    this.cacheSignature = signature;
    this.hasGitignore = scan.sawGitignore;
    this.setIndex(this.flattenCache());
    await this.saveCache();
    this.notifyIndexChange();
    this.startWatchers();
    if (notify) {
      const missing = this.scanRootStatus().filter((st) => !st.exists).map((st) => st.rel);
      if (missing.length) new Notice(t('notice.missingFolders', { folders: missing.join(', ') }));
      else new Notice(t('notice.indexed', { entries: plural('entry', this.index.length) }));
    }
  }

  async walk(absDir, scan) {
    let items;
    try {
      items = await fsp.readdir(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    // Stack this directory's .gitignore for the duration of its subtree, then unstack it —
    // the listing is already in hand, so a directory without one costs no extra syscall.
    const mark = scan.ignores.length;
    // Note a .gitignore even when the setting is off, so the setting can reveal itself only
    // where there is one to respect; only compile rules when it is on.
    if (items.some((it) => it.isFile() && it.name === '.gitignore')) {
      scan.sawGitignore = true;
      if (scan.gitignore) {
        let text = '';
        try { text = await fsp.readFile(nodePath.join(absDir, '.gitignore'), 'utf8'); } catch { /* unreadable: no rules */ }
        const base = nodePath.relative(scan.root, absDir).split(nodePath.sep).join('/');
        for (const rule of compileGitignore(text, base)) scan.ignores.push(rule);
      }
    }
    for (const it of items) {
      const abs = nodePath.join(absDir, it.name);
      const rel = nodePath.relative(scan.root, abs).split(nodePath.sep).join('/');
      if (it.isDirectory()) {
        if (underSkip(rel, scan.skip)) continue;
        if (scan.gitignore && isIgnored(scan.ignores, rel, true)) continue;
        await this.walk(abs, scan);
      } else if (it.isFile()) {
        if (scan.gitignore && isIgnored(scan.ignores, rel, false)) continue;
        const langs = scan.byExt.get(nodePath.extname(it.name).toLowerCase());
        if (langs) await this.indexFile(abs, langs, scan);
      }
    }
    scan.ignores.length = mark;
  }

  async indexFile(abs, langs, scan) {
    const rel = nodePath.relative(scan.root, abs).split(nodePath.sep).join('/');
    let stat;
    try {
      stat = await fsp.stat(abs);
    } catch {
      return;
    }
    if (scan.onFile) scan.onFile();
    const cached = scan.old.get(rel);
    if (cached && cached.mtimeMs === stat.mtimeMs) {
      scan.next.set(rel, cached);
      return;
    }

    const base = nodePath.basename(abs).replace(/\.[^.]+$/, '');
    const entries = [{ name: base, kind: 'file', lang: langs[0].id, path: rel, line: 1 }];

    // Oversized files keep only the file-level entry — findable, but not read into
    // memory. maxFileSizeKb === 0 means no limit.
    const maxBytes = Math.max(0, this.settings.maxFileSizeKb || 0) * 1024;
    if (!maxBytes || stat.size <= maxBytes) {
      try {
        await this.parseLines(abs, langs, rel, entries);
      } catch {
        /* unreadable: keep the file-level entry alone */
      }
    }
    scan.next.set(rel, { mtimeMs: stat.mtimeMs, entries });
  }

  // Stream line by line so we never hold the whole file plus a lines[] array at
  // once; appends each declaration it finds to `entries`.
  parseLines(abs, langs, rel, entries) {
    return new Promise((resolve, reject) => {
      const stream = fs.createReadStream(abs, { encoding: 'utf8' });
      const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
      // One tracker per language that opts into FQNs; files are normally claimed by one
      // language, but overlapping extensions must not mix their scope stacks.
      const trackers = new Map();
      for (const lang of langs) {
        const tracker = createFqnTracker(lang);
        if (tracker) trackers.set(lang.id, tracker);
      }
      const base = nodePath.basename(rel).replace(/\.[^.]+$/, '');
      let i = 0;
      rl.on('line', (line) => {
        i++;
        const decls = [];
        for (const tracker of trackers.values()) tracker.beginLine(line);
        if (line.length <= MAX_PARSE_LINE_LENGTH) {
          for (const lang of langs) {
            for (const p of lang.patterns) {
              p.regex.lastIndex = 0;
              const m = p.regex.exec(line);
              if (!m) continue;
              let name, kind, end;
              if (p.kindGroup != null) {
                kind = m[p.kindGroup];
                const ng = p.nameGroup != null ? p.nameGroup : 2;
                name = m[ng];
                end = m.indices && m.indices[ng] ? m.indices[ng][1] : null;
              } else {
                kind = p.kind || 'type';
                const ng = p.nameGroup != null ? p.nameGroup : 1;
                name = m[ng];
                end = m.indices && m.indices[ng] ? m.indices[ng][1] : null;
              }
              if (!name) continue;
              const tracker = trackers.get(lang.id);
              const entry = { name, kind, lang: lang.id, path: rel, line: i };
              if (tracker) {
                entry.fqn = tracker.fqnFor(name);
                decls.push({ lang: lang.id, kind, name, end });
                // The file entry carries the base name; when a top-level container has
                // that name, {fqn} resolves to its fully-qualified name too.
                if (tracker.atTopLevel() && tracker.isContainer(kind) && name === base && entries[0] && entries[0].kind === 'file') {
                  entries[0].fqn = entry.fqn;
                }
              }
              entries.push(entry);
            }
          }
        }
        for (const lang of langs) {
          const tracker = trackers.get(lang.id);
          if (tracker) tracker.endLine(line, decls.filter((d) => d.lang === lang.id));
        }
      });
      rl.on('close', resolve);
      stream.on('error', reject);
    });
  }

  // An entry's absolute path on disk: the code root joined with its stored relative path.
  entryPath(e) {
    const root = this.codeRoot();
    return root ? nodePath.join(root, e.path) : e.path;
  }

  // {root} stays in the link for portability (resolved on render/click); call fillRoot()
  // when opening the URI directly. `template` overrides the default preset.
  buildUri(e, template) {
    let tpl = template || this.settings.uriTemplate;
    const absFs = this.entryPath(e);
    const absFwd = absFs.split(nodePath.sep).join('/');
    // A file has no line to open at, so drop {line} along with whatever introduces it —
    // ":" in the editor presets, "#L" in the permalinks — rather than pointing at ":1".
    if (e.kind === 'file') tpl = tpl.replace(LINE_TOKEN, '');
    const line = String(e.line || 1);
    const project = (e.path.split('/')[0] || '').trim(); // IDE "project" default
    // 'ask' is resolved before buildUri (per insert); fall back to idea if one slips through.
    const jb = this.settings.jetbrainsProduct;
    const product = jb && jb !== 'ask' ? jb : 'idea';
    // For permalinks {path} is relative to the repo root, not the code root.
    const git = GIT_PLACEHOLDER.test(tpl) ? resolveGit(absFs) : null;
    const relPath = git ? nodePath.relative(git.repoRoot, absFs).split(nodePath.sep).join('/') : e.path;
    // Encode segments so #, ?, & or spaces can't rewrite the URL ({abs} keeps the C: colon).
    const encPath = (p) => p.split('/').map(encodeURIComponent).join('/');
    return tpl
      .replace(/{abs}/g, encodeURI(absFwd))
      .replace(/{path}/g, encPath(relPath))
      .replace(/{line}/g, line)
      .replace(/{name}/g, encodeURIComponent(e.name))
      .replace(/{project}/g, encodeURIComponent(project))
      .replace(/{fqn}/g, encodeURIComponent(e.fqn || e.name))
      .replace(/{(?:jetbrainsProduct|product)}/g, product)
      .replace(/{gitRemote}/g, git ? git.remote : '')
      .replace(/{gitSha}/g, git ? git.sha : '')
      .replace(/{gitBranch}/g, git ? (git.branch || git.sha) : '');
  }

  // True (and warns) when a permalink preset has no git repo to fill {remote}/{sha}.
  gitTemplateBlocked(e, template) {
    if (!GIT_PLACEHOLDER.test(template || this.settings.uriTemplate)) return false;
    if (resolveGit(this.entryPath(e))) return false;
    new Notice(t('notice.noGit'));
    return true;
  }

  // The markdown link to insert: a plain markdown link, nothing more. Tracking is opt-in
  // — pin the link when you want it, the same way an embed only tracks once you give it a
  // bind: line. Inside a table cell a literal pipe splits the row.
  buildLink(e, inTable, template) {
    const link = `[${e.name}](${this.buildUri(e, template)})`;
    return inTable ? link.replace(/\|/g, '\\|') : link;
  }

  pickEntry(onChoose, query) {
    new CodeLinkModal(this.app, this, { onChoose, query }).open();
  }

  pickPinAnchors(run) {
    new PinAnchorModal(this.app, run).open();
  }

  insertLink(editor, e, template) {
    if (this.gitTemplateBlocked(e, template)) return;
    const inTable = inTableCell(editor.getValue(), editor.posToOffset(editor.getCursor('from')));
    editor.replaceSelection(this.buildLink(e, inTable, template));
  }

  // The ```code-link block bodies offered for an entry: a unique symbol embeds by name
  // (so it tracks the declaration as code moves), plus precise by-line and by-range forms.
  // A range shows a window of code; add a `context: N` line by hand to pad the others.
  embedFormats(e) {
    const line = e.line || 1;
    // A whole file has no declaration line to centre on — offer the file itself.
    if (e.kind === 'file') return [{ label: t('embed.fmt.file'), body: e.path }];
    // A symbol embed is safe only when the name resolves to one file (a file + its own
    // same-named declaration aren't ambiguous — uniqueSymbolEntry handles that).
    const out = [];
    if (this.uniqueSymbolEntry(e.name)) out.push({ label: t('embed.fmt.symbol'), body: e.name });
    out.push({ label: t('embed.fmt.line', { line }), body: e.path + ':' + line });
    out.push({ label: t('embed.fmt.range', { from: line, to: line + 10 }), body: e.path + ':' + line + '-' + (line + 10) });
    return out;
  }

  insertEmbed(editor, e) {
    const formats = this.embedFormats(e);
    new PresetPickerModal(this.app, formats, (f) => {
      editor.replaceSelection('```code-link\n' + f.body + '\n```\n');
    }, t('modal.embedPlaceholder')).open();
  }

  // The selectable presets — built-ins then the user's own — as { key, label, template },
  // where key is the value the settings dropdown stores ('u:<i>' for a user editor).
  editorPresets() {
    const out = [
      { key: 'file', label: t('set.preset.file'), template: PRESETS.file, builtin: true },
      { key: 'vscode', label: t('set.preset.vscode'), template: PRESETS.vscode, builtin: true },
      { key: 'jetbrains', label: t('set.preset.jetbrains'), template: PRESETS.jetbrains, builtin: true },
      { key: 'github', label: t('set.preset.github'), template: PRESETS.github, builtin: true },
      { key: 'gitlab', label: t('set.preset.gitlab'), template: PRESETS.gitlab, builtin: true },
    ];
    (this.settings.editors || []).forEach((e, i) =>
      out.push({ key: 'u:' + i, label: e.name || `Editor ${i + 1}`, template: e.template, builtin: false }));
    return out;
  }

  // Presets offered in the pickers: the visible ones (hiding everything falls back to all),
  // most-recently-used first. Custom editors are always shown.
  visiblePresets() {
    const hidden = new Set(this.settings.hiddenPresets || []);
    const all = this.editorPresets();
    const shown = all.filter((p) => !hidden.has(p.key));
    const mru = this.settings.recentPresets || [];
    const rank = (p) => { const i = mru.indexOf(p.key); return i === -1 ? Infinity : i; };
    return (shown.length ? shown : all)
      .map((p, i) => ({ p, i }))
      .sort((a, b) => (rank(a.p) - rank(b.p)) || (a.i - b.i))
      .map((x) => x.p);
  }

  recordRecentPreset(key) {
    const mru = (this.settings.recentPresets || []).filter((k) => k !== key);
    mru.unshift(key);
    this.settings.recentPresets = mru.slice(0, 8);
    this.saveSettings();
  }

  // Runs once: GitHub/GitLab ship hidden and unhide only if the code root's remote is on
  // that host, so you don't scroll past a permalink preset for a service you don't use.
  initPresetVisibility() {
    if (this.settings.presetsInitialized) return;
    this.settings.presetsInitialized = true;
    const git = resolveGitDir(this.codeRoot());
    const host = git ? (git.remote.match(/^https:\/\/([^/]+)/) || [])[1] || '' : '';
    const hidden = new Set(this.settings.hiddenPresets || []);
    if (/github/i.test(host)) hidden.delete('github');
    if (/gitlab/i.test(host)) hidden.delete('gitlab');
    this.settings.hiddenPresets = [...hidden];
    this.saveSettings();
  }

  updateStatusBar() {
    const el = this.editorStatusEl;
    if (!el) return;
    if (!this.settings.showStatusBar) { el.hide(); return; }
    const p = this.editorPresets().find((x) => x.template === this.settings.uriTemplate);
    const name = this.settings.askOnInsert ? t('set.preset.ask') : (p ? p.label : this.settings.uriTemplate);
    el.show();
    el.setText(t('status.editor', { name }));
  }

  usesProduct(template) {
    return PRODUCT_PLACEHOLDER.test(template || '');
  }

  applyProduct(template, code) {
    return template.replace(/{(?:jetbrainsProduct|product)}/g, code);
  }

  productLabel(code) {
    if (code === 'ask') return t('set.preset.ask');
    const p = JETBRAINS_PRODUCTS.find(([key]) => key === code);
    return p ? p[1] : code;
  }

  // Pick a JetBrains IDE, then done(code). `allowAsk` adds an "Always ask" choice, so a
  // fixed preset can be told to prompt for the IDE on every insert.
  pickProduct(allowAsk, done) {
    const items = JETBRAINS_PRODUCTS.map(([key, label]) => ({ key, label }));
    if (allowAsk) items.unshift({ key: 'ask', label: t('set.preset.ask') });
    new PresetPickerModal(this.app, items, (p) => done(p.key), t('modal.productPlaceholder')).open();
  }

  // Pick a preset; one whose template has a product placeholder then picks the IDE. Calls
  // done(preset, code) — code is null without a product placeholder, else the IDE (or 'ask').
  pickPreset(items, placeholder, done, allowAsk) {
    new PresetPickerModal(this.app, items, (p) => {
      if (!this.usesProduct(p.template)) return done(p, null);
      this.pickProduct(allowAsk, (code) => done(p, code));
    }, placeholder).open();
  }

  // Always-ask mode picks the format (and IDE) per insert; a fixed preset still prompts for
  // the IDE when the JetBrains-IDE setting is "Always ask".
  withFormat(ask, run) {
    if (ask) {
      this.pickPreset(this.visiblePresets(), t('modal.formatPlaceholder'), (p, code) => {
        this.recordRecentPreset(p.key);
        run(code ? this.applyProduct(p.template, code) : p.template);
      }, false);
      return;
    }
    const tpl = this.settings.uriTemplate;
    if (this.usesProduct(tpl) && this.settings.jetbrainsProduct === 'ask') {
      this.pickProduct(false, (code) => run(this.applyProduct(tpl, code)));
      return;
    }
    run(undefined);
  }

  // Switch the default preset (or "Always ask") without opening settings; a product preset
  // also sets the JetBrains-IDE setting, which may itself be "Always ask".
  switchPreset() {
    const items = this.visiblePresets().concat({ key: 'ask', label: t('set.preset.ask') });
    this.pickPreset(items, t('modal.switchPlaceholder'), async (p, code) => {
      this.settings.askOnInsert = p.key === 'ask';
      if (p.key !== 'ask') {
        this.settings.uriTemplate = p.template;
        if (code) this.settings.jetbrainsProduct = code;
        this.recordRecentPreset(p.key);
      }
      await this.saveSettings();
      new Notice(t('notice.editorSet', { name: code ? this.productLabel(code) : p.label }));
    }, true);
  }

  // Resolve {root} to the absolute code root: a copied link is usually pasted outside
  // the vault (a browser, a terminal), where the portable {root} token wouldn't resolve.
  // Inserted links keep {root} for note portability.
  async activateIndexView() {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(INDEX_VIEW_TYPE)[0];
    if (!leaf) {
      leaf = workspace.getRightLeaf(false);
      if (!leaf) return;
      await leaf.setViewState({ type: INDEX_VIEW_TYPE, active: true });
    }
    workspace.revealLeaf(leaf);
  }

  applyRibbonIcon() {
    const want = this.settings.showRibbonIcon;
    if (want && !this.ribbonEl) {
      this.ribbonEl = this.addRibbonIcon('file-code', t('ribbon.tooltip'), () => this.activateIndexView());
    } else if (!want && this.ribbonEl) {
      this.ribbonEl.remove();
      this.ribbonEl = null;
    }
  }

  copyLink(e, template) {
    if (this.gitTemplateBlocked(e, template)) return;
    navigator.clipboard.writeText(this.fillRoot(this.buildLink(e, false, template)));
    new Notice(t('notice.copied'));
  }

  // fillRoot resolves the portable {root} token, since there's no note to render it.
  openEntry(e, template) {
    window.open(this.fillRoot(this.buildUri(e, template)));
  }

  // Entries matched by name, or by path tail so a selected "Foo/Bar.cs" resolves too.
  lookup(text) {
    const q = text.trim();
    if (!q) return [];
    const lc = q.toLowerCase();
    const norm = lc.split('\\').join('/');
    const out = [];
    for (const e of this.index) {
      const p = e.path.toLowerCase();
      if (e.name.toLowerCase() === lc || p === norm || p.endsWith('/' + norm)) out.push(e);
    }
    return out;
  }

  selectionOrWord(editor) {
    const sel = editor.getSelection();
    if (sel) return { text: sel, from: editor.getCursor('from'), to: editor.getCursor('to') };
    const cur = editor.getCursor();
    const line = editor.getLine(cur.line);
    const isWord = (ch) => ch && /[\w./\\-]/.test(ch);
    let s = cur.ch, en = cur.ch;
    while (s > 0 && isWord(line[s - 1])) s--;
    while (en < line.length && isWord(line[en])) en++;
    const text = line.slice(s, en);
    return text ? { text, from: { line: cur.line, ch: s }, to: { line: cur.line, ch: en } } : null;
  }

  // The selection/word to act on, or null when it makes no sense there. Never inside an
  // existing link (both actions). For `write` (convert-to-link) also never inside code or
  // frontmatter, where inserting a link would corrupt the sample; opening code from there
  // is harmless, so read-only actions are allowed.
  selectionTarget(editor, write) {
    const target = this.selectionOrWord(editor);
    if (!target) return null;
    const text = editor.getValue();
    const off = editor.posToOffset(target.from);
    if (inLink(text, off)) return null;
    if (write && inCode(text, off)) return null;
    return target;
  }

  // The markdown link spanning the editor cursor, as { name, target, line, from, to }
  // (character offsets within the line), or null. Right-click puts the cursor on the
  // click, so this reads the link that was clicked.
  codeLinkAtCursor(editor) {
    const cur = editor.getCursor();
    const line = editor.getLine(cur.line);
    const re = linkRegex();
    let m;
    while ((m = re.exec(line))) {
      if (cur.ch >= m.index && cur.ch <= m.index + m[0].length) {
        return { name: m[1], target: m[2], line: cur.line, from: m.index, to: m.index + m[0].length };
      }
    }
    return null;
  }

  fixLinkAtCursor(editor, link) {
    const target = this.actualizedTarget(link.target);
    if (target == null) { new Notice(t('notice.linksUpdated', { n: 0 })); return; }
    editor.replaceRange('[' + link.name + '](' + target + ')', { line: link.line, ch: link.from }, { line: link.line, ch: link.to });
    new Notice(t('notice.linksUpdated', { n: 1 }));
  }

  // Whether a markdown link is one of ours rather than a wiki or web link: its url points at
  // an indexed file, or it carries one of our bindings. A moved file points nowhere indexed
  // but is still ours; a binding only uses our tokens, so it won't match a reader's tooltip.
  isCodeLink(target) {
    const { url, title } = splitTarget(target);
    return !!url && (!!parseBinding(title) || !!this.targetIndexedFile(this.decodeTarget(url)));
  }

  // A link's file and stored line as { rel, line, text }, or null when it doesn't point
  // into an indexed file or the line is past its end. `text` is that line's contents —
  // what a line binding hashes.
  linkSite(target) {
    const { url } = splitTarget(target);
    const m = url && LINE_RE.exec(url);
    if (!m) return null;
    const rel = this.targetIndexedFile(this.decodeTarget(url));
    const line = parseInt(m[1], 10);
    const text = rel && this.lineTextAt(rel, line);
    return text == null ? null : { rel, line, text };
  }

  // One line's text straight from disk, or null when the file or the line isn't there.
  lineTextAt(rel, line) {
    const abs = this.codePath(rel);
    if (!abs) return null;
    let text;
    try { text = fs.readFileSync(abs, 'utf8'); } catch { return null; }
    const lines = text.split('\n');
    return line >= 1 && line <= lines.length ? lines[line - 1] : null;
  }

  // Where a ```code-link block's window has drifted, for the preview and the rewrite:
  // { state:'stale', path, from, to, out } with the body brought up to date, or
  // { state:'broken', path } when the binding is lost, or null when there's nothing to
  // judge or it's still current. Only the numbers move: the path is written the way the
  // reader wrote it (a tail like "http-client.ts" resolves fine), and a range keeps length.
  embedDrift(body) {
    const spec = parseSpec(body.join('\n'));
    const b = parseBinding(spec.bind);
    if (!b || spec.lines) return null;
    const pr = splitPathRange(spec.target);
    if (!pr) return null;
    const rel = resolvePath(this, pr.path);
    const d = this.bindState(rel, b, pr.from);
    if (!d) return null;
    // Broken only for a file the index knows; an unindexed path stays silent, the same way
    // a link does, rather than claiming code is gone when we simply never scanned it.
    if (d.state === 'broken') return this.fileCache.has(rel) ? { state: 'broken', path: pr.path } : null;
    const moved = pr.path + ':' + d.line + (pr.single ? '' : '-' + (pr.to + d.line - pr.from));
    const out = body.map((l) => (l.trim() === spec.target ? l.replace(spec.target, moved) : l));
    return { state: 'stale', path: pr.path, from: pr.from, to: d.line, out };
  }

  // What sits on a spot's line: a declaration, or the file's own entry at the top of the
  // file. The file entry counts — `sym:Player` is satisfied by Player.cs as much as by
  // class Player, so refusing to offer that pin would make the menu disagree with the marks.
  declAtSite(site) {
    const here = this.entriesIn(site.rel).filter((e) => e.line === site.line);
    return here.find((e) => e.kind !== 'file') || here[0];
  }

  // What one pin would do: the title it'd produce and the value it pins to, for the menu
  // to show. Anchors add up rather than replace, so pinning symbol then kind narrows the
  // same spot. Null when there's nothing to pin to, or when it would change nothing.
  pinOption(site, current, anchor) {
    const f = site && this.pinnable(anchor);
    const got = f && f.pinFrom(site);
    if (!got) return null;
    const next = Object.assign({}, parseBinding(current));
    next[ANCHORS[anchor]] = got.store;
    const title = formatBinding(next);
    return title === (current || '') ? null : { title, value: got.show, site };
  }

  linkPinOption(link, anchor) {
    return this.pinOption(this.linkSite(link.target), splitTarget(link.target).title, anchor);
  }

  // A binding title for a bulk pin over `site`, from the chosen anchors. They intersect,
  // so symbol + line pins to the exact declaration and won't repin to a same-named one.
  // Null when an anchor can't be met: no declaration for sym/kind, or a blank line for
  // line — a blank line hashes to nothing the index keeps, so that pin is broken at birth.
  buildPinTitle(site, anchors) {
    if (!site) return null;
    const b = {};
    for (const f of this.facets()) {
      if (!f.pinFrom || !anchors[f.anchor]) continue;
      const got = f.pinFrom(site);
      if (!got) return null;
      b[ANCHORS[f.anchor]] = got.store;
    }
    return Object.keys(b).length ? formatBinding(b) : null;
  }

  // The spot a ```code-link block's window is frozen at — the same shape linkSite gives,
  // so an embed pins through exactly the code a link does.
  embedSite(spec) {
    const pr = splitPathRange(spec.target);
    if (!pr || spec.lines) return null;
    const rel = resolvePath(this, pr.path);
    const text = this.lineTextAt(rel, pr.from);
    return text == null ? null : { rel, line: pr.from, text };
  }

  pinLink(editor, link, anchor) {
    const p = this.linkPinOption(link, anchor);
    if (!p) { new Notice(t('notice.cantBind')); return; }
    this.retitleLink(editor, link, p.title);
    new Notice(t('notice.bound', { line: p.site.line }));
  }

  // Drop a link's binding. Nothing tracks it, nothing marks it, nothing rewrites it — it
  // goes back to being an ordinary markdown link that happens to point at code.
  unbindLink(editor, link) {
    this.retitleLink(editor, link, '');
    new Notice(t('notice.unbound'));
  }

  linkAtCursorBound(link) {
    return !!parseBinding(splitTarget(link.target).title);
  }

  retitleLink(editor, link, title) {
    const { url } = splitTarget(link.target);
    const out = '[' + link.name + '](' + withTitle(url, title) + ')';
    editor.replaceRange(out, { line: link.line, ch: link.from }, { line: link.line, ch: link.to });
  }

  // One of the two selection verbs. The builder decides whether it ends up under the verb
  // or on its own; the wording follows, since inside the submenu the verb is already named.
  selectionItem(menu, kind, icon, run) {
    menu.tagged(kind, {}, (item, grouped) => item
      .setTitle(t('menu.' + kind + (grouped ? '.item' : '.solo')))
      .setIcon(icon)
      .onClick(run));
  }

  // Whether the link under the cursor is ours to act on. Recognising it isn't enough: the
  // reference linker recognises a file both indexes cover just as readily, and two Copy and
  // two Unpin items on one link tell the reader nothing about which is which.
  ownsLinkAtCursor(link) {
    if (!this.isCodeLink(link.target)) return false;
    const provider = this.api && this.api.linker;
    if (!provider) return true;
    return ownsLink(this.app, provider, link.target);
  }

  // The pins, in a submenu: they're a set, and they'd crowd the menu otherwise. Each is
  // labelled with what it would pin to — "symbol" and "kind" mean nothing until you see
  // Player and class. menuSection handles the older builds where submenus don't exist.
  addPinItems(menu, option, run) {
    const opts = ['sym', 'kind', 'line'].map((a) => [a, option(a)]).filter(([, o]) => o);
    if (!opts.length) return;
    const group = menuSection(menu, t('menu.pin'), true);
    for (const [a, o] of opts) {
      group.addItem((i) => i.setTitle(t('menu.pin.' + a, { value: o.value })).setIcon('pin').onClick(() => run(a)));
    }
  }

  // Insert a link to a chosen line of a chosen file — for pointing at something the index
  // has no name for. Like any insert it leaves the link unbound; pin it to track it.
  insertLineLink(editor, template) {
    this.pickEntry((e) => new LinePromptModal(this.app, e.line || 1, (line) => {
      // A line was asked for, so the entry has one even when it's the file itself.
      const at = Object.assign({}, e, { line, kind: e.kind === 'file' ? 'line' : e.kind });
      const link = '[' + e.name + ':' + line + '](' + this.buildUri(at, template) + ')';
      const inTable = inTableCell(editor.getValue(), editor.posToOffset(editor.getCursor('from')));
      editor.replaceSelection(inTable ? link.replace(/\|/g, '\\|') : link);
    }).open());
  }

  // Copy the clicked link's own target ({root} filled in), keeping the scheme it was
  // saved with — unlike copyLink, which builds a fresh link from the default preset.
  copyLinkAtCursor(link) {
    // The url alone — the binding title is ours, and has no business on someone's clipboard.
    navigator.clipboard.writeText(this.fillRoot(splitTarget(link.target).url));
    new Notice(t('notice.copied'));
  }

  // Run the selected (or under-cursor) token through the index: a single match runs
  // `action`, several open the picker, none notifies. `write` gates the protected-range
  // check (convert may not run in code; open may).
  resolveSelection(editor, action, write) {
    const target = this.selectionTarget(editor, write);
    if (!target) { new Notice(t('notice.noSelection')); return; }
    const matches = this.lookup(target.text);
    if (!matches.length) { new Notice(t('notice.noMatch', { query: target.text })); return; }
    const run = (e) => action(e, target);
    if (matches.length === 1) run(matches[0]);
    else this.pickEntry(run, target.text);
  }

  convertSelection(editor) {
    this.resolveSelection(editor, (e, target) => this.withFormat(this.settings.askOnInsert, (template) => {
      const inTable = inTableCell(editor.getValue(), editor.posToOffset(target.from));
      editor.replaceRange(this.buildLink(e, inTable, template), target.from, target.to);
    }), true);
  }

  openSelection(editor) {
    this.resolveSelection(editor, (e) => this.withFormat(this.settings.askOnInsert, (template) => this.openEntry(e, template)), false);
  }

  // Folders to scan, relative to the code root; empty means the whole code root.
  scanFolders() {
    const roots = splitLines(this.settings.scanRoots);
    return roots.length ? roots : ['.'];
  }

  scanRootStatus() {
    const root = this.codeRoot();
    return this.scanFolders().map((rel) => ({
      rel,
      exists: !!root && fs.existsSync(nodePath.join(root, rel)),
    }));
  }

  async saveSettings() {
    await this.saveData(this.settings);
    this.updateStatusBar();
  }
}

Object.assign(CodeLinkerPlugin.prototype, api, indexEvents);
Object.assign(CodeLinkerPlugin.prototype, actualize.methods);

module.exports = CodeLinkerPlugin;
