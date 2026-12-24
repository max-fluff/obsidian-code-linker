'use strict';

// Fully-qualified names for indexed declarations. A language opts in through an `fqn`
// entry in its definition: a `package` regex (group 1 is the package/namespace prefix),
// a `separator` and the declaration kinds (`containers`) that open a named scope. A member
// inside those scopes is `package.Outer.Inner.member`; languages without the config keep
// `fqn` undefined and the {fqn} template placeholder falls back to the plain symbol name.
//
// Declarations are still found by the language regexes; this only keeps track of which
// container bodies are open around them. Braces in comments and string/char literals
// must not move that scope, so the brace scanner skips them. It is deliberately a small
// line-oriented approximation of a lexer, not a compiler.

// Report the braces and parentheses on a line with their column, carrying block-comment
// and text-block state across lines.
function createBraceScanner() {
  let blockComment = false;
  let textBlock = false;
  return {
    inComment: () => blockComment || textBlock,
    scan(line) {
      const out = [];
      let i = 0;
      while (i < line.length) {
        if (blockComment) {
          const end = line.indexOf('*/', i);
          if (end === -1) break;
          blockComment = false;
          i = end + 2;
          continue;
        }
        if (textBlock) {
          const end = line.indexOf('"""', i);
          if (end === -1) break;
          textBlock = false;
          i = end + 3;
          continue;
        }
        const c = line[i];
        if (c === '/' && line[i + 1] === '/') break;
        if (c === '/' && line[i + 1] === '*') { blockComment = true; i += 2; continue; }
        if (c === '"' && line.startsWith('"""', i)) { textBlock = true; i += 3; continue; }
        if (c === '"' || c === "'") {
          const quote = c;
          i++;
          while (i < line.length) {
            if (line[i] === '\\') { i += 2; continue; }
            if (line[i] === quote) { i++; break; }
            i++;
          }
          continue;
        }
        if (c === '{' || c === '}' || c === '(' || c === ')') out.push({ pos: i, ch: c });
        i++;
      }
      return out;
    },
  };
}

function createFqnTracker(lang) {
  const cfg = lang && lang.fqn;
  if (!cfg) return null;
  const containers = cfg.containers;
  const separator = cfg.separator || '.';
  const braces = createBraceScanner();
  let pkg = '';
  let depth = 0;
  const scopes = []; // open container scopes: { name, depth }
  const pending = []; // container declarations waiting for their body brace: { name, after, parens }

  return {
    // Read a package/namespace prefix before the line's declarations are named.
    beginLine(line) {
      if (cfg.package && !braces.inComment()) {
        const m = cfg.package.exec(line);
        if (m && m[1]) pkg = m[1];
      }
    },
    fqnFor(name) {
      return [pkg, ...scopes.map((s) => s.name), name].filter(Boolean).join(separator);
    },
    atTopLevel() {
      return scopes.length === 0;
    },
    isContainer(kind) {
      return containers.has(kind);
    },
    // Advance the scope over one line. `decls` are the { kind, name, end } matches read
    // from it; `end` is the column just past the name, so a brace in an annotation before
    // the name is not mistaken for the container body. Nor is one inside the parentheses
    // after it: a record's components can carry annotations with braces of their own.
    endLine(line, decls) {
      const inComment = braces.inComment(); // prose like "class of things" opens no scope
      for (const p of pending) p.after = 0; // a body brace may open on a later line
      for (const d of decls) {
        if (!inComment && containers.has(d.kind)) pending.push({ name: d.name, after: d.end != null ? d.end : 0, parens: 0 });
      }
      if (pending.length > 1) pending.sort((a, b) => a.after - b.after);
      for (const ev of braces.scan(line)) {
        const next = pending.length && pending[0].after <= ev.pos ? pending[0] : null;
        if (ev.ch === '(') {
          if (next) next.parens++;
        } else if (ev.ch === ')') {
          if (next) next.parens--;
        } else if (ev.ch === '{') {
          depth++;
          if (next && next.parens === 0) scopes.push({ name: pending.shift().name, depth });
        } else {
          depth = Math.max(0, depth - 1);
          while (scopes.length && scopes[scopes.length - 1].depth > depth) scopes.pop();
        }
      }
    },
  };
}

module.exports = { createFqnTracker };
