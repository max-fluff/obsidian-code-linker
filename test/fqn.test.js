'use strict';

// The {fqn} URI placeholder: the Java indexer records package + enclosing types + the
// declaration name, and the placeholder falls back to the plain name when a language has
// no FQN support.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { describe, it, assert } = require('../src/shared/testing/harness');
const { fakeApp, installStubs } = require('../src/shared/testing/stubs');

installStubs();

const load = async () => {
  const Plugin = require(path.join(__dirname, '..', 'src', 'main.js'));
  const plugin = new Plugin(fakeApp, { version: '0.0.0', id: 'code-linker' });
  await plugin.onload();
  plugin.settings.uriTemplate = 'test://{fqn}';
  return plugin;
};

async function parseJava(plugin, source, file = 'Sample.java') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'code-linker-fqn-'));
  try {
    const abs = path.join(dir, file);
    fs.writeFileSync(abs, source);
    const base = file.replace(/\.[^.]+$/, '');
    const entries = [{ name: base, kind: 'file', lang: 'java', path: file, line: 1 }];
    const java = plugin.languages.find((l) => l.id === 'java');
    await plugin.parseLines(abs, [java], file, entries);
    return entries;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const entry = (entries, name) => entries.find((e) => e.name === name);

describe('fully-qualified names', () => {
  it('records package, enclosing class and method in the index entry', async () => {
    const plugin = await load();
    const entries = await parseJava(plugin, `package com.tengeer.springai.sessionmemory.controller;

public class SessionMemoryQuickStartController {
    public String getSession(String id) {
        return id;
    }
}
`, 'SessionMemoryQuickStartController.java');
    const method = entry(entries, 'getSession');
    assert.strictEqual(
      method.fqn,
      'com.tengeer.springai.sessionmemory.controller.SessionMemoryQuickStartController.getSession',
    );
    assert.strictEqual(
      entry(entries, 'SessionMemoryQuickStartController').fqn,
      'com.tengeer.springai.sessionmemory.controller.SessionMemoryQuickStartController',
    );
  });

  it('nests inner types and their members under the outer type', async () => {
    const plugin = await load();
    const entries = await parseJava(plugin, `package com.example.app;
public class Outer {
    public static class Inner {
        public void work() {}
    }
    public void root() {}
}
`);
    assert.strictEqual(entry(entries, 'work').fqn, 'com.example.app.Outer.Inner.work');
    assert.strictEqual(entry(entries, 'root').fqn, 'com.example.app.Outer.root');
  });

  it('ignores braces in annotations, comments and string literals', async () => {
    const plugin = await load();
    const entries = await parseJava(plugin, `package com.example.app;

@SuppressWarnings({"unchecked"})
public class First {
    /* a stray { in a comment */
    public String getSession() {
        return "{";
    }
}

class Second {
    void run() {}
}
`);
    assert.strictEqual(entry(entries, 'Second').fqn, 'com.example.app.Second');
    assert.strictEqual(entry(entries, 'run').fqn, 'com.example.app.Second.run');
    assert.strictEqual(entry(entries, 'getSession').fqn, 'com.example.app.First.getSession');
  });

  it('opens no scope for a declaration-like line in a comment or text block', async () => {
    const plugin = await load();
    const entries = await parseJava(plugin, `package com.example.app;
/*
  class of things
*/
public class First {
    String s = """
        class Fake {
        """;
    static class Inner {
        void run() {}
    }
}
`);
    assert.strictEqual(entry(entries, 'First').fqn, 'com.example.app.First');
    assert.strictEqual(entry(entries, 'run').fqn, 'com.example.app.First.Inner.run');
  });

  it('finds a record body past braces in its component annotations', async () => {
    const plugin = await load();
    const entries = await parseJava(plugin, `package com.example.app;
public record Point(
    @JsonAlias({"x", "left"}) int x,
    int y
) implements Shape {
    void move() {}
}
`);
    assert.strictEqual(entry(entries, 'move').fqn, 'com.example.app.Point.move');
  });

  it('gives the file entry its top-level type FQN, and fills {fqn} in a URI', async () => {
    const plugin = await load();
    const entries = await parseJava(plugin, `package com.tengeer.springai.sessionmemory.controller;

public class SessionMemoryQuickStartController {
    public String getSession(String id) {
        return id;
    }
}
`, 'SessionMemoryQuickStartController.java');
    assert.strictEqual(entry(entries, 'SessionMemoryQuickStartController').kind, 'file');
    assert.strictEqual(
      plugin.buildUri(entry(entries, 'getSession')),
      'test://com.tengeer.springai.sessionmemory.controller.SessionMemoryQuickStartController.getSession',
    );
  });

  it('falls back to the plain name for a language without FQN support', async () => {
    const plugin = await load();
    const uri = plugin.buildUri({ name: 'move', kind: 'def', lang: 'python', path: 'tools/move.py', line: 3 });
    assert.strictEqual(uri, 'test://move');
  });
});
