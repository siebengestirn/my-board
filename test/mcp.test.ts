import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';

/**
 * Smoke test for scripts/mcp-server.mjs: speaks MCP JSON-RPC over stdio
 * against a throwaway vault folder with one seeded note.
 */
describe('my-board MCP server', () => {
  /** Starts an MCP server against `vault` with a small typed test client. */
  function startServer(vault: string, extraEnv: Record<string, string> = {}) {
    const env: Record<string, string | undefined> = {
      ...process.env,
      MY_BOARD_VAULT: vault,
      MY_BOARD_MCP_ALLOW_PRIVATE: undefined,
      MY_BOARD_MCP_ALLOW_LOCKED: undefined,
      MY_BOARD_MCP_ALLOW_WRITES: '1',
      ...extraEnv,
    };
    for (const key of Object.keys(env)) {
      if (env[key] === undefined) delete env[key];
    }
    const child = spawn(process.execPath, ['scripts/mcp-server.mjs'], {
      cwd: process.cwd(),
      env: env as NodeJS.ProcessEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const responses = new Map<number, any>();
    let buffer = '';
    let nextId = 0;
    child.stdout.setEncoding('utf-8');
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        const message = JSON.parse(line);
        if (message.id !== undefined && message.id !== null) responses.set(message.id, message);
      }
    });
    const waitFor = async (id: number): Promise<any> => {
      for (let i = 0; i < 100; i += 1) {
        if (responses.has(id)) return responses.get(id);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error(`timed out waiting for response ${id}`);
    };
    const callRaw = async (name: string, args: unknown): Promise<any> => {
      const id = ++nextId;
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })}\n`,
      );
      return waitFor(id);
    };
    const call = async (name: string, args: unknown): Promise<any> => {
      const response = await callRaw(name, args);
      assert.ok(
        !response.result.isError,
        `tool ${name} failed: ${response.result.content?.[0]?.text}`,
      );
      return JSON.parse(response.result.content[0].text);
    };
    const initialize = async (): Promise<any> => {
      const id = ++nextId;
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', id, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '0' } } })}\n`,
      );
      return waitFor(id);
    };
    const listTools = async (): Promise<any> => {
      const id = ++nextId;
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/list', params: {} })}\n`,
      );
      return waitFor(id);
    };
    const close = (): void => {
      child.stdin.end();
      child.kill();
    };
    return { callRaw, call, initialize, listTools, close };
  }

  test('initialize, tools/list, and note CRUD over stdio', async () => {
    const vault = mkdtempSync(join(tmpdir(), 'my-board-mcp-'));
    const notesDir = join(vault, 'My Board');
    mkdirSync(notesDir, { recursive: true });
    writeFileSync(
      join(notesDir, 'Seeded (abc12345).md'),
      [
        '---',
        'my-board: 1',
        'id: "seed-1"',
        'title: "Seeded note"',
        'created: 1700000000000',
        'updated: 1700000001000',
        'color: mint',
        'pinned: true',
        'archived: false',
        'trashed: false',
        'labels:',
        '  - "Work"',
        'checklist:',
        '  - id: "c1"',
        '    text: "first task"',
        '    checked: true',
        '    indent: 0',
        'attachments:',
        'reminderRepeat: "none"',
        'sortOrder: -1700000001000',
        '---',
        '',
        'Hello from the seeded note body.',
        '',
      ].join('\n'),
      'utf-8',
    );

    const child = spawn(process.execPath, ['scripts/mcp-server.mjs'], {
      cwd: process.cwd(),
      env: { ...process.env, MY_BOARD_VAULT: vault, MY_BOARD_MCP_ALLOW_WRITES: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const responses = new Map<number, any>();
    let buffer = '';
    child.stdout.setEncoding('utf-8');
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        const message = JSON.parse(line);
        if (message.id !== undefined && message.id !== null) responses.set(message.id, message);
      }
    });
    const send = (message: unknown) => child.stdin.write(`${JSON.stringify(message)}\n`);
    const waitFor = async (id: number): Promise<any> => {
      for (let i = 0; i < 100; i += 1) {
        if (responses.has(id)) return responses.get(id);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error(`timed out waiting for response ${id}`);
    };

    try {
      send({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'test', version: '0' },
        },
      });
      const init = await waitFor(1);
      assert.equal(init.result.serverInfo.name, 'my-board-mcp');

      send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
      const tools = await waitFor(2);
      const names = tools.result.tools.map((tool: any) => tool.name);
      assert.ok(
        names.includes('list_notes') &&
          names.includes('create_note') &&
          names.includes('search_notes'),
      );

      const call = async (id: number, name: string, args: unknown): Promise<any> => {
        send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
        const response = await waitFor(id);
        assert.ok(
          !response.result.isError,
          `tool ${name} failed: ${response.result.content?.[0]?.text}`,
        );
        return JSON.parse(response.result.content[0].text);
      };

      const listed = await call(3, 'list_notes', {});
      assert.equal(listed.length, 1);
      assert.equal(listed[0].title, 'Seeded note');
      assert.equal(listed[0].checklist[0].text, 'first task');

      const created = await call(4, 'create_note', {
        title: 'MCP created',
        text: 'made via MCP',
        labels: ['Work'],
        checklist: [{ text: 'do thing', checked: false }],
      });
      assert.ok(created.id);
      assert.ok(existsSync(join(vault, created.path)));

      const found = await call(5, 'search_notes', { query: 'seeded' });
      assert.equal(found[0].id, 'seed-1');

      const readBack = await call(6, 'read_note', { id: created.id });
      assert.equal(readBack.text, 'made via MCP');

      const trashed = await call(7, 'trash_note', { id: created.id });
      assert.equal(trashed.trashed, true);
      const raw = readFileSync(join(vault, trashed.path), 'utf-8');
      assert.match(raw, /trashed: true/);

      const labels = await call(8, 'list_labels', {});
      assert.deepEqual(labels, [{ name: 'Work', count: 1 }]);
    } finally {
      child.stdin.end();
      child.kill();
    }
  });

  test('preserves all metadata, snapshots history, and enforces private/locked policy', async () => {
    const vault = mkdtempSync(join(tmpdir(), 'my-board-mcp-rich-'));
    const notesDir = join(vault, 'My Board');
    mkdirSync(notesDir, { recursive: true });
    const richPath = join(notesDir, 'Rich (rich1234).md');
    writeFileSync(
      richPath,
      [
        '---',
        'my-board: 1',
        'id: "rich-1"',
        'title: "Rich note"',
        'created: 1700000000000',
        'updated: 1700000001000',
        'color: sand',
        'pinned: false',
        'archived: false',
        'trashed: false',
        'labels:',
        '  - "Work"',
        'checklist:',
        '  - id: "c1"',
        '    text: "task"',
        '    checked: false',
        '    indent: 0',
        'attachments:',
        'reminderRepeat: "none"',
        'sortOrder: -1700000001000',
        'status: doing',
        'priority: 2',
        'locked: true',
        'privateNote: true',
        'customProp: "keep-me"',
        'tags:',
        '  - travel',
        '  - 2026',
        'nestedCustom:',
        '  inner: value',
        '  count: 7',
        '---',
        '',
        'Rich body uniquezebra.',
        '',
      ].join('\n'),
      'utf-8',
    );

    const start = (extraEnv: Record<string, string>) => {
      const env: Record<string, string | undefined> = {
        ...process.env,
        MY_BOARD_VAULT: vault,
        MY_BOARD_MCP_ALLOW_PRIVATE: undefined,
        MY_BOARD_MCP_ALLOW_LOCKED: undefined,
        MY_BOARD_MCP_ALLOW_WRITES: '1',
        ...extraEnv,
      };
      for (const key of Object.keys(env)) {
        if (env[key] === undefined) delete env[key];
      }
      const child = spawn(process.execPath, ['scripts/mcp-server.mjs'], {
        cwd: process.cwd(),
        env: env as NodeJS.ProcessEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const responses = new Map();
      let buffer = '';
      let nextId = 0;
      child.stdout.setEncoding('utf-8');
      child.stdout.on('data', (chunk) => {
        buffer += chunk;
        let newline;
        while ((newline = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (!line) continue;
          const message = JSON.parse(line);
          if (message.id !== undefined && message.id !== null) responses.set(message.id, message);
        }
      });
      const waitFor = async (id: number) => {
        for (let i = 0; i < 100; i += 1) {
          if (responses.has(id)) return responses.get(id);
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        throw new Error(`timed out waiting for response ${id}`);
      };
      const callRaw = async (name: string, args: unknown) => {
        const id = ++nextId;
        child.stdin.write(
          `${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })}\n`,
        );
        return waitFor(id);
      };
      const call = async (name: string, args: unknown) => {
        const response = await callRaw(name, args);
        assert.ok(
          !response.result.isError,
          `tool ${name} failed: ${response.result.content?.[0]?.text}`,
        );
        return JSON.parse(response.result.content[0].text);
      };
      const close = (): void => {
        child.stdin.end();
        child.kill();
      };
      return { callRaw, call, close };
    };

    // Default policy: the private note is invisible to MCP.
    const strict = start({});
    try {
      const denied = await strict.callRaw('read_note', { id: 'rich-1' });
      assert.ok(denied.result.isError, 'private note must not be readable by default');
      const listed = await strict.call('list_notes', {});
      assert.equal(listed.length, 0);
      const searched = await strict.call('search_notes', { query: 'uniquezebra' });
      assert.equal(searched.length, 0);
    } finally {
      strict.close();
    }

    // Private allowed, locked not: readable, but mutations refuse.
    const privateOnly = start({ MY_BOARD_MCP_ALLOW_PRIVATE: '1' });
    try {
      const read = await privateOnly.call('read_note', { id: 'rich-1' });
      assert.equal(read.privateNote, true);
      assert.equal(read.locked, true);
      assert.equal(read.status, 'doing');
      assert.equal(read.priority, 2);
      assert.equal(read.extraFrontmatter.customProp, 'keep-me');
      assert.deepEqual(read.extraFrontmatter.tags, ['travel', 2026]);
      assert.deepEqual(read.extraFrontmatter.nestedCustom, { inner: 'value', count: 7 });
      const refused = await privateOnly.callRaw('update_note', {
        id: 'rich-1',
        title: 'Should not stick',
      });
      assert.ok(refused.result.isError, 'locked note update must be refused');
      assert.match(refused.result.content[0].text, /locked/);
    } finally {
      privateOnly.close();
    }

    // Fully opted in: update + trash preserve every property verbatim and
    // snapshot the previous contents into History.
    const open = start({ MY_BOARD_MCP_ALLOW_PRIVATE: '1', MY_BOARD_MCP_ALLOW_LOCKED: '1' });
    try {
      const updated = await open.call('update_note', {
        id: 'rich-1',
        title: 'Rich renamed',
      });
      assert.equal(updated.title, 'Rich renamed');
      const rawAfterUpdate = readFileSync(richPath, 'utf-8');
      for (const line of [
        'locked: true',
        'privateNote: true',
        'status: doing',
        'priority: 2',
        'customProp: "keep-me"',
        'nestedCustom:',
        '  inner: value',
        '  count: 7',
      ]) {
        assert.ok(rawAfterUpdate.includes(line), `preserved line missing: ${line}`);
      }
      assert.match(rawAfterUpdate, /title: "Rich renamed"/);
      const historyDir = join(vault, 'My Board History', 'rich-1');
      const snapshots = readdirSync(historyDir);
      assert.equal(snapshots.length, 1);
      assert.match(readFileSync(join(historyDir, snapshots[0]), 'utf-8'), /title: "Rich note"/);

      const trashed = await open.call('trash_note', { id: 'rich-1' });
      assert.equal(trashed.trashed, true);
      const rawAfterTrash = readFileSync(richPath, 'utf-8');
      assert.match(rawAfterTrash, /trashed: true/);
      assert.ok(rawAfterTrash.includes('customProp: "keep-me"'));
      assert.ok(rawAfterTrash.includes('status: doing'));
      assert.ok(rawAfterTrash.includes('locked: true'));
      assert.equal(readdirSync(historyDir).length, 2, 'trash also snapshots the prior version');
    } finally {
      open.close();
    }
  });

  test('preserves dotted, spaced, quoted, and Unicode YAML keys on every update', async () => {
    const vault = mkdtempSync(join(tmpdir(), 'my-board-mcp-keys-'));
    const notesDir = join(vault, 'My Board');
    mkdirSync(notesDir, { recursive: true });
    const notePath = join(notesDir, 'Keys (keys1234).md');
    const seed = [
      '---',
      'my-board: 1',
      'id: "keys-1"',
      'title: "Before"',
      'custom.key: "KEEP-DOT"',
      'my custom key: KEEP-SPACE',
      '"quoted.key": KEEP-QUOTED',
      "'дата': KEEP-UNICODE",
      'path/to/key: KEEP-SLASH',
      'a:b: KEEP-COLON',
      '123numeric: KEEP-NUMERIC',
      'created: 1700000000000',
      'updated: 1700000001000',
      'color: mint',
      'pinned: false',
      'archived: false',
      'trashed: false',
      'labels:',
      '  - "Work"',
      'checklist:',
      'attachments:',
      'reminderRepeat: "none"',
      'sortOrder: -1700000001000',
      '---',
      '',
      'Keys body.',
      '',
    ].join('\n');
    const keepLines = [
      'custom.key: "KEEP-DOT"',
      'my custom key: KEEP-SPACE',
      '"quoted.key": KEEP-QUOTED',
      "'дата': KEEP-UNICODE",
      'path/to/key: KEEP-SLASH',
      'a:b: KEEP-COLON',
      '123numeric: KEEP-NUMERIC',
    ];

    writeFileSync(notePath, seed, 'utf-8');
    const server = startServer(vault);
    try {
      const init = await server.initialize();
      const manifest = JSON.parse(
        readFileSync(new URL('../manifest.json', import.meta.url), 'utf-8'),
      );
      assert.equal(
        init.result.serverInfo.version,
        manifest.version,
        'MCP server reports the shipped manifest version',
      );

      const read = await server.call('read_note', { id: 'keys-1' });
      assert.equal(read.extraFrontmatter['custom.key'], 'KEEP-DOT');
      assert.equal(read.extraFrontmatter['my custom key'], 'KEEP-SPACE');
      assert.equal(read.extraFrontmatter['quoted.key'], 'KEEP-QUOTED');
      assert.equal(read.extraFrontmatter['дата'], 'KEEP-UNICODE');
      assert.equal(read.extraFrontmatter['a:b'], 'KEEP-COLON');

      const updates: Array<Record<string, unknown>> = [
        { title: 'After title' },
        { color: 'coral' },
        { pinned: true },
        { archived: true },
        { labels: ['Work', 'Renamed'] },
        { status: 'doing' },
        { priority: 3 },
      ];
      for (const args of updates) {
        writeFileSync(notePath, seed, 'utf-8');
        await server.call('update_note', { id: 'keys-1', ...args });
        const raw = readFileSync(notePath, 'utf-8');
        for (const line of keepLines) {
          assert.ok(raw.includes(line), `update ${JSON.stringify(args)} dropped: ${line}`);
        }
      }
    } finally {
      server.close();
    }
  });

  test('a failed history snapshot aborts update and trash, leaving the file untouched', async () => {
    const vault = mkdtempSync(join(tmpdir(), 'my-board-mcp-histfail-'));
    const notesDir = join(vault, 'My Board');
    mkdirSync(notesDir, { recursive: true });
    const notePath = join(notesDir, 'Guarded (guard123).md');
    const seed = [
      '---',
      'my-board: 1',
      'id: "guard-1"',
      'title: "Guarded note"',
      'created: 1700000000000',
      'updated: 1700000001000',
      'color: default',
      'pinned: false',
      'archived: false',
      'trashed: false',
      'labels:',
      'checklist:',
      'attachments:',
      'reminderRepeat: "none"',
      'sortOrder: -1700000001000',
      '---',
      '',
      'Guarded body.',
      '',
    ].join('\n');
    writeFileSync(notePath, seed, 'utf-8');
    // History destination is a regular file, so snapshot creation must fail.
    writeFileSync(join(vault, 'My Board History'), 'not a directory', 'utf-8');

    const server = startServer(vault);
    try {
      const update = await server.callRaw('update_note', { id: 'guard-1', title: 'Nope' });
      assert.ok(update.result.isError, 'update must be refused when the snapshot fails');
      assert.match(
        update.result.content[0].text,
        /snapshot|History|ENOTDIR|EEXIST|not a directory/i,
      );
      assert.equal(
        readFileSync(notePath, 'utf-8'),
        seed,
        'note file byte-identical after refused update',
      );

      const trash = await server.callRaw('trash_note', { id: 'guard-1' });
      assert.ok(trash.result.isError, 'trash must be refused when the snapshot fails');
      assert.equal(
        readFileSync(notePath, 'utf-8'),
        seed,
        'note file byte-identical after refused trash',
      );
    } finally {
      server.close();
    }
  });

  test('trash mirrors the plugin lifecycle for archived and private notes', async () => {
    const vault = mkdtempSync(join(tmpdir(), 'my-board-mcp-trash-'));
    const notesDir = join(vault, 'My Board');
    mkdirSync(notesDir, { recursive: true });
    const seedNote = (file: string, id: string, title: string, extraLines: string[]) =>
      writeFileSync(
        join(notesDir, file),
        [
          '---',
          'my-board: 1',
          `id: "${id}"`,
          `title: "${title}"`,
          'created: 1700000000000',
          'updated: 1700000001000',
          'color: default',
          'pinned: false',
          ...extraLines,
          'trashed: false',
          'checklist:',
          'attachments:',
          'reminderRepeat: "none"',
          'sortOrder: -1700000001000',
          '---',
          '',
          `${title} body.`,
          '',
        ].join('\n'),
        'utf-8',
      );
    seedNote('Archived private (arch1234).md', 'arch-1', 'Archived private', [
      'archived: true',
      'privateNote: true',
      'labels:',
      '  - "Private"',
      '  - "Work"',
    ]);
    seedNote('Active plain (act12345).md', 'act-1', 'Active plain', [
      'archived: false',
      'labels:',
      '  - "Work"',
    ]);

    const server = startServer(vault, { MY_BOARD_MCP_ALLOW_PRIVATE: '1' });
    try {
      const trashedArchived = await server.call('trash_note', { id: 'arch-1' });
      assert.equal(trashedArchived.trashed, true);
      assert.equal(trashedArchived.trashedFromArchived, true);
      assert.equal(trashedArchived.privateNote, false);
      assert.deepEqual(trashedArchived.labels, ['Work']);
      const rawArchived = readFileSync(join(notesDir, 'Archived private (arch1234).md'), 'utf-8');
      assert.match(rawArchived, /trashedFromArchived: true/);
      assert.ok(!rawArchived.includes('privateNote: true'), 'private flag cleared on trash');
      assert.ok(!/\n\s*- "Private"/.test(rawArchived), 'Private tag removed on trash');
      assert.equal(
        readdirSync(join(vault, 'My Board History', 'arch-1')).length,
        1,
        'trash snapshot exists',
      );

      await server.call('trash_note', { id: 'act-1' });
      const rawActive = readFileSync(join(notesDir, 'Active plain (act12345).md'), 'utf-8');
      assert.match(rawActive, /trashed: true/);
      assert.ok(
        !rawActive.includes('trashedFromArchived'),
        'no archived origin for an active note',
      );
    } finally {
      server.close();
    }
  });

  test('empty notes are refused on create and update', async () => {
    const vault = mkdtempSync(join(tmpdir(), 'my-board-mcp-empty-'));
    const notesDir = join(vault, 'My Board');
    mkdirSync(notesDir, { recursive: true });
    const notePath = join(notesDir, 'Seeded (seed1234).md');
    const seed = [
      '---',
      'my-board: 1',
      'id: "seed-1"',
      'title: "Seeded"',
      'created: 1700000000000',
      'updated: 1700000001000',
      'color: default',
      'pinned: false',
      'archived: false',
      'trashed: false',
      'labels:',
      'checklist:',
      'attachments:',
      'reminderRepeat: "none"',
      'sortOrder: -1700000001000',
      '---',
      '',
      'Seeded body.',
      '',
    ].join('\n');
    writeFileSync(notePath, seed, 'utf-8');

    const server = startServer(vault);
    try {
      for (const args of [{ title: '', text: '' }, { title: '   ' }, { text: '  ' }]) {
        const created = await server.callRaw('create_note', args);
        assert.ok(created.result.isError, `empty create must be refused: ${JSON.stringify(args)}`);
        assert.match(created.result.content[0].text, /empty/);
      }
      assert.equal(readdirSync(notesDir).length, 1, 'refused creates wrote no files');

      const emptied = await server.callRaw('update_note', { id: 'seed-1', title: '', text: '' });
      assert.ok(emptied.result.isError, 'update to an empty note must be refused');
      assert.equal(
        readFileSync(notePath, 'utf-8'),
        seed,
        'refused empty update left the file untouched',
      );

      // A checklist-only note is not empty.
      const checklistOnly = await server.call('create_note', {
        title: '',
        text: '',
        checklist: [{ text: 'one thing', checked: false }],
      });
      assert.ok(checklistOnly.id);
    } finally {
      server.close();
    }
  });

  test('multiline flow collections and block scalars keep nested managed names untouched', async () => {
    const { parse: parseYaml } = await import('yaml');
    const vault = mkdtempSync(join(tmpdir(), 'my-board-mcp-flow-'));
    const notesDir = join(vault, 'My Board');
    mkdirSync(notesDir, { recursive: true });
    const notePath = join(notesDir, 'Flow (flow1234).md');
    const flowBlock = [
      'customFlow: {',
      'status: keep-status,',
      'priority: keep-priority,',
      'title: keep-title,',
      'updated: keep-updated,',
      'other: value',
      '}',
    ];
    const seed = [
      '---',
      'my-board: 1',
      'id: "flow-1"',
      'title: "Flow note"',
      ...flowBlock,
      'braceQuoted: "{[not-a-flow"',
      'blockNotes: |',
      '  status: not-a-status',
      '  title: not-a-title',
      'customList: [',
      '  status,',
      '  title',
      ']',
      'created: 1700000000000',
      'updated: 1700000001000',
      'color: mint',
      'pinned: false',
      'archived: false',
      'trashed: false',
      'labels:',
      '  - "Work"',
      'checklist:',
      'attachments:',
      'reminderRepeat: "none"',
      'sortOrder: -1700000001000',
      '---',
      '',
      'Flow body.',
      '',
    ].join('\n');
    writeFileSync(notePath, seed, 'utf-8');

    const parseFrontmatterOf = (raw: string): Record<string, any> => {
      const match = /^---\n([\s\S]*?)\n---\n/.exec(raw);
      assert.ok(match, 'frontmatter delimiters present');
      return parseYaml(match[1]) as Record<string, any>;
    };

    const server = startServer(vault);
    try {
      // The nested flow `status` must not be read as the note's status.
      const read = await server.call('read_note', { id: 'flow-1' });
      assert.equal(read.status, undefined);
      assert.equal(read.title, 'Flow note');

      const updates: Array<{ args: Record<string, unknown>; check: (parsed: any) => void }> = [
        { args: { status: 'doing' }, check: (p) => assert.equal(p.status, 'doing') },
        { args: { priority: 3 }, check: (p) => assert.equal(p.priority, 3) },
        {
          args: { title: 'Renamed flow note' },
          check: (p) => assert.equal(p.title, 'Renamed flow note'),
        },
        {
          args: { labels: ['Work', 'Extra'] },
          check: (p) => assert.deepEqual(p.labels, ['Work', 'Extra']),
        },
      ];
      for (const { args } of updates) {
        writeFileSync(notePath, seed, 'utf-8');
        await server.call('update_note', { id: 'flow-1', ...args });
        const raw = readFileSync(notePath, 'utf-8');
        // The whole custom flow mapping survives byte-for-byte, commas intact.
        assert.ok(
          raw.includes(flowBlock.join('\n')),
          `flow block preserved after ${JSON.stringify(args)}`,
        );
        assert.ok(raw.includes('braceQuoted: "{[not-a-flow"'), 'quoted braces preserved');
        assert.ok(raw.includes('  status: not-a-status'), 'block scalar content preserved');
      }

      // The same structure with validly indented flow lines must also parse
      // cleanly with a real YAML parser after each MCP update, with the nested
      // managed-name values untouched and every managed field verified.
      const indentedSeed = seed.replace(
        flowBlock.join('\n'),
        flowBlock.map((line, index) => (index === 0 ? line : `  ${line}`)).join('\n'),
      );
      for (const { args, check } of updates) {
        writeFileSync(notePath, indentedSeed, 'utf-8');
        await server.call('update_note', { id: 'flow-1', ...args });
        const parsed = parseFrontmatterOf(readFileSync(notePath, 'utf-8'));
        assert.deepEqual(parsed.customFlow, {
          status: 'keep-status',
          priority: 'keep-priority',
          title: 'keep-title',
          updated: 'keep-updated',
          other: 'value',
        });
        assert.deepEqual(parsed.customList, ['status', 'title']);
        assert.equal(parsed.blockNotes, 'status: not-a-status\ntitle: not-a-title\n');
        check(parsed);
      }
    } finally {
      server.close();
    }
  });

  test('read-only by default: write tools are unlisted and refused', async () => {
    const vault = mkdtempSync(join(tmpdir(), 'my-board-mcp-readonly-'));
    const notesDir = join(vault, 'My Board');
    mkdirSync(notesDir, { recursive: true });
    const notePath = join(notesDir, 'Seeded (seed1234).md');
    const seed = [
      '---',
      'my-board: 1',
      'id: "ro-1"',
      'title: "Read only"',
      'created: 1700000000000',
      'updated: 1700000001000',
      'color: default',
      'pinned: false',
      'archived: false',
      'trashed: false',
      'labels:',
      'checklist:',
      'attachments:',
      'reminderRepeat: "none"',
      'sortOrder: -1700000001000',
      '---',
      '',
      'Read only body.',
      '',
    ].join('\n');
    writeFileSync(notePath, seed, 'utf-8');

    const server = startServer(vault, { MY_BOARD_MCP_ALLOW_WRITES: '' });
    try {
      const tools = await server.listTools();
      const names = tools.result.tools.map((tool: any) => tool.name);
      assert.deepEqual(names.sort(), ['list_labels', 'list_notes', 'read_note', 'search_notes']);

      const read = await server.call('read_note', { id: 'ro-1' });
      assert.equal(read.title, 'Read only');

      for (const [tool, args] of [
        ['update_note', { id: 'ro-1', title: 'Nope' }],
        ['trash_note', { id: 'ro-1' }],
        ['create_note', { title: 'Nope', text: 'body' }],
      ] as Array<[string, Record<string, unknown>]>) {
        const refused = await server.callRaw(tool, args);
        assert.ok(refused.result.isError, `${tool} must be refused in read-only mode`);
        assert.match(refused.result.content[0].text, /read-only|ALLOW_WRITES/);
      }
      assert.equal(
        readFileSync(notePath, 'utf-8'),
        seed,
        'read-only refusals left the file untouched',
      );
      assert.equal(readdirSync(notesDir).length, 1, 'refused create wrote no file');
    } finally {
      server.close();
    }
  });

  test('duplicate note ids refuse mutation instead of picking a copy', async () => {
    const vault = mkdtempSync(join(tmpdir(), 'my-board-mcp-dup-'));
    const notesDir = join(vault, 'My Board');
    mkdirSync(notesDir, { recursive: true });
    const makeSeed = (title: string) =>
      [
        '---',
        'my-board: 1',
        'id: "dup-1"',
        `title: "${title}"`,
        'created: 1700000000000',
        'updated: 1700000001000',
        'color: default',
        'pinned: false',
        'archived: false',
        'trashed: false',
        'labels:',
        'checklist:',
        'attachments:',
        'reminderRepeat: "none"',
        'sortOrder: -1700000001000',
        '---',
        '',
        `${title} body.`,
        '',
      ].join('\n');
    const firstPath = join(notesDir, 'A first (dup12345).md');
    const secondPath = join(notesDir, 'B second (dup12345).md');
    writeFileSync(firstPath, makeSeed('First copy'), 'utf-8');
    writeFileSync(secondPath, makeSeed('Second copy'), 'utf-8');

    const server = startServer(vault);
    try {
      const refused = await server.callRaw('update_note', { id: 'dup-1', title: 'Winner' });
      assert.ok(refused.result.isError, 'ambiguous duplicate id must refuse mutation');
      assert.match(refused.result.content[0].text, /duplicate|share this id|conflict/);
      assert.equal(readFileSync(firstPath, 'utf-8'), makeSeed('First copy'));
      assert.equal(readFileSync(secondPath, 'utf-8'), makeSeed('Second copy'));

      const refusedTrash = await server.callRaw('trash_note', { id: 'dup-1' });
      assert.ok(refusedTrash.result.isError, 'trash of an ambiguous id must be refused');
    } finally {
      server.close();
    }
  });

  test('discovers and updates notes nested in subfolders', async () => {
    const vault = mkdtempSync(join(tmpdir(), 'my-board-mcp-nested-'));
    const nestedDir = join(vault, 'My Board', 'deep', 'deeper');
    mkdirSync(nestedDir, { recursive: true });
    const notePath = join(nestedDir, 'Nested (nested123).md');
    writeFileSync(
      notePath,
      [
        '---',
        'my-board: 1',
        'id: "nested-1"',
        'title: "Nested note"',
        'created: 1700000000000',
        'updated: 1700000001000',
        'color: default',
        'pinned: false',
        'archived: false',
        'trashed: false',
        'labels:',
        'checklist:',
        'attachments:',
        'reminderRepeat: "none"',
        'sortOrder: -1700000001000',
        '---',
        '',
        'Nested body.',
        '',
      ].join('\n'),
      'utf-8',
    );

    const server = startServer(vault);
    try {
      const read = await server.call('read_note', { id: 'nested-1' });
      assert.equal(read.title, 'Nested note');
      assert.equal(read.path, 'My Board/deep/deeper/Nested (nested123).md');
      const updated = await server.call('update_note', { id: 'nested-1', title: 'Nested renamed' });
      assert.equal(updated.title, 'Nested renamed');
      assert.match(readFileSync(notePath, 'utf-8'), /title: "Nested renamed"/);
    } finally {
      server.close();
    }
  });
});
