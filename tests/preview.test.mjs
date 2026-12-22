import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import vm from 'node:vm';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { get as httpGet, request as httpRequest } from 'node:http';
import {
  TranscriptReader,
  buildNormalizedView,
  getCliSettingsSummary,
  listArtifacts,
  listConversationTasks,
  listCustomAgents,
  normalizeToolArgs,
  scheduleLabelFromPrompt,
  shouldHideFromSessionList,
  unquoteToolArg,
} from '../server/transcript.mjs';
import {
  CustomPreviewStore,
  locateDroppedFileOnDisk,
  migrateLegacyDataDirIfNeeded,
  parseRawInput,
  stripAnsi,
} from '../server/custom-preview.mjs';
import { PreviewAuthManager } from '../server/auth.mjs';
import { appWindowLaunchArgs, classifyFile, headlessPdfArgs, hookPhaseIsRunning, isPopoutLaunchUrl, pdfPageParams, promoteIdleRunning, resolveListedSessionActive, resolveSafeFilePath, resolveWebPreviewFile, sanitizePdfFilename, sessionActivityUpdatedAt, startStandaloneServer, SseClient, SSE_MAX_BUFFERED_BYTES } from '../server/app.mjs';
import { collectSessionEdits, countScheduledItems, renderToolPanelHtml } from '../public/js/tools-view.js';
import { expandTableLineBreaks, formatMarkdownTable, mathPlaceholdersToSource, setIgnoreInlineCode, stripFontMarkup, tocFoldVisibility, tocItemHasChildren } from '../public/js/markdown.js';
import {
  buildPickerLaunch,
  cleanPickedPath,
  interpretPickerOutput,
  pickerCandidates,
  resolveNativeFilePicker,
  runNativeFilePicker,
} from '../server/file-picker.mjs';
import { createSidebarOrder, inheritSubagentProjectLabels, isIsolatedSubagentLocation, moveSidebarProject, noteSidebarRoster, sortGroupsBySidebarOrder } from '../public/js/sidebar-order.js';
import { SavedTurnStore } from '../server/saved-turns.mjs';
import {
  compareVersions,
  decideUpdate,
  runPluginUpdate,
  tagArchiveUrl,
} from '../server/plugin-update.mjs';
import { defaultHeuristicMeasureText, optimizeTableColumnWidths } from '../public/js/table-layout.js';
import { folderShowsUnread, nextConversationReadState } from '../public/js/read-state.js';
import {
  classifyHref,
  computeAdaptiveInlineMermaidSize,
  MERMAID_INLINE_MAX_HEIGHT,
  MERMAID_INLINE_MAX_UPSCALE,
  isCodeFilePath,
  isPreviewableFilePath,
  anchorProbe,
  escapeApproxTildes,
  locateAnchorProbe,
  normalizeAnchorText,
  outlineLeadLabel,
  renderMarkdownHtml,
} from '../public/js/markdown.js';
import { buildBtwSavedTurn, btwForkConversationId, formatPromptPlainText, formatResponsePlainText, formatTurnPlainText, isLongUserPrompt, pickLatestBtwKey, planInspectionGroups, transcriptSections } from '../public/js/transcript-view.js';
import { execFileSync } from 'node:child_process';

test('a /btw fork stays out of the session list but a subagent does not', () => {
  assert.equal(shouldHideFromSessionList({ isInternal: true }), true);
  assert.equal(shouldHideFromSessionList({
    isInternal: true,
    parentConversationId: '532533d2-618d-4b32-a69f-24f483d4beaa',
    agentName: 'research',
  }), false);
  assert.equal(shouldHideFromSessionList({ isInternal: false }), false);
  assert.equal(shouldHideFromSessionList({
    isInternal: true,
    agentName: 'research',
  }), false);
});

test('unquoteToolArg and normalizeToolArgs handle JSON-quoted and plain strings', () => {
  assert.equal(unquoteToolArg('"C:\\\\Users\\\\foo.txt"'), 'C:\\Users\\foo.txt');
  assert.equal(unquoteToolArg('plain-text'), 'plain-text');
  const norm = normalizeToolArgs({ Path: '"src/app.js"', WaitMsBeforeAsync: 5000 });
  assert.equal(norm.Path, 'src/app.js');
  assert.equal(norm.WaitMsBeforeAsync, 5000);
});

test('buildNormalizedView marks intermediate vs final markdown and extracts targetFile + diffs', () => {
  const view = buildNormalizedView([
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-11-24T10:00:00Z',
      content: '<USER_REQUEST>\nFix @[train.py]\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n@[train.py] is a [File]:\nE:\\proj\\train.py\n</ADDITIONAL_METADATA>',
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-11-24T10:00:01Z',
      thinking: 'Inspecting train.py first.',
      content: 'Checking train.py before editing...',
      tool_calls: [
        {
          name: 'edit_file',
          args: { Path: '"E:\\\\proj\\\\train.py"', Target: '"oldLine()"', Replacement: '"newLine()"' },
        },
      ],
    },
    {
      step_index: 2,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-11-24T10:00:02Z',
      content: 'Created At: 2026-11-24T10:00:01Z\nCompleted At: 2026-11-24T10:00:03Z\nMade 1 replacement.',
    },
    {
      step_index: 3,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-11-24T10:00:04Z',
      thinking: 'All checks passed.',
      content: 'Updated `train.py` cleanly.',
    },
  ]);

  assert.equal(view.turns.length, 1);
  const turn = view.turns[0];
  assert.equal(turn.user.request, 'Fix @[train.py]');
  assert.equal(turn.user.metadataBlocks.length, 1);

  const mdItems = turn.items.filter((i) => i.kind === 'markdown');
  assert.equal(mdItems.length, 2);
  assert.equal(mdItems[0].intermediate, true);
  assert.equal(mdItems[1].intermediate, false);

  const tg = turn.items.find((i) => i.kind === 'tool_group');
  assert.equal(tg.tools[0].targetFile, 'E:\\proj\\train.py');
  assert.equal(tg.tools[0].diff.before, 'oldLine()');
  assert.equal(tg.tools[0].durationMs, 2000);
  assert.equal(turn.stats.durationMs, 2000);
});

test('classifyHref and isCodeFilePath identify relative docs, Python files, conversation://, anchors, and external links', () => {
  assert.equal(classifyHref('#install').kind, 'anchor');
  assert.equal(classifyHref('https://example.com/a').kind, 'external');
  assert.equal(classifyHref('javascript:alert(1)').kind, 'unsafe');

  const convLink = classifyHref('conversation://fc6930db-d01d-441e-896b-9a9f0f7405f3');
  assert.equal(convLink.kind, 'conversation');
  assert.equal(convLink.convId, 'fc6930db-d01d-441e-896b-9a9f0f7405f3');

  const relDoc = classifyHref('packages/core/README.md');
  assert.equal(relDoc.kind, 'local');
  assert.equal(relDoc.isCode, false);
  assert.equal(relDoc.isPreviewable, true);
  assert.equal(isPreviewableFilePath('assets/diagram.png'), true);
  assert.equal(isPreviewableFilePath('docs/paper.pdf'), true);
  assert.equal(isPreviewableFilePath('rollouts/episode_01.mp4'), true);
  assert.equal(isPreviewableFilePath('audio/narration.mp3'), true);
  assert.equal(isPreviewableFilePath('metrics/ablation.csv'), true);
  assert.equal(isPreviewableFilePath('packages/core'), true);
  assert.equal(isPreviewableFilePath('weights/model.pt'), false);
  assert.equal(isPreviewableFilePath('archive/bundle.zip'), false);

  const pyFile = classifyHref('packages/core/router.py#L10-L25');
  assert.equal(pyFile.kind, 'local');
  assert.equal(pyFile.isCode, true);
  assert.equal(isCodeFilePath('E:\\Projects\\demo\\model.py'), true);
});

test('buildNormalizedView extracts subagentId and computes /context + /usage telemetry', () => {
  const subUuid = '12345678-aaaa-bbbb-cccc-1234567890ab';
  const view = buildNormalizedView([
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'Delegate research' },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      model: 'gemini-4-carbon-high',
      input_tokens: 4000,
      cache_read_tokens: 96000,
      output_tokens: 1500,
      tool_calls: [{ name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Explorer', Prompt: 'Scan repo' } }],
    },
    {
      step_index: 2,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      content: `Created At: 2026-11-24T10:00:00Z\nCompleted At: 2026-11-24T10:00:01Z\n{"conversationId":"${subUuid}"}`,
    },
  ]);
  const tg = view.turns[0].items.find((i) => i.kind === 'tool_group');
  assert.equal(tg.tools[0].subagentId, subUuid);
  assert.equal(view.summary.contextWindow.model, 'gemini-4-carbon-high');
  assert.equal(view.summary.contextWindow.used, 101500);
  assert.equal(view.summary.modelBreakdown[0].calls, 1);
  assert.equal(view.summary.modelBreakdown[0].totalTokens, 101500);
});

test('resolveSafeFilePath, locateDroppedFileOnDisk, and CustomPreviewStore resolve dropped files, relative links, bare files, and manage docs', () => {
  const root = mkdtempSync(join(tmpdir(), 'amp-rel-'));
  try {
    mkdirSync(join(root, 'engine', 'planner'), { recursive: true });
    const readmeText = '# Aurora Hybrid Search\n[Sub](engine/README.md)\n[Planner](query_planner.py#L10-L20)\n![pic](engine/pic.svg)';
    writeFileSync(join(root, 'README.md'), readmeText);
    writeFileSync(join(root, 'engine', 'README.md'), '# Sub README');
    writeFileSync(join(root, 'engine', 'router.py'), 'print("ok")\n');
    writeFileSync(join(root, 'engine', 'planner', 'query_planner.py'), 'class QueryPlanner:\n    pass\n');
    writeFileSync(join(root, 'engine', 'pic.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');

    // 1. Single-line pasted path auto-loads file and sets baseDir
    const store = new CustomPreviewStore({ persistPath: '' });
    const doc = store.createOrUpdate({ content: `"${join(root, 'README.md')}"` });
    assert.equal(doc.filePath, join(root, 'README.md'));
    assert.equal(doc.baseDir, root);

    // 2. Dragged file without browser filePath resolves true source folder on disk!
    const storeDrop = new CustomPreviewStore({ persistPath: '' });
    const dropped = storeDrop.createOrUpdate({
      title: 'README.md',
      droppedFilename: 'README.md',
      content: readmeText,
      extraRoots: [root],
    });
    assert.equal(locateDroppedFileOnDisk('README.md', readmeText, [root]), join(root, 'README.md'));
    assert.equal(dropped.filePath, join(root, 'README.md'));
    assert.equal(dropped.baseDir, root);

    // 3. Relative link + line anchor resolution
    const resolvedSub = resolveSafeFilePath('engine/router.py#L1-L5', dropped.baseDir);
    assert.equal(resolvedSub.status, 200);
    assert.equal(resolvedSub.resolvedPath, join(root, 'engine', 'router.py'));
    assert.equal(resolvedSub.hashPart, 'L1-L5');

    // 4. Bare filename inside nested project subdirectory (e.g. `query_planner.py#L10-L20`)
    const resolvedBare = resolveSafeFilePath('query_planner.py#L10-L20', dropped.baseDir);
    assert.equal(resolvedBare.status, 200);
    assert.equal(resolvedBare.resolvedPath, join(root, 'engine', 'planner', 'query_planner.py'));
    assert.equal(resolvedBare.hashPart, 'L10-L20');

    // 5. Directory link resolves to README.md inside directory
    const resolvedDir = resolveSafeFilePath('engine', dropped.baseDir);
    assert.equal(resolvedDir.status, 200);
    assert.equal(resolvedDir.resolvedPath, join(root, 'engine', 'README.md'));

    // 6. Docs/Clips management & disk persistence across restarts: excerpt, rename, reorder, delete
    const persistFile = join(root, 'store-data', 'docs-store.json');
    const persistedStore1 = new CustomPreviewStore({ persistPath: persistFile });
    const pDoc1 = persistedStore1.createOrUpdate({ filePath: join(root, 'README.md') });
    const pClip2 = persistedStore1.createOrUpdate({ title: 'Inline Clip', content: '# Saved Inline\nPersists across restarts!' });
    persistedStore1.reorder([pDoc1.id, pClip2.id]);
    persistedStore1.updateMeta(pClip2.id, { title: 'Renamed Inline Clip' });

    // Reload in a brand-new store instance pointing to the same persistPath
    const persistedStore2 = new CustomPreviewStore({ persistPath: persistFile });
    const reloadedList = persistedStore2.list();
    assert.deepEqual(reloadedList.map((x) => x.id), [pDoc1.id, pClip2.id]);
    assert.equal(persistedStore2.get(pClip2.id).title, 'Renamed Inline Clip');
    assert.match(persistedStore2.get(pClip2.id).rawText, /Persists across restarts!/);
    assert.equal(persistedStore2.delete(pClip2.id), true);
    assert.equal(new CustomPreviewStore({ persistPath: persistFile }).list().length, 1);

    // 7. Blocked system path rejected
    const blocked = resolveSafeFilePath('C:\\Windows\\System32\\drivers\\etc\\hosts');
    assert.equal(blocked.status, 403);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a pasted @file path binds that source file and resolves encoded relative images', () => {
  const root = mkdtempSync(join(tmpdir(), 'amp-at-'));
  try {
    const imgDir = join(root, '图片和附件');
    mkdirSync(imgDir, { recursive: true });
    writeFileSync(join(imgDir, 'image.png'), 'png');
    writeFileSync(join(imgDir, 'image 1.png'), 'png2');
    const mdPath = join(root, 'note.md');
    const md = '![image\\.png](图片和附件/image.png)\n\n![image\\.png](图片和附件/image%201.png)\n';
    writeFileSync(mdPath, md);

    const store = new CustomPreviewStore({ persistPath: '' });
    const clip = store.createOrUpdate({ title: 'note.md', content: md });
    assert.equal(clip.filePath, '');
    assert.equal(clip.baseDir, '');

    const bound = store.createOrUpdate({ content: `@${mdPath}` });
    assert.equal(bound.id, clip.id);
    assert.equal(bound.filePath, resolve(mdPath));
    assert.equal(bound.baseDir, resolve(root));

    const quoted = new CustomPreviewStore({ persistPath: '' }).createOrUpdate({ filePath: `"@${mdPath}"` });
    assert.equal(quoted.filePath, resolve(mdPath));
    assert.equal(quoted.baseDir, resolve(root));

    const image = resolveSafeFilePath('图片和附件/image.png', bound.baseDir);
    assert.equal(image.status, 200);
    assert.equal(image.resolvedPath, resolve(join(imgDir, 'image.png')));
    const spaced = resolveSafeFilePath('图片和附件/image%201.png', bound.baseDir);
    assert.equal(spaced.status, 200);
    assert.equal(spaced.resolvedPath, resolve(join(imgDir, 'image 1.png')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('table copy keeps one line per row, escapes pipes and preserves alignment', () => {
  const md = formatMarkdownTable(
    ['Name', 'Note<br/>details'],
    [['a|b', 'line\n2'], ['', 'a\r\nb\u2028c'], ['C:\\docs\\', '<br>one<br><BR />two<br>']],
    [null, 'right'],
  );
  assert.equal(md, [
    '| Name | Note<br>details |',
    '| --- | ---: |',
    '| a\\|b | line<br>2 |',
    '|  | a<br>b<br>c |',
    '| C:\\docs\\ | <br>one<br><br>two<br> |',
  ].join('\n'));
  assert.equal(expandTableLineBreaks(md), md);
  assert.equal(expandTableLineBreaks('| a | line\n2 |'), `| a | line\u20282 |`);
  const legacy = '| a | line \\\n2 |';
  assert.equal(expandTableLineBreaks(legacy), `| a | line\u20282 |`);
  assert.equal(
    expandTableLineBreaks('| a | b |\n| c | d |\nhello'),
    '| a | b |\n| c | d |\nhello',
  );
  assert.equal(
    expandTableLineBreaks('| a | b\n| c | d'),
    '| a | b\n| c | d',
  );
});

test('plain table copy removes styling and code delimiters but keeps breaks, literal content, formulas and lists', () => {
  const source = [
    '| **网络输入** | 公式 |',
    '| --- | --- |',
    '| - **加粗**<br>- *斜体* ~~删除~~ | $x_i^*$ `phase_t` _em_ keep_under |',
    '| 1. __标题__<br>2. **`a\\|b`** | <em>标签</em><br><code>foo_bar</code> |',
    '| `*.js`<br>`*.ts` | ``a`b`` |',
    '| $5 | `total`<br>**count** $6 |',
  ].join('\n');
  assert.equal(stripFontMarkup(source), [
    '| 网络输入 | 公式 |',
    '| --- | --- |',
    '| - 加粗<br>- 斜体 删除 | $x_i^*$ phase_t em keep_under |',
    '| 1. 标题<br>2. a\\|b | 标签<br>foo_bar |',
    '| *.js<br>*.ts | a`b |',
    '| $5 | total<br>count $6 |',
  ].join('\n'));
});

test('copied table math stays as latex source instead of rendered markup', () => {
  const marker = `\uE000MATH_INLINE_0\uE001`;
  const cell = `value ${marker} tail`;
  assert.equal(
    mathPlaceholdersToSource(cell, [{ display: false, expr: 'V^\\pi(s_t)' }]),
    'value $V^\\pi(s_t)$ tail',
  );
  assert.equal(
    mathPlaceholdersToSource('| a<br>\uE000MATH_BLOCK_0\uE001 |', [{ display: true, expr: 'x_i^2' }]),
    '| a<br>$$x_i^2$$ |',
  );
});

test('outline folds hide only the deeper headings under a collapsed section', () => {
  const items = [
    { id: 'turn', level: 0, depth: 0 },
    { id: 'h1', level: 1, depth: 1 },
    { id: 'h2', level: 2, depth: 2 },
    { id: 'h3', level: 3, depth: 3 },
    { id: 'h4', level: 3, depth: 4 },
    { id: 'h2b', level: 2, depth: 2 },
    { id: 'h1b', level: 1, depth: 1 },
  ];
  assert.equal(tocItemHasChildren(items, 1), true);
  assert.equal(tocItemHasChildren(items, 3), true);
  assert.equal(tocItemHasChildren(items, 4), false);
  assert.equal(tocItemHasChildren(items, 6), false);

  const foldedH1 = tocFoldVisibility(items, ['h1']);
  assert.deepEqual(foldedH1, [false, false, true, true, true, true, false]);

  const foldedH2 = tocFoldVisibility(items, ['h2']);
  assert.deepEqual(foldedH2, [false, false, false, true, true, false, false]);

  const foldedTurn = tocFoldVisibility(items, ['turn']);
  assert.deepEqual(foldedTurn, [false, true, true, true, true, true, true]);
});

test('TranscriptReader reads incrementally when JSONL grows', () => {
  const dir = mkdtempSync(join(tmpdir(), 'amp-test-'));
  const file = join(dir, 'transcript_full.jsonl');
  try {
    writeFileSync(
      file,
      JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'Hi' }) + '\n'
    );
    const reader = new TranscriptReader();
    const first = reader.read(file);
    assert.equal(first.rawSteps.length, 1);

    appendFileSync(
      file,
      JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Hello!' }) + '\n'
    );
    const second = reader.read(file);
    assert.equal(second.rawSteps.length, 2);
    assert.equal(second.view.turns[0].items[0].text, 'Hello!');

    // A /rewind replaces the file head. The replacement can be larger than the
    // cached byte offset, so this must not append onto the pre-rewind steps.
    const rewound = JSON.stringify({
      step_index: 40,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      content: `after rewind ${'x'.repeat(400)}`,
    }) + '\n';
    writeFileSync(file, rewound);
    const third = reader.read(file);
    assert.equal(third.rawSteps.length, 1);
    assert.equal(third.rawSteps[0].step_index, 40);
    assert.match(third.rawSteps[0].content, /^after rewind/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parseRawInput strips ANSI and parses stream-json NDJSON cleanly', () => {
  assert.equal(stripAnsi('\x1b[32mOK\x1b[0m done'), 'OK done');

  const ndjson = [
    JSON.stringify({ type: 'user', content: 'Explain X' }),
    JSON.stringify({ type: 'thinking', thinking: 'Step 1...' }),
    JSON.stringify({ type: 'tool_use', name: 'read_file', input: { Path: 'a.md' } }),
    JSON.stringify({ type: 'tool_result', content: 'hello world' }),
    JSON.stringify({ type: 'text', text: '# Heading\n\nAnswer' }),
  ].join('\n');

  const parsed = parseRawInput(ndjson, 'auto', 'Stream Test');
  assert.equal(parsed.mode, 'transcript');
  assert.equal(parsed.view.turns.length, 1);
});

test('Standalone server serves file-info, raw-file images, SSE hook stream, and blocks restricted paths', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'amp-srv-'));
  writeFileSync(join(tmp, 'demo.py'), 'x = 1\ny = 2\n');
  writeFileSync(join(tmp, 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"></svg>');

  const { server, port, engine } = await startStandaloneServer({
    port: 0,
    storePersistPath: join(tmp, 'docs-store.json'),
    authPersistPath: join(tmp, 'auth-config.json'),
  });
  try {
    // Test Docs/Clips HTTP management routes (POST, PATCH, reorder, DELETE)
    const createRes = await fetch(`http://127.0.0.1:${port}/api/previews`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Doc 1', content: '# Hello Doc 1' }),
    });
    assert.equal(createRes.status, 200);
    const createdDoc = await createRes.json();

    const patchRes = await fetch(`http://127.0.0.1:${port}/api/previews/${createdDoc.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Doc 1 Updated', baseDir: tmp }),
    });
    assert.equal(patchRes.status, 200);
    const patchedDoc = await patchRes.json();
    assert.equal(patchedDoc.title, 'Doc 1 Updated');
    assert.equal(patchedDoc.baseDir, tmp);

    const listRes = await fetch(`http://127.0.0.1:${port}/api/previews`);
    const listData = await listRes.json();
    assert.equal(listData.previews.length, 1);
    assert.match(listData.previews[0].excerpt, /Hello Doc 1/);

    const delRes = await fetch(`http://127.0.0.1:${port}/api/previews/${createdDoc.id}`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);

    // Test reveal-in-folder (dryRun) + security check + /btw notes API
    const revOk = await fetch(`http://127.0.0.1:${port}/api/reveal-in-folder`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'demo.py', base: tmp, dryRun: true }),
    });
    assert.equal(revOk.status, 200);
    const revData = await revOk.json();
    assert.equal(revData.folder, tmp);

    const revBlocked = await fetch(`http://127.0.0.1:${port}/api/reveal-in-folder`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'C:\\Windows\\System32\\drivers\\etc\\hosts', dryRun: true }),
    });
    assert.equal(revBlocked.status, 403);

    const btwRes = await fetch(`http://127.0.0.1:${port}/api/conversations/test-conv/btw-notes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'Where is retry?', answer: 'In `client.ts` line 42.' }),
    });
    assert.equal(btwRes.status, 200);
    const btwData = await btwRes.json();
    assert.equal(btwData.notes.length, 1);
    const fiRes = await fetch(`http://127.0.0.1:${port}/api/file-info?path=${encodeURIComponent('demo.py#L2')}&base=${encodeURIComponent(tmp)}`);
    assert.equal(fiRes.status, 200);
    const fi = await fiRes.json();
    assert.equal(fi.kind, 'code');
    assert.equal(fi.lang, 'python');
    assert.equal(fi.hash, 'L2');
    assert.match(fi.content, /x = 1/);

    const imgRes = await fetch(`http://127.0.0.1:${port}/api/raw-file?path=icon.svg&base=${encodeURIComponent(tmp)}`);
    assert.equal(imgRes.status, 200);
    assert.match(imgRes.headers.get('content-type') || '', /image\/svg\+xml/);

    const unsafeRes = await fetch(`http://127.0.0.1:${port}/api/file-info?path=C:\\Windows\\System32\\drivers\\etc\\hosts`);
    assert.equal(unsafeRes.status, 403);

    const pickerRes = await fetch(`http://127.0.0.1:${port}/api/file-picker`);
    assert.equal(pickerRes.status, 200);
    const pickerInfo = await pickerRes.json();
    assert.equal(typeof pickerInfo.available, 'boolean');
    if (process.platform === 'win32') {
      assert.equal(pickerInfo.available, true);
      assert.equal(pickerInfo.provider, 'powershell');
    } else if (process.platform === 'darwin') {
      assert.equal(pickerInfo.available, true);
      assert.equal(pickerInfo.provider, 'osascript');
    }

    await new Promise((resolveSse, rejectSse) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          rejectSse(new Error('SSE hook event timeout'));
        }
      }, 3000);
      const sseReq = httpGet(`http://127.0.0.1:${port}/api/events?conv=test-conv`, (res) => {
        let buf = '';
        res.on('error', () => {});
        res.on('data', (chunk) => {
          if (settled) return;
          buf += chunk.toString('utf-8');
          if (buf.includes('event: connected') && !buf.includes('__hook_sent__')) {
            buf += '__hook_sent__';
            const postReq = httpRequest(
              {
                hostname: '127.0.0.1',
                port,
                path: '/api/hook-event',
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
              },
              (pr) => pr.resume()
            );
            postReq.on('error', () => {});
            postReq.end(JSON.stringify({ conversationId: 'test-conv', hookEventName: 'PreInvocation' }));
          }
          if (buf.includes('event: hook') && buf.includes('"phase":"thinking"')) {
            settled = true;
            clearTimeout(timer);
            res.destroy();
            sseReq.destroy();
            resolveSse();
          }
        });
      });
      sseReq.on('error', (e) => {
        if (!settled && e.code !== 'ECONNRESET') {
          settled = true;
          clearTimeout(timer);
          rejectSse(e);
        }
      });
    });
  } finally {
    engine.close();
    await new Promise((r) => server.close(r));
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('migrateLegacyDataDirIfNeeded copies legacy agy-markdown-preview docs, clips, and btw-notes non-destructively', () => {
  const root = mkdtempSync(join(tmpdir(), 'amp-mig-'));
  try {
    const legacyDir = join(root, 'agy-markdown-preview');
    const targetDir = join(root, 'agy-session-preview');
    mkdirSync(join(legacyDir, 'clips'), { recursive: true });
    writeFileSync(join(legacyDir, 'docs-store.json'), JSON.stringify({ counter: 2, items: [{ id: 'doc-1', title: 'Old' }] }));
    writeFileSync(join(legacyDir, 'clips', 'doc-1.txt'), '# Migrated Clip');
    writeFileSync(join(legacyDir, 'btw-notes.json'), JSON.stringify({ c1: [{ id: 'btw-1', question: 'Q', answer: 'A' }] }));

    assert.equal(migrateLegacyDataDirIfNeeded(targetDir, legacyDir), true);
    assert.equal(existsSync(join(targetDir, 'docs-store.json')), true);
    assert.equal(readFileSync(join(targetDir, 'clips', 'doc-1.txt'), 'utf-8'), '# Migrated Clip');
    assert.match(readFileSync(join(targetDir, 'btw-notes.json'), 'utf-8'), /btw-1/);

    // Subsequent run must not overwrite newer files in targetDir
    writeFileSync(join(targetDir, 'btw-notes.json'), JSON.stringify({ c1: [{ id: 'btw-2', question: 'New', answer: 'B' }] }));
    assert.equal(migrateLegacyDataDirIfNeeded(targetDir, legacyDir), false);
    assert.match(readFileSync(join(targetDir, 'btw-notes.json'), 'utf-8'), /btw-2/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('PreviewAuthManager & CLI password subcommands support set, print, disable, activate, cancel, and HTTP session cookies', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'amp-auth-'));
  const authPath = join(tmp, 'auth-config.json');
  const storePath = join(tmp, 'docs-store.json');

  const cliEntry = join(process.cwd(), 'bin', 'agy-preview.mjs');
  const runCli = (args) => JSON.parse(execFileSync(process.execPath, [cliEntry, ...args], {
    env: { ...process.env, AGY_PREVIEW_DATA_DIR: tmp },
    encoding: 'utf-8',
  }));

  const initialPrint = runCli(['password', 'print']);
  assert.equal(initialPrint.authRequired, false);
  assert.equal(initialPrint.password, '(none)');

  const afterSet = runCli(['--set-password', 'MyServerPass#42']);
  assert.equal(afterSet.enabled, true);
  assert.equal(afterSet.authRequired, true);

  const printed = runCli(['--print-password']);
  assert.equal(printed.password, 'MyServerPass#42');
  assert.equal(printed.authRequired, true);

  const afterDisable = runCli(['password', 'disable']);
  assert.equal(afterDisable.enabled, false);
  assert.equal(afterDisable.hasPassword, true);
  assert.equal(afterDisable.authRequired, false);

  const afterActivate = runCli(['password', 'activate']);
  assert.equal(afterActivate.enabled, true);
  assert.equal(afterActivate.authRequired, true);
  assert.equal(afterActivate.password, 'MyServerPass#42');

  const afterCancel = runCli(['password', 'cancel']);
  assert.equal(afterCancel.enabled, false);
  assert.equal(afterCancel.hasPassword, false);
  assert.equal(afterCancel.authRequired, false);

  const autoGen = runCli(['--activate-password']);
  assert.equal(autoGen.generated, true);
  assert.equal(autoGen.password.length, 12);

  const authMgr = new PreviewAuthManager({ persistPath: authPath });
  authMgr.setPassword('TopSecret99');

  const { server, port, engine } = await startStandaloneServer({
    port: 0,
    storePersistPath: storePath,
    authPersistPath: authPath,
  });

  try {
    const indexRes = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(indexRes.status, 200);
    const statusRes = await fetch(`http://127.0.0.1:${port}/api/auth/status`);
    const statusJson = await statusRes.json();
    assert.equal(statusJson.authRequired, true);
    assert.equal(statusJson.authenticated, false);
    assert.equal('password' in statusJson, false);

    const unauthRes = await fetch(`http://127.0.0.1:${port}/api/previews`);
    assert.equal(unauthRes.status, 401);

    const cliBypassRes = await fetch(`http://127.0.0.1:${port}/api/previews`, {
      headers: { 'X-Preview-Cli-Token': engine.authManager.getCliToken() },
    });
    assert.equal(cliBypassRes.status, 200);

    const badLogin = await fetch(`http://127.0.0.1:${port}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'wrong' }),
    });
    assert.equal(badLogin.status, 401);

    const okLogin = await fetch(`http://127.0.0.1:${port}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'TopSecret99' }),
    });
    assert.equal(okLogin.status, 200);
    const cookieHeader = (okLogin.headers.get('set-cookie') || '').split(';')[0];
    assert.match(cookieHeader, /^amp_session=/);

    const authedRes = await fetch(`http://127.0.0.1:${port}/api/previews`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(authedRes.status, 200);
  } finally {
    engine.close();
    await new Promise((r) => server.close(r));
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('HTML pages render from their own folder and cannot escape it', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'amp-html-'));
  const site = join(tmp, 'site');
  mkdirSync(join(site, 'css'), { recursive: true });
  writeFileSync(join(site, 'index.html'), '<!doctype html><html><head><link rel="stylesheet" href="css/app.css"></head><body><h1>Rendered page</h1></body></html>');
  writeFileSync(join(site, 'css', 'app.css'), 'h1{color:rgb(12, 34, 56)}');
  writeFileSync(join(tmp, 'secret.txt'), 'do-not-leak');

  assert.equal(classifyFile(join(site, 'index.html')).kind, 'html');
  assert.equal(classifyFile('page.htm').kind, 'html');
  assert.equal(resolveWebPreviewFile(site, 'css/app.css').filePath, resolve(site, 'css/app.css'));
  assert.equal(resolveWebPreviewFile(site, '../secret.txt').status, 403);

  const { server, port, engine } = await startStandaloneServer({
    port: 0,
    storePersistPath: join(tmp, 'docs-store.json'),
    authPersistPath: join(tmp, 'auth-config.json'),
  });
  try {
    const info = await (await fetch(`http://127.0.0.1:${port}/api/file-info?path=${encodeURIComponent(join(site, 'index.html'))}`)).json();
    assert.equal(info.kind, 'html');
    assert.equal(info.content, undefined);
    assert.match(info.webUrl, /^\/api\/web\/[^/]+\/index\.html$/);

    const page = await fetch(`http://127.0.0.1:${port}${info.webUrl}`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type') || '', /text\/html/);
    assert.match(await page.text(), /Rendered page/);

    const cssUrl = info.webUrl.replace(/index\.html$/, 'css/app.css');
    const css = await fetch(`http://127.0.0.1:${port}${cssUrl}`);
    assert.equal(css.status, 200);
    assert.match(css.headers.get('content-type') || '', /text\/css/);
    assert.match(await css.text(), /rgb\(12, 34, 56\)/);

    const escaped = await fetch(`http://127.0.0.1:${port}${info.webUrl.replace(/index\.html$/, '..%2Fsecret.txt')}`);
    assert.equal(escaped.status, 403);
    const missing = await fetch(`http://127.0.0.1:${port}/api/web/not-a-cap/index.html`);
    assert.equal(missing.status, 404);
  } finally {
    engine.close();
    await new Promise((r) => server.close(r));
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Rich media previews (PDF, Video HTTP Range 206, Audio, CSV) and directory reveal work end-to-end', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'amp-media-'));
  const subFolderNoReadme = join(tmp, 'plain-dir');
  mkdirSync(subFolderNoReadme, { recursive: true });
  writeFileSync(join(tmp, 'paper.pdf'), Buffer.from('%PDF-1.7\nfake-pdf-payload'));
  writeFileSync(join(tmp, 'rollout.mp4'), Buffer.from('0123456789ABCDEF'));
  writeFileSync(join(tmp, 'clip.mp3'), Buffer.from('ID3-audio-bytes'));
  writeFileSync(join(tmp, 'bench.csv'), 'model,score\n"Gemini 4",99.2\n');

  assert.equal(classifyFile('paper.pdf').kind, 'pdf');
  assert.equal(classifyFile('rollout.mp4').kind, 'video');
  assert.equal(classifyFile('clip.mp3').kind, 'audio');
  assert.equal(classifyFile('bench.csv').kind, 'csv');

  const { Marked } = await import('marked');
  globalThis.window = { marked: { Marked } };
  const mdHtml = renderMarkdownHtml('![demo](rollout.mp4)\n\n![voice](clip.mp3)', { baseDir: tmp });
  delete globalThis.window;
  assert.match(mdHtml, /<video\b[^>]*class="md-video"/);
  assert.match(mdHtml, /<audio\b[^>]*class="md-audio"/);

  const { server, port, engine } = await startStandaloneServer({
    port: 0,
    storePersistPath: join(tmp, 'docs-store.json'),
    authPersistPath: join(tmp, 'auth-config.json'),
  });

  try {
    const pdfInfo = await (await fetch(`http://127.0.0.1:${port}/api/file-info?path=paper.pdf%23page=3&base=${encodeURIComponent(tmp)}`)).json();
    assert.equal(pdfInfo.kind, 'pdf');
    assert.equal(pdfInfo.hash, 'page=3');
    assert.equal(pdfInfo.content, undefined);

    const pdfDocRes = await fetch(`http://127.0.0.1:${port}/api/previews`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filePath: join(tmp, 'paper.pdf') }),
    });
    assert.equal(pdfDocRes.status, 200);
    const pdfDoc = await pdfDocRes.json();
    assert.equal(pdfDoc.parsed.mode, 'media');
    assert.equal(pdfDoc.parsed.mediaKind, 'pdf');
    assert.equal(pdfDoc.rawText, '');

    const rangeRes = await fetch(`http://127.0.0.1:${port}/api/raw-file?path=rollout.mp4&base=${encodeURIComponent(tmp)}`, {
      headers: { Range: 'bytes=4-9' },
    });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get('content-range'), 'bytes 4-9/16');
    assert.equal(rangeRes.headers.get('accept-ranges'), 'bytes');
    assert.equal(await rangeRes.text(), '456789');

    const badRangeRes = await fetch(`http://127.0.0.1:${port}/api/raw-file?path=rollout.mp4&base=${encodeURIComponent(tmp)}`, {
      headers: { Range: 'bytes=100-200' },
    });
    assert.equal(badRangeRes.status, 416);

    const dirReveal = await fetch(`http://127.0.0.1:${port}/api/reveal-in-folder`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: subFolderNoReadme, dryRun: true }),
    });
    assert.equal(dirReveal.status, 200);
    const dirRevealJson = await dirReveal.json();
    assert.equal(dirRevealJson.isDirectory, true);
    assert.equal(dirRevealJson.folder, subFolderNoReadme);
  } finally {
    engine.close();
    await new Promise((r) => server.close(r));
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('computeAdaptiveInlineMermaidSize fits wide diagrams and caps upscale of narrow ones', () => {
  // Wider than the column: still shrink to the frame
  const wide = computeAdaptiveInlineMermaidSize(1450, 480, 792, 900);
  assert.equal(wide.width, 792);
  assert.equal(wide.height, Math.round(480 * (792 / 1450)));

  // Narrower than the column: grow at most MERMAID_INLINE_MAX_UPSCALE, not to 100% width
  const medNormal = computeAdaptiveInlineMermaidSize(480, 260, 792, 900);
  assert.equal(medNormal.width, Math.round(480 * MERMAID_INLINE_MAX_UPSCALE));
  assert.ok(medNormal.width < 792);
  const medWide = computeAdaptiveInlineMermaidSize(480, 260, 1050, 900);
  assert.equal(medWide.width, Math.round(480 * MERMAID_INLINE_MAX_UPSCALE));

  const tiny = computeAdaptiveInlineMermaidSize(180, 50, 1050, 900);
  assert.equal(tiny.width, Math.round(180 * MERMAID_INLINE_MAX_UPSCALE));
  assert.ok(tiny.scale <= MERMAID_INLINE_MAX_UPSCALE);

  // 4-node vertical flowchart (320x464) inside a ~790px column must not jump to the frame
  const narrowStack = computeAdaptiveInlineMermaidSize(320, 464, 790, 1000);
  assert.ok(narrowStack.scale <= MERMAID_INLINE_MAX_UPSCALE);
  assert.ok(narrowStack.width < 520);
  assert.ok(narrowStack.height <= MERMAID_INLINE_MAX_HEIGHT);

  // Already-tall diagram stays at its natural size instead of growing past the comfort height
  const tall = computeAdaptiveInlineMermaidSize(360, 1000, 1050, 900);
  assert.equal(tall.width, 360);
  assert.equal(tall.height, 1000);

  // ↔ Expand may still grow a narrow diagram toward the wider frame
  const expanded = computeAdaptiveInlineMermaidSize(320, 464, 1200, 1000, { expanded: true });
  assert.ok(expanded.width > narrowStack.width);
  assert.ok(expanded.scale <= 2.6);
});

test('Pinned sessions API persists star order and folder-entries API lists directory contents safely', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'amp-pins-'));
  const subDir = join(tmp, 'workspace-a');
  mkdirSync(subDir, { recursive: true });
  writeFileSync(join(subDir, 'notes.md'), '# Notes');
  writeFileSync(join(subDir, 'solver.py'), 'print(1)');

  const { server, port, engine } = await startStandaloneServer({
    port: 0,
    storePersistPath: join(tmp, 'docs-store.json'),
    authPersistPath: join(tmp, 'auth-config.json'),
  });

  try {
    // 1. Pin two sessions and verify LIFO top ordering & disk persistence
    const pin1 = await (await fetch(`http://127.0.0.1:${port}/api/pinned-sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversationId: 'conv-alpha', pinned: true }),
    })).json();
    assert.deepEqual(pin1.pinnedIds, ['conv-alpha']);

    const pin2 = await (await fetch(`http://127.0.0.1:${port}/api/pinned-sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversationId: 'conv-beta', pinned: true }),
    })).json();
    assert.deepEqual(pin2.pinnedIds, ['conv-beta', 'conv-alpha']);

    // Verify GET /api/conversations includes pinnedIds
    const convRes = await (await fetch(`http://127.0.0.1:${port}/api/conversations`)).json();
    assert.deepEqual(convRes.pinnedIds, ['conv-beta', 'conv-alpha']);

    // Unpin conv-alpha
    const unpin = await (await fetch(`http://127.0.0.1:${port}/api/pinned-sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversationId: 'conv-alpha', pinned: false }),
    })).json();
    assert.deepEqual(unpin.pinnedIds, ['conv-beta']);
    assert.equal(existsSync(join(tmp, 'pinned-sessions.json')), true);

    // 2. Folder entries endpoint highlights target file and blocks restricted system paths
    const folderRes = await fetch(
      `http://127.0.0.1:${port}/api/folder-entries?path=${encodeURIComponent(join(subDir, 'solver.py'))}`
    );
    assert.equal(folderRes.status, 200);
    const folderJson = await folderRes.json();
    assert.equal(folderJson.folder, subDir);
    const solverRow = folderJson.entries.find((e) => e.name === 'solver.py');
    assert.ok(solverRow);
    assert.equal(solverRow.isSelected, true);

    const blockedFolder = await fetch(
      `http://127.0.0.1:${port}/api/folder-entries?path=${encodeURIComponent('C:\\Windows\\System32')}`
    );
    assert.equal(blockedFolder.status, 403);
  } finally {
    engine.close();
    await new Promise((r) => server.close(r));
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('buildNormalizedView extracts live update_steps checklist and marks in-flight queued tools as running', () => {
  const steps = [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'Ship release' },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      content: 'Updating docs first.',
      tool_calls: [
        {
          name: 'update_steps',
          args: {
            steps: [
              { title: 'Update version & changelog', status: 'in_progress' },
              { title: 'Pack & push tag', status: 'pending' },
            ],
          },
        },
        { name: 'edit_file', args: { Path: 'CHANGELOG.md', Target: 'a', Replacement: 'b' } },
      ],
    },
    // Only update_steps result has arrived so far; edit_file is still executing!
    { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'OK' },
  ];

  const viewMidStep = buildNormalizedView(steps);
  assert.equal(viewMidStep.summary.activeStatus, 'running');
  const turn = viewMidStep.turns[0];
  assert.ok(turn.planSteps);
  assert.equal(turn.planSteps.doneCount, 0);
  assert.equal(turn.planSteps.totalCount, 2);
  assert.equal(turn.planSteps.activeTitle, 'Update version & changelog');
  const tg = turn.items.find((it) => it.kind === 'tool_group');
  assert.equal(tg.tools[0].status, 'done');
  assert.equal(tg.tools[1].status, 'running');

  // Now finish edit_file and emit second update_steps marking step 1 done & step 2 in_progress
  steps.push(
    { step_index: 3, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'Edited' },
    {
      step_index: 4,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      content: '',
      tool_calls: [
        {
          name: 'update_steps',
          args: {
            steps: [
              { title: 'Update version & changelog', status: 'done' },
              { title: 'Pack & push tag', status: 'in_progress' },
            ],
          },
        },
      ],
    },
    { step_index: 5, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'OK' }
  );

  const viewNext = buildNormalizedView(steps);
  assert.equal(viewNext.turns[0].planSteps.doneCount, 1);
  assert.equal(viewNext.turns[0].planSteps.activeTitle, 'Pack & push tag');
});

test('a file or tools popout can be launched as its own app window', () => {
  const fileUrl = 'http://127.0.0.1:19420/?popout=file&path=E%3A%5Cnotes%5Cpage.html';
  assert.equal(isPopoutLaunchUrl(fileUrl, '127.0.0.1:19420'), true);
  assert.equal(isPopoutLaunchUrl('http://127.0.0.1:19420/?conv=abc', '127.0.0.1:19420'), false);
  assert.equal(isPopoutLaunchUrl('https://127.0.0.1:19420/?popout=tools', '127.0.0.1:19420'), false);
  assert.equal(isPopoutLaunchUrl(fileUrl, 'evil.example'), false);
  assert.deepEqual(appWindowLaunchArgs(fileUrl, { x: 120, y: 80, width: 960, height: 860 }), [
    `--app=${fileUrl}`,
    '--new-window',
    '--window-size=960,860',
    '--window-position=120,80',
  ]);
});

test('session activity time stays on the transcript stamp', () => {
  const transcript = Date.parse('2026-12-09T08:16:26.446Z');
  assert.equal(sessionActivityUpdatedAt(transcript, 0, null, undefined), transcript);
  assert.equal(sessionActivityUpdatedAt(transcript - 5000, transcript), transcript);
});

test('a database-active session stays running when the transcript has not caught up', () => {
  const now = 1_700_000_000_000;
  assert.equal(hookPhaseIsRunning('thinking', now - 10_000, now), true);
  assert.equal(hookPhaseIsRunning('thinking', now - 80_000, now), false);
  assert.equal(promoteIdleRunning('idle', true), 'running');
  assert.equal(promoteIdleRunning('waiting_decision', true), 'waiting_decision');
  assert.equal(promoteIdleRunning('canceled', true), 'canceled');

  assert.equal(resolveListedSessionActive({
    dbActive: true,
    hookPhase: 'thinking',
    hookUpdatedAt: now - 80_000,
    runtimeStatus: 'idle',
    runtimeUpdatedAt: now - 1000,
    now,
  }), true);

  assert.equal(resolveListedSessionActive({
    dbActive: true,
    hookPhase: 'stopped',
    hookUpdatedAt: now - 2000,
    runtimeStatus: 'running',
    runtimeUpdatedAt: now - 1000,
    now,
  }), false);

  assert.equal(resolveListedSessionActive({
    dbActive: false,
    hookPhase: '',
    runtimeStatus: 'running',
    runtimeUpdatedAt: now - 1000,
    now,
  }), true);
});

test('Live hook events enrich /api/conversations active status and hookState in real time', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'amp-live-conv-'));
  const { server, port, engine } = await startStandaloneServer({
    port: 0,
    storePersistPath: join(tmp, 'docs-store.json'),
    authPersistPath: join(tmp, 'auth-config.json'),
  });

  try {
    const initial = await (await fetch(`http://127.0.0.1:${port}/api/conversations`)).json();
    if (initial.conversations.length > 0) {
      const targetId = initial.conversations[0].id;
      await fetch(`http://127.0.0.1:${port}/api/hook-event`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversationId: targetId, hookEventName: 'PreToolUse', toolCall: { name: 'run_command' } }),
      });

      const during = await (await fetch(`http://127.0.0.1:${port}/api/conversations`)).json();
      const activeItem = during.conversations.find((c) => c.id === targetId);
      assert.equal(activeItem.active, true);
      assert.equal(activeItem.hookState?.phase, 'running_tool');
      assert.equal(activeItem.hookState?.toolName, 'run_command');

      await fetch(`http://127.0.0.1:${port}/api/hook-event`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversationId: targetId, hookEventName: 'Stop' }),
      });

      const afterStop = await (await fetch(`http://127.0.0.1:${port}/api/conversations`)).json();
      const stoppedItem = afterStop.conversations.find((c) => c.id === targetId);
      assert.equal(stoppedItem.hookState?.phase, 'stopped');
    }
  } finally {
    engine.close();
    await new Promise((r) => server.close(r));
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Office suite (.docx, .xlsx, .pptx) & custom PDF.js vendor bundles work end-to-end offline', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'amp-office-'));
  const XLSX = (await import('xlsx')).default || (await import('xlsx'));
  const JSZip = (await import('jszip')).default || (await import('jszip'));
  const { APPLE_SPINNER_SVG } = await import('../public/js/doc-viewers.js');

  assert.match(APPLE_SPINNER_SVG, /class="apple-spinner"/);

  // 1. Verify markdown link previewability & server file classification
  for (const rel of ['docs/spec.docx', 'docs/legacy.doc', 'metrics/table.xlsx', 'metrics/old.xls', 'metrics/sheet.ods', 'slides/talk.pptx', 'slides/old.ppt']) {
    assert.equal(isPreviewableFilePath(rel), true, `${rel} should be previewable`);
  }
  assert.equal(classifyFile('spec.docx').kind, 'docx');
  assert.equal(classifyFile('legacy.doc').kind, 'doc');
  assert.equal(classifyFile('table.xlsx').kind, 'xlsx');
  assert.equal(classifyFile('old.xls').kind, 'xlsx');
  assert.equal(classifyFile('sheet.ods').kind, 'xlsx');
  assert.equal(classifyFile('talk.pptx').kind, 'pptx');
  assert.equal(classifyFile('old.ppt').kind, 'pptx');

  // 2. Generate real .xlsx, .docx, and .pptx files in temp directory
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet([
    ['Model', 'Score'],
    ['Antigravity', 99.8],
  ]);
  XLSX.utils.book_append_sheet(wb, ws, 'Benchmarks');
  writeFileSync(join(tmp, 'bench.xlsx'), XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));

  const docxZip = new JSZip();
  docxZip.file('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>');
  docxZip.file('word/document.xml', '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Hello Word</w:t></w:r></w:p></w:body></w:document>');
  writeFileSync(join(tmp, 'report.docx'), await docxZip.generateAsync({ type: 'nodebuffer' }));

  const pptxZip = new JSZip();
  pptxZip.file('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>');
  pptxZip.file('ppt/presentation.xml', '<?xml version="1.0" encoding="UTF-8"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:sldSz cx="12192000" cy="6858000"/></p:presentation>');
  pptxZip.file('ppt/slides/slide1.xml', '<?xml version="1.0" encoding="UTF-8"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:spPr><a:xfrm><a:off x="914400" y="914400"/><a:ext cx="8000000" cy="1500000"/></a:xfrm></p:spPr><p:txBody><a:p><a:r><a:t>Slide 1 Title</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>');
  writeFileSync(join(tmp, 'deck.pptx'), await pptxZip.generateAsync({ type: 'nodebuffer' }));

  const { server, port, engine } = await startStandaloneServer({
    port: 0,
    storePersistPath: join(tmp, 'docs-store.json'),
    authPersistPath: join(tmp, 'auth-config.json'),
  });

  try {
    // 3. Verify offline vendor bundles are served cleanly
    for (const asset of ['pdf.min.mjs', 'pdf.worker.min.mjs', 'jszip.min.js', 'docx-preview.min.js', 'xlsx.full.min.js']) {
      const vRes = await fetch(`http://127.0.0.1:${port}/vendor/${asset}`, { method: 'HEAD' });
      assert.equal(vRes.status, 200, `/vendor/${asset} must be served offline`);
    }

    // 4. Verify /api/file-info, /api/previews, and /api/raw-file for .docx, .xlsx, .pptx
    for (const [fname, expectedKind, mimeSubstr] of [
      ['report.docx', 'docx', 'wordprocessingml'],
      ['bench.xlsx', 'xlsx', 'spreadsheetml'],
      ['deck.pptx', 'pptx', 'presentationml'],
    ]) {
      const fi = await (await fetch(`http://127.0.0.1:${port}/api/file-info?path=${fname}&base=${encodeURIComponent(tmp)}`)).json();
      assert.equal(fi.kind, expectedKind);
      assert.equal(fi.content, undefined);

      const prevDoc = await (await fetch(`http://127.0.0.1:${port}/api/previews`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filePath: join(tmp, fname) }),
      })).json();
      assert.equal(prevDoc.parsed.mode, 'media');
      assert.equal(prevDoc.parsed.mediaKind, expectedKind);
      assert.equal(prevDoc.rawText, '');

      const rawRes = await fetch(`http://127.0.0.1:${port}/api/raw-file?path=${fname}&base=${encodeURIComponent(tmp)}`);
      assert.equal(rawRes.status, 200);
      assert.match(rawRes.headers.get('content-type') || '', new RegExp(mimeSubstr));
    }

    // 5. Verify /api/office-to-pdf security guard on restricted paths
    const blockedConv = await fetch(`http://127.0.0.1:${port}/api/office-to-pdf?path=${encodeURIComponent('C:\\Windows\\System32\\drivers\\etc\\hosts')}`);
    assert.equal(blockedConv.status, 403);

    // 6. Verify multi-candidate named Custom RGB palettes API persists and sanitizes entries
    const putPalRes = await (await fetch(`http://127.0.0.1:${port}/api/custom-palettes`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        palettes: [
          { id: 'custom-nord', name: 'Nord Frost', lightBg: '#f4f7fb', darkBg: '#161b24', accent: '#4c82d6' },
          { id: 'custom-rose', name: 'Warm Rose', lightBg: '#fdf6f7', darkBg: '#1c1316', accent: '#d95b78' },
          { id: 'invalid-id', name: 'Ignored', lightBg: '#ffffff', darkBg: '#000000', accent: '#ff0000' },
        ],
      }),
    })).json();
    assert.equal(putPalRes.ok, true);
    assert.equal(putPalRes.palettes.length, 2);
    assert.equal(putPalRes.palettes[0].name, 'Nord Frost');

    const getPalRes = await (await fetch(`http://127.0.0.1:${port}/api/custom-palettes`)).json();
    assert.equal(getPalRes.palettes.length, 2);
    assert.equal(getPalRes.palettes[1].name, 'Warm Rose');
    assert.equal(existsSync(join(tmp, 'custom-palettes.json')), true);
  } finally {
    engine.close();
    await new Promise((r) => server.close(r));
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Focus SSE endpoint resolves titles and distinguishes non-intrusive prompt (force: false) vs explicit --focus (force: true)', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'amp-focus-'));
  const { server, port, engine } = await startStandaloneServer({
    port: 0,
    storePersistPath: join(tmp, 'docs-store.json'),
    authPersistPath: join(tmp, 'auth-config.json'),
  });

  try {
    // 1. CLI --help exposes --focus flag and bilingual i18n keys exist
    const cliHelp = execFileSync(process.execPath, [join(process.cwd(), 'bin', 'agy-preview.mjs'), '--help'], {
      encoding: 'utf-8',
    });
    assert.match(cliHelp, /--focus\b/);
    assert.match(cliHelp, /--restart\b/);

    const { setLang, t } = await import('../public/js/i18n.js');
    setLang('en');
    assert.match(t('focusPromptDoc', { title: 'Spec.md' }), /Spec\.md/);
    assert.equal(t('focusSwitchBtn'), 'Switch');
    setLang('zh');
    assert.match(t('focusPromptSession', { title: '调试任务' }), /调试任务/);
    assert.equal(t('focusSwitchBtn'), '切换查看');
    setLang('en');

    // 2. Create a custom preview doc and verify SSE focus event resolves title & force flag
    const createdDoc = await (await fetch(`http://127.0.0.1:${port}/api/previews`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Architecture Notes', content: '# Arch' }),
    })).json();

    const receivedFocusEvents = [];
    await new Promise((resolveSse, rejectSse) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          rejectSse(new Error('SSE focus event timeout'));
        }
      }, 3000);

      const sseReq = httpGet(`http://127.0.0.1:${port}/api/events?preview=${encodeURIComponent(createdDoc.id)}`, (res) => {
        let buf = '';
        res.on('error', () => {});
        res.on('data', async (chunk) => {
          if (settled) return;
          buf += chunk.toString('utf-8');
          if (buf.includes('event: connected') && !buf.includes('__focus_triggered__')) {
            buf += '__focus_triggered__';
            await fetch(`http://127.0.0.1:${port}/api/focus`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ previewId: createdDoc.id }),
            });
            await fetch(`http://127.0.0.1:${port}/api/focus`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ conversationId: 'abcdef12-3456-7890', force: true }),
            });
          }
          const matches = [...buf.matchAll(/event: focus\ndata: ([^\n]+)\n/g)];
          if (matches.length >= 2) {
            for (const m of matches) {
              receivedFocusEvents.push(JSON.parse(m[1]));
            }
            settled = true;
            clearTimeout(timer);
            res.destroy();
            sseReq.destroy();
            resolveSse();
          }
        });
      });
      sseReq.on('error', (e) => {
        if (!settled && e.code !== 'ECONNRESET') {
          settled = true;
          clearTimeout(timer);
          rejectSse(e);
        }
      });
    });

    assert.equal(receivedFocusEvents.length, 2);
    assert.equal(receivedFocusEvents[0].previewId, createdDoc.id);
    assert.equal(receivedFocusEvents[0].title, 'Architecture Notes');
    assert.equal(receivedFocusEvents[0].force, false);

    assert.equal(receivedFocusEvents[1].conversationId, 'abcdef12-3456-7890');
    assert.match(receivedFocusEvents[1].title, /abcdef12/);
    assert.equal(receivedFocusEvents[1].force, true);
  } finally {
    engine.close();
    await new Promise((r) => server.close(r));
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('buildNormalizedView surfaces ask_question and exit_plan_mode as waiting_decision while pending and parses multi-question answers when resolved', async () => {
  const steps = [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-11-26T02:50:00Z',
      content: 'Provision GPU and launch fine-tuning',
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-11-26T02:52:32Z',
      thinking: 'A100 returned 503; asking user which GPU and task subset to run.',
      content: 'A100 is temporarily out of stock in the current region. Please choose a fallback GPU:',
      tool_calls: [
        {
          name: 'ask_question',
          args: {
            questions: [
              {
                question: 'How would you like to switch GPUs?',
                options: [
                  '(Recommended) Request single H100 (80GB HBM3)',
                  'Request single G4 (96GB GDDR7)',
                ],
                is_multi_select: false,
              },
              {
                question: 'Confirm the training task scope:',
                options: [
                  '(Recommended) RoboTwin 2.0 3 tasks',
                  'LIBERO + RoboTwin 2 tasks',
                ],
                is_multi_select: false,
              },
            ],
          },
        },
      ],
    },
  ];

  // 1. While waiting for user response: must be waiting_decision (never stuck as generic running!)
  const waitingView = buildNormalizedView(steps);
  assert.equal(waitingView.summary.activeStatus, 'waiting_decision');
  assert.ok(waitingView.summary.pendingDecision);
  assert.equal(waitingView.summary.pendingDecision.decisionType, 'ask_question');
  assert.equal(waitingView.summary.pendingDecision.questionCount, 2);
  assert.match(waitingView.summary.pendingDecision.title, /switch GPUs/);

  const turnWaiting = waitingView.turns[0];
  const leadMd = turnWaiting.items.find((it) => it.kind === 'markdown');
  assert.equal(leadMd.intermediate, false, 'Markdown paired with ask_question must remain visible outside Execution process');

  const decWaiting = turnWaiting.items.find((it) => it.kind === 'decision');
  assert.ok(decWaiting);
  assert.equal(decWaiting.status, 'waiting');
  assert.equal(decWaiting.questions.length, 2);

  // 2. User submits answers (GENERIC step) and agent continues with another tool call in the same turn
  steps.push({
    step_index: 2,
    source: 'MODEL',
    type: 'GENERIC',
    status: 'DONE',
    created_at: '2026-11-26T02:52:51Z',
    content: 'Created At: 2026-11-26T10:52:51+08:00\nCompleted At: 2026-11-26T10:55:22+08:00\nA1: (Recommended) Request single H100 (80GB HBM3)\nA2: LIBERO + RoboTwin 2 tasks',
  });

  const answeredView = buildNormalizedView(steps);
  assert.equal(answeredView.summary.activeStatus, 'idle');
  assert.equal(answeredView.summary.pendingDecision, null);
  const decAnswered = answeredView.turns[0].items.find((it) => it.kind === 'decision');
  assert.equal(decAnswered.status, 'answered');
  assert.equal(decAnswered.durationMs, 151000);
  assert.equal(decAnswered.answers[1], '(Recommended) Request single H100 (80GB HBM3)');
  assert.equal(decAnswered.answers[2], 'LIBERO + RoboTwin 2 tasks');

  // 3. Even if further tool calls run later in the same turn, leadMd before ask_question stays visible
  steps.push({
    step_index: 3,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: '2026-11-26T02:55:23Z',
    tool_calls: [{ name: 'exit_plan_mode', args: { plan: '# Rollout Plan\n\n- Step A\n- Step B' } }],
  });

  const planWaitingView = buildNormalizedView(steps);
  assert.equal(planWaitingView.summary.activeStatus, 'waiting_decision');
  assert.equal(planWaitingView.summary.pendingDecision.decisionType, 'approve_plan');
  assert.equal(planWaitingView.summary.pendingDecision.title, 'Rollout Plan');
  assert.equal(planWaitingView.turns[0].items.find((it) => it.kind === 'markdown').intermediate, false);

  const { setLang, t } = await import('../public/js/i18n.js');
  setLang('zh');
  assert.match(t('waitingDecisionPhase'), /等待/);
  assert.match(t('decisionRequiredTitle'), /决策/);
  setLang('en');
});

test('Interrupted turns mark unexecuted queued tools as canceled, invalidate TranscriptReader cache on stop, and use non-streaming execution copy', async () => {
  const { TranscriptReader } = await import('../server/transcript.mjs');
  const { setLang, t } = await import('../public/js/i18n.js');

  // 1. Verify bilingual execution & live command output labels avoid conflicting "streaming / 流式" terminology
  setLang('en');
  assert.doesNotMatch(t('streamingBadge'), /stream/i);
  assert.doesNotMatch(t('liveTaskOutputLabel'), /stream/i);
  assert.match(t('interruptedPrefix'), /interrupted/i);
  assert.match(t('turnInterruptedNotice'), /interrupted/i);
  assert.match(t('collapseSidebarTip'), /Collapse Sidebar/);
  assert.match(t('expandSidebarTip'), /Expand Sidebar/);

  setLang('zh');
  assert.doesNotMatch(t('streamingBadge'), /流式/);
  assert.doesNotMatch(t('liveTaskOutputLabel'), /流式/);
  assert.match(t('interruptedPrefix'), /中断/);
  assert.match(t('canceledPill'), /中断/);
  assert.match(t('turnInterruptedNotice'), /中断/);
  assert.match(t('collapseSidebarTip'), /收起侧边/);
  assert.match(t('expandSidebarTip'), /展开侧边/);
  setLang('en');

  // Verify left-sidebar collapse button replaces static "S" badge and pairs with topbar expand button
  const indexHtml = readFileSync(join(process.cwd(), 'public', 'index.html'), 'utf-8');
  assert.match(indexHtml, /id="sidebar-collapse-btn"/);
  assert.match(indexHtml, /id="sidebar-toggle-btn"/);
  assert.doesNotMatch(indexHtml, /<span class="brand-dot">S<\/span>/);
  const stylesCss = readFileSync(join(process.cwd(), 'public', 'styles.css'), 'utf-8');
  assert.match(stylesCss, /\.sidebar:not\(\.collapsed\)\s*~\s*\.main-workspace\s+#sidebar-toggle-btn/);

  // 2. Simulate a multi-tool batch interrupted after 3 of 5 tools complete (mirrors Google AI Ultra Colab Guide)
  const steps = [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-11-26T02:32:00Z',
      content: 'Check remote Colab GPU quota and plan fine-tuning',
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-11-26T02:33:06Z',
      thinking: 'Checking Colab config and searching docs.',
      content: '',
      tool_calls: [
        { name: 'read_file', args: { Path: 'colab.json' } },
        { name: 'read_file', args: { Path: 'train.py' } },
        { name: 'run_command', args: { CommandLine: 'colab status', toolSummary: 'Check Colab status' } },
        { name: 'search_web', args: { query: 'LIBERO fine-tuning' } },
        { name: 'search_web', args: { query: 'RoboTwin 2.0 tasks' } },
      ],
    },
    { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: '{"tier":"ultra"}' },
    { step_index: 3, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'def main(): pass' },
    { step_index: 4, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'Connected: A100' },
  ];

  // While live, unconsumed tools are running
  const liveView = buildNormalizedView(steps, { sessionStopped: false });
  assert.equal(liveView.summary.activeStatus, 'running');
  assert.equal(Boolean(liveView.turns[0].interrupted), false);
  const liveTools = liveView.turns[0].items.find((it) => it.kind === 'tool_group').tools;
  assert.deepEqual(liveTools.map((tl) => tl.status), ['done', 'done', 'done', 'running', 'running']);

  // Once session stops / user cancels, unexecuted tools flip to canceled and turn is marked interrupted
  const stoppedView = buildNormalizedView(steps, { sessionStopped: true, userCanceled: true });
  assert.equal(stoppedView.summary.activeStatus, 'canceled');
  assert.equal(stoppedView.summary.pendingDecision, null);
  assert.equal(stoppedView.turns[0].interrupted, true);
  const stoppedTools = stoppedView.turns[0].items.find((it) => it.kind === 'tool_group').tools;
  assert.deepEqual(stoppedTools.map((tl) => tl.status), ['done', 'done', 'done', 'canceled', 'canceled']);

  // 3. TranscriptReader must recompute cached view when sessionStopped flips even though file size/mtime did not change
  const tmp = mkdtempSync(join(tmpdir(), 'amp-canceled-'));
  try {
    const tPath = join(tmp, 'transcript_full.jsonl');
    writeFileSync(tPath, `${steps.map((s) => JSON.stringify(s)).join('\n')}\n`, 'utf-8');
    const reader = new TranscriptReader();

    const firstRead = reader.read(tPath, { sessionStopped: false });
    assert.equal(firstRead.view.summary.activeStatus, 'running');

    const secondRead = reader.read(tPath, { sessionStopped: true, userCanceled: true });
    assert.equal(secondRead.view.summary.activeStatus, 'canceled');
    assert.equal(secondRead.view.turns[0].interrupted, true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  // 4. If user starts a follow-up turn after an interrupted turn, Turn #1 stays marked interrupted/canceled
  const continuedSteps = [
    ...steps,
    {
      step_index: 5,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-11-26T02:35:00Z',
      content: 'Switch to 2 tasks only',
    },
    {
      step_index: 6,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-11-26T02:35:10Z',
      content: 'Here is the updated 2-task plan.',
    },
  ];
  const continuedView = buildNormalizedView(continuedSteps, { sessionStopped: true });
  assert.equal(continuedView.summary.activeStatus, 'idle');
  assert.equal(continuedView.turns[0].interrupted, true);
  assert.deepEqual(
    continuedView.turns[0].items.find((it) => it.kind === 'tool_group').tools.map((tl) => tl.status),
    ['done', 'done', 'done', 'canceled', 'canceled']
  );
  assert.equal(Boolean(continuedView.turns[1].interrupted), false);
});

test('viewport anchor phrase survives rendered and source text', () => {
  const rendered = 'step 3000 (17 ep, loss=0.0012) 40.0% → step 5999 (34 ep, loss=0.0003) 75.0%';
  const at = rendered.indexOf('40.0%');
  const probe = anchorProbe(rendered, at + 2);
  assert.match(probe, /40\.0%/);
  assert.match(probe, /step 5999/);
  const source = '（~17 ep, `loss=0.0012`）**40.0%** → `step 5999`（~34 ep, `loss=0.0003`）**75.0%**';
  const found = locateAnchorProbe(normalizeAnchorText(source), probe);
  assert.ok(found >= 0);
  assert.equal(normalizeAnchorText(source).slice(found, found + 5), '40.0%');
});

test('approximation tildes stay literal and only ~~text~~ is strikethrough', () => {
  assert.equal(escapeApproxTildes('~17 ep, ~34 ep'), '\\~17 ep, \\~34 ep');
  assert.equal(escapeApproxTildes('keep ~~gone~~'), 'keep ~~gone~~');
  assert.equal(escapeApproxTildes('already \\~17'), 'already \\~17');

  const code = readFileSync(new URL('../public/vendor/marked.min.js', import.meta.url), 'utf8');
  const sandbox = { console, module: { exports: {} }, exports: {} };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(code, sandbox, { filename: 'marked.min.js' });
  const markedApi = sandbox.module.exports;
  globalThis.window = { marked: markedApi.marked ? markedApi : markedApi };

  const html = renderMarkdownHtml('`step 3000`（~17 ep, `loss=0.0012`）**40.0%** → `step 5999`（~34 ep, `loss=0.0003`）**75.0%**');
  assert.equal(html.includes('<del>'), false);
  assert.match(html, /~17 ep/);
  assert.match(html, /40\.0%/);
  assert.match(html, /~34 ep/);

  const struck = renderMarkdownHtml('keep ~~gone~~ please');
  assert.match(struck, /<del>gone<\/del>/);
});

test('a pipe inside inline code stays in that code span and does not split the table cell', () => {
  const code = readFileSync(new URL('../public/vendor/marked.min.js', import.meta.url), 'utf8');
  const sandbox = { console, module: { exports: {} }, exports: {} };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(code, sandbox, { filename: 'marked.min.js' });
  const markedApi = sandbox.module.exports;
  globalThis.window = { marked: markedApi.marked ? markedApi : markedApi };

  const row = '| **污染** | 24 个、`demo/logs/*.mp4|*.pdf`、`taco_synchronized_views.py`、`calibrated_mesh_*.py`、`mesh_field_fusion.py` | **全部剔除** | 消除泄漏 |';
  const html = renderMarkdownHtml(`| 类别 | 模块 | 处置 | 依据 |\n|---|---|---|---|\n${row}\n`);
  const cells = [...html.matchAll(/<td>([\s\S]*?)<\/td>/g)].map((match) => match[1]);
  assert.equal(cells.length, 4);
  assert.match(cells[1], /<code>demo\/logs\/\*\.mp4\|\*\.pdf<\/code>/);
  assert.match(cells[1], /<code>taco_synchronized_views\.py<\/code>/);
  assert.match(cells[1], /<code>calibrated_mesh_\*\.py<\/code>/);
  assert.match(cells[1], /<code>mesh_field_fusion\.py<\/code>/);
  assert.match(cells[2], /全部剔除/);
  assert.match(cells[3], /消除泄漏/);

  const prose = renderMarkdownHtml('see `a|b` here');
  assert.match(prose, /<code>a\|b<\/code>/);
  assert.equal(prose.includes('\\|'), false);
});

test('ignoring inline code renders backtick spans as plain text and busts the HTML cache', () => {
  const code = readFileSync(new URL('../public/vendor/marked.min.js', import.meta.url), 'utf8');
  const sandbox = { console, module: { exports: {} }, exports: {} };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(code, sandbox, { filename: 'marked.min.js' });
  const markedApi = sandbox.module.exports;
  globalThis.window = { marked: markedApi.marked ? markedApi : markedApi };

  const sample = 'Run `npm test` and compare `a < b` inline.';
  try {
    setIgnoreInlineCode(false);
    const highlighted = renderMarkdownHtml(sample);
    assert.match(highlighted, /<code>npm test<\/code>/);
    assert.match(highlighted, /<code>a &lt; b<\/code>/);

    setIgnoreInlineCode(true);
    const plain = renderMarkdownHtml(sample);
    assert.equal(plain.includes('<code>'), false);
    assert.match(plain, /Run npm test and compare a &lt; b inline\./);

    const table = renderMarkdownHtml('| A | B |\n|---|---|\n| `x` | `y` |');
    assert.equal(table.includes('<code>'), false);
    assert.match(table, /<td>x<\/td><td>y<\/td>/);

    setIgnoreInlineCode(false);
    assert.match(renderMarkdownHtml(sample), /<code>npm test<\/code>/);
  } finally {
    setIgnoreInlineCode(false);
    delete globalThis.window;
  }
});

test('outlineLeadLabel uses the opening words when prose has no heading', () => {
  assert.equal(outlineLeadLabel(''), '');
  assert.equal(outlineLeadLabel('   '), '');
  assert.equal(outlineLeadLabel('Ship it'), 'Ship it');
  assert.equal(outlineLeadLabel('发布完成。'), '发布完成');

  const chinese = outlineLeadLabel('已完成本版本同步、提交推送与 v0.4.1 Release 发布：后续还有说明');
  assert.equal(chinese, '已完成本版本同步、提交推送与…');

  const english = outlineLeadLabel('Please review the navigation fallback for unstructured replies today');
  assert.equal(english, 'Please review the navigation…');
});

test('formatTurnPlainText copies the user request and final model reply, and long prompts fold', () => {
  assert.equal(isLongUserPrompt('短问题'), false);
  assert.equal(isLongUserPrompt('x'.repeat(223)), false);
  assert.equal(isLongUserPrompt('line\n'.repeat(76)), true);
  assert.equal(isLongUserPrompt('x'.repeat(500)), true);

  const text = formatTurnPlainText({
    index: 9,
    user: { request: '第一行\n第二行' },
    items: [
      { kind: 'markdown', intermediate: true, text: 'intermediate tool chatter' },
      { kind: 'markdown', intermediate: false, text: '最终回复' },
      {
        kind: 'decision',
        decisionType: 'ask_question',
        questions: [{ question: '继续吗？', options: ['是', '否'] }],
        rawAnswer: '',
      },
    ],
  }, { userLabel: 'You · Turn #9', modelLabel: 'Assistant' });

  assert.match(text, /^You · Turn #9\n\n第一行\n第二行/);
  assert.equal(text.includes('intermediate tool chatter'), false);
  assert.match(text, /Assistant\n\n最终回复/);
  assert.match(text, /继续吗？\n- 是\n- 否/);

  const turn = {
    user: { request: '第一行\n第二行' },
    items: [
      { kind: 'markdown', intermediate: true, text: 'intermediate tool chatter' },
      { kind: 'markdown', intermediate: false, text: '最终回复' },
    ],
  };
  assert.equal(formatPromptPlainText(turn), '第一行\n第二行');
  assert.equal(formatResponsePlainText(turn), '最终回复');
  assert.equal(formatResponsePlainText({ user: { request: 'only prompt' }, items: [] }), '');
});

test('buildNormalizedView gives each /schedule wakeup its own turn', () => {
  assert.equal(scheduleLabelFromPrompt('[定时巡检 #2 / +11h] 再检查', 9), '定时巡检 #2');
  assert.equal(scheduleLabelFromPrompt('check the GPU', 3), '定时巡检 #3');

  const prompt1 = '[定时巡检 #1 / +1h] 检查训练';
  const prompt2 = '[定时巡检 #2 / +11h] 再检查一次';
  const steps = [
    {
      step_index: 1,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-11-26T09:00:00Z',
      content: '<USER_REQUEST>请你过 1 小时检查训练</USER_REQUEST>',
    },
    {
      step_index: 2,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-11-26T09:00:01Z',
      thinking: 'Set two timers.',
      content: '',
      tool_calls: [
        { name: 'schedule', args: { DurationSeconds: '3600', Prompt: prompt1 } },
        { name: 'schedule', args: { DurationSeconds: '39600', Prompt: prompt2 } },
      ],
    },
    {
      step_index: 3,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-11-26T09:00:02Z',
      content: 'Tool is running as a background task with task id: conv/task-11\nTask Description: Timer: 1h, Prompt: [定时巡检 #1 / +1h] 检查训练',
    },
    {
      step_index: 4,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-11-26T09:00:02Z',
      content: 'Tool is running as a background task with task id: conv/task-12\nTask Description: Timer: 11h, Prompt: [定时巡检 #2 / +11h] 再检查一次',
    },
    {
      step_index: 5,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-11-26T09:00:03Z',
      content: '两次定时巡检已设好',
    },
    {
      step_index: 6,
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: '2026-11-26T10:00:00Z',
      content: `The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-26T10:00:00Z sender=conv/task-11 priority=MESSAGE_PRIORITY_HIGH content=${prompt1}\n</SYSTEM_MESSAGE>`,
    },
    {
      step_index: 7,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-11-26T10:00:01Z',
      thinking: 'Checking now.',
      content: '正在拉取第 1 次巡检',
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'colab sessions' } }],
    },
    {
      step_index: 8,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-11-26T10:00:02Z',
      content: 'Command exited with code 0.\nCommand output:\nok',
    },
    {
      step_index: 9,
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: '2026-11-26T10:00:03Z',
      content: '<SYSTEM_MESSAGE>\nTask id "conv/task-11" finished with result: Command exited with code 0.\n</SYSTEM_MESSAGE>',
    },
    {
      step_index: 10,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-11-26T10:00:04Z',
      content: '### 定时巡检 #1 状态汇报\n\n一切正常',
    },
    {
      step_index: 11,
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: '2026-11-26T20:00:00Z',
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-26T20:00:00Z sender=conv/task-12 priority=MESSAGE_PRIORITY_HIGH content=${prompt2}\n</SYSTEM_MESSAGE>`,
    },
    {
      step_index: 12,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-11-26T20:00:04Z',
      content: '### 定时巡检 #2 状态汇报\n\nTask 1 已完成',
    },
  ];

  const view = buildNormalizedView(steps);
  assert.equal(view.turns.length, 3);
  assert.equal(view.turns[0].index, 1);
  assert.equal(view.turns[0].kind, undefined);
  assert.equal(view.turns[0].user.request, '请你过 1 小时检查训练');
  const setupMd = view.turns[0].items.filter((item) => item.kind === 'markdown');
  assert.equal(setupMd.at(-1).intermediate, false);
  assert.match(setupMd.at(-1).text, /已设好/);

  assert.equal(view.turns[1].kind, 'schedule');
  assert.equal(view.turns[1].scheduleLabel, '定时巡检 #1');
  assert.equal(view.turns[1].user.request, prompt1);
  const report1 = view.turns[1].items.filter((item) => item.kind === 'markdown');
  assert.equal(report1[0].intermediate, true);
  assert.equal(report1[1].intermediate, false);
  assert.match(report1[1].text, /状态汇报/);
  assert.equal(view.turns[1].items.some((item) => item.kind === 'system' && /定时巡检 #1/.test(item.text)), false);
  assert.equal(view.turns[1].items.some((item) => item.kind === 'system' && /finished with result/.test(item.text)), true);

  assert.equal(view.turns[2].kind, 'schedule');
  assert.equal(view.turns[2].scheduleLabel, '定时巡检 #2');
  assert.equal(view.turns[2].items.find((item) => item.kind === 'markdown').intermediate, false);

  const followed = buildNormalizedView([
    ...steps,
    {
      step_index: 13,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-11-26T21:00:00Z',
      content: '<USER_REQUEST>收敛情况怎么样了</USER_REQUEST>',
    },
    {
      step_index: 14,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-11-26T21:00:01Z',
      content: '收敛正常',
    },
  ]);
  assert.equal(followed.turns[3].index, 2);
  assert.equal(followed.turns[3].kind, undefined);
  assert.equal(followed.turns[3].user.request, '收敛情况怎么样了');
  assert.equal(followed.turns[3].items.find((item) => item.kind === 'markdown').intermediate, false);

  const orphan = buildNormalizedView([
    {
      step_index: 1,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-11-26T09:00:00Z',
      content: '<USER_REQUEST>看看进度</USER_REQUEST>',
    },
    {
      step_index: 2,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-11-26T09:00:01Z',
      content: '进度正常',
    },
    {
      step_index: 3,
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: '2026-11-26T18:00:00Z',
      content: '<SYSTEM_MESSAGE>\n[Message] sender=conv/task-9 priority=MESSAGE_PRIORITY_HIGH content=[定时巡检 #4 / +16h] 晨间汇总\n</SYSTEM_MESSAGE>',
    },
    {
      step_index: 4,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-11-26T18:00:04Z',
      content: '晨间汇总：已完成',
    },
  ]);
  assert.equal(orphan.turns.length, 2);
  assert.equal(orphan.turns[0].items.find((item) => item.kind === 'markdown').intermediate, false);
  assert.equal(orphan.turns[1].scheduleLabel, '定时巡检 #4');
  assert.equal(orphan.turns[1].user.request, '[定时巡检 #4 / +16h] 晨间汇总');
});

function sidebarGroup(key, sessions) {
  const latestUpdatedAt = sessions.reduce((max, item) => Math.max(max, item.updatedAt || 0), 0);
  return { key, label: key, latestUpdatedAt, items: sessions.map((item) => ({ ...item })) };
}

function sidebarKeys(groups, order) {
  return sortGroupsBySidebarOrder(groups, order).map((group) => ({
    key: group.key,
    ids: group.items.map((item) => item.id),
  }));
}

test('an isolated-worktree subagent keeps its parent project instead of its worktree folder', () => {
  const parent = {
    id: '2fbbf2a9-a486-4441-a0d7-e53995a052d7',
    title: 'Cross-Embodiment Action Redirection Pipeline Analysis',
    projectName: 'ActionRecontructionProject',
    workspaceUri: 'E:/Projects/ActionRecontructionProject',
    parentConversationId: '',
  };
  const child = {
    id: '7bf72ffc-cc53-43dc-8995-4d1f6a2c4799',
    title: 'Subagent (self)',
    projectName: 'subagent-Isolated-Windows-Repro-Runner-self-2c865747',
    workspaceUri: 'C:/Users/24017/.gemini/antigravity-cli/worktrees/2fbbf2a9-a486-4441-a0d7-e53995a052d7/subagent-Isolated-Windows-Repro-Runner-self-2c865747',
    parentConversationId: parent.id,
  };
  assert.equal(isIsolatedSubagentLocation(child.projectName), true);
  assert.equal(isIsolatedSubagentLocation(child.workspaceUri), true);
  inheritSubagentProjectLabels([parent, child], (item) => item.projectName);
  assert.equal(child.projectName, 'ActionRecontructionProject');

  const orphan = {
    id: 'orphan-sub',
    projectName: 'subagent-Isolated-Windows-missing-parent',
    workspaceUri: 'C:/Users/24017/.gemini/antigravity-cli/worktrees/missing/subagent-Isolated-Windows-missing-parent',
    parentConversationId: 'missing-parent',
  };
  inheritSubagentProjectLabels([orphan], (item) => item.projectName);
  assert.equal(orphan.projectName, 'subagent-Isolated-Windows-missing-parent');
});

test('sidebar order stays fixed after open and new projects insert at the top', () => {
  const order = createSidebarOrder();
  const opened = [
    sidebarGroup('A', [{ id: 'x', updatedAt: 300 }, { id: 'x2', updatedAt: 100 }]),
    sidebarGroup('B', [{ id: 'y', updatedAt: 200 }]),
    sidebarGroup('Unassigned', [{ id: 'u', updatedAt: 9999 }]),
  ];
  noteSidebarRoster(opened, order);
  assert.deepEqual(sidebarKeys(opened, order), [
    { key: 'A', ids: ['x', 'x2'] },
    { key: 'B', ids: ['y'] },
    { key: 'Unassigned', ids: ['u'] },
  ]);

  const racing = [
    sidebarGroup('B', [{ id: 'y', updatedAt: 5000 }]),
    sidebarGroup('A', [{ id: 'x2', updatedAt: 4000 }, { id: 'x', updatedAt: 300 }]),
    sidebarGroup('Unassigned', [{ id: 'u', updatedAt: 9999 }]),
  ];
  noteSidebarRoster(racing, order);
  assert.deepEqual(sidebarKeys(racing, order), [
    { key: 'A', ids: ['x', 'x2'] },
    { key: 'B', ids: ['y'] },
    { key: 'Unassigned', ids: ['u'] },
  ]);

  const withNewProject = [
    ...racing,
    sidebarGroup('C', [{ id: 'z', updatedAt: 1 }]),
  ];
  noteSidebarRoster(withNewProject, order);
  assert.deepEqual(sidebarKeys(withNewProject, order).map((group) => group.key), ['C', 'A', 'B', 'Unassigned']);

  const withNewSession = [
    sidebarGroup('C', [{ id: 'z', updatedAt: 1 }]),
    sidebarGroup('A', [{ id: 'x3', updatedAt: 8000 }, { id: 'x', updatedAt: 300 }, { id: 'x2', updatedAt: 4000 }]),
    sidebarGroup('B', [{ id: 'y', updatedAt: 5000 }]),
    sidebarGroup('Unassigned', [{ id: 'u', updatedAt: 9999 }]),
  ];
  noteSidebarRoster(withNewSession, order);
  assert.deepEqual(sidebarKeys(withNewSession, order), [
    { key: 'A', ids: ['x3', 'x', 'x2'] },
    { key: 'C', ids: ['z'] },
    { key: 'B', ids: ['y'] },
    { key: 'Unassigned', ids: ['u'] },
  ]);

  const withTwoNewSessions = [
    sidebarGroup('C', [{ id: 'z', updatedAt: 1 }]),
    sidebarGroup('A', [
      { id: 'x4', updatedAt: 6000 },
      { id: 'x5', updatedAt: 9000 },
      { id: 'x3', updatedAt: 8000 },
      { id: 'x', updatedAt: 300 },
      { id: 'x2', updatedAt: 4000 },
    ]),
    sidebarGroup('B', [{ id: 'y', updatedAt: 5000 }]),
    sidebarGroup('Unassigned', [{ id: 'u', updatedAt: 9999 }]),
  ];
  noteSidebarRoster(withTwoNewSessions, order);
  assert.deepEqual(sidebarKeys(withTwoNewSessions, order), [
    { key: 'A', ids: ['x5', 'x4', 'x3', 'x', 'x2'] },
    { key: 'C', ids: ['z'] },
    { key: 'B', ids: ['y'] },
    { key: 'Unassigned', ids: ['u'] },
  ]);

  noteSidebarRoster([], order);
  assert.deepEqual(order.projects, ['A', 'C', 'B', 'Unassigned']);

  assert.equal(moveSidebarProject(order, 'B', 'C'), true);
  assert.deepEqual(order.projects, ['A', 'B', 'C', 'Unassigned']);
  assert.equal(moveSidebarProject(order, 'A', 'Unassigned'), true);
  assert.deepEqual(order.projects, ['B', 'C', 'A', 'Unassigned']);
  assert.equal(moveSidebarProject(order, 'Unassigned', 'B'), false);
  noteSidebarRoster([
    sidebarGroup('B', [{ id: 'y', updatedAt: 1 }]),
    sidebarGroup('D', [{ id: 'd', updatedAt: 9 }]),
    sidebarGroup('C', [{ id: 'z', updatedAt: 1 }]),
    sidebarGroup('A', [{ id: 'x', updatedAt: 1 }]),
    sidebarGroup('Unassigned', [{ id: 'u', updatedAt: 1 }]),
  ], order);
  assert.deepEqual(order.projects, ['D', 'B', 'C', 'A', 'Unassigned']);

  noteSidebarRoster([
    sidebarGroup('B', [{ id: 'y', updatedAt: 1 }]),
    sidebarGroup('D', [{ id: 'd', updatedAt: 9 }]),
    sidebarGroup('C', [{ id: 'z', updatedAt: 1 }, { id: 'z2', updatedAt: 50, isSubagent: false }]),
    sidebarGroup('A', [{ id: 'x', updatedAt: 1 }, { id: 'x9', updatedAt: 80, isSubagent: true }]),
    sidebarGroup('Unassigned', [{ id: 'u', updatedAt: 1 }, { id: 'u2', updatedAt: 90 }]),
  ], order);
  assert.deepEqual(order.projects, ['C', 'D', 'B', 'A', 'Unassigned']);
  assert.deepEqual(order.sessions.get('C'), ['z2', 'z']);
});

test('reading a session clears it, and a finished run does not light the project again', () => {
  const now = 1_700_000_000_000;
  const watched = nextConversationReadState({
    steps: 852,
    running: true,
    viewed: true,
    prevSeen: 800,
    wasUnread: true,
    now,
  });
  assert.equal(watched.unread, false);
  assert.equal(watched.seen, 852);
  assert.equal(watched.trackRunning, true);

  const stoppedAfterReading = nextConversationReadState({
    steps: 852,
    running: false,
    viewed: false,
    wasRunning: true,
    prevSeen: watched.seen,
    wasUnread: false,
    now,
  });
  assert.equal(stoppedAfterReading.unread, false);
  assert.equal(stoppedAfterReading.seen, 852);

  const grewAfterLeaving = nextConversationReadState({
    steps: 860,
    running: false,
    viewed: false,
    wasRunning: true,
    prevSeen: 852,
    wasUnread: false,
    now,
  });
  assert.equal(grewAfterLeaving.unread, true);
  assert.equal(grewAfterLeaving.seen, 852);

  const staleBadge = nextConversationReadState({
    steps: 498,
    running: false,
    viewed: false,
    wasRunning: false,
    prevSeen: 498,
    wasUnread: true,
    now,
  });
  assert.equal(staleBadge.unread, false);

  const fresh = nextConversationReadState({
    steps: 12,
    running: false,
    viewed: false,
    prevSeen: undefined,
    wasUnread: false,
    updatedAt: now - 60_000,
    now,
  });
  assert.equal(fresh.unread, true);
  assert.equal(fresh.seen, 0);
  const freshStillUnread = nextConversationReadState({
    steps: 12,
    running: false,
    viewed: false,
    prevSeen: fresh.seen,
    wasUnread: true,
    updatedAt: now - 60_000,
    now,
  });
  assert.equal(freshStillUnread.unread, true);
  assert.equal(freshStillUnread.seen, 0);

  const oldArrival = nextConversationReadState({
    steps: 40,
    running: false,
    viewed: false,
    prevSeen: undefined,
    wasUnread: false,
    updatedAt: now - 6 * 60 * 1000,
    now,
  });
  assert.equal(oldArrival.unread, false);
  assert.equal(oldArrival.seen, 40);
});

test('a subagent result stays read and does not light Unread', () => {
  const now = 1_700_000_000_000;
  const freshSub = nextConversationReadState({
    steps: 40,
    running: false,
    viewed: false,
    prevSeen: undefined,
    wasUnread: false,
    updatedAt: now - 30_000,
    now,
    stayRead: true,
  });
  assert.equal(freshSub.unread, false);
  assert.equal(freshSub.seen, 40);

  const finishedSub = nextConversationReadState({
    steps: 80,
    running: false,
    viewed: false,
    wasRunning: true,
    prevSeen: 70,
    wasUnread: false,
    now,
    stayRead: true,
  });
  assert.equal(finishedSub.unread, false);
  assert.equal(finishedSub.seen, 80);
  assert.equal(finishedSub.trackRunning, false);

  const cleared = nextConversationReadState({
    steps: 80,
    running: false,
    viewed: false,
    prevSeen: 0,
    wasUnread: true,
    now,
    stayRead: true,
  });
  assert.equal(cleared.unread, false);
  assert.equal(cleared.seen, 80);
  assert.equal(cleared.changed, true);
});

test('project highlight follows visible sessions, not hidden older ones or collapsed subagents', () => {
  const unreadIds = new Set(['recent', 'older', 'sub']);
  const sessions = [
    { id: 'recent' },
    { id: 'older' },
    { id: 'sub' },
  ];
  assert.equal(folderShowsUnread(sessions, {
    unreadIds,
    runningIds: [],
    activeId: '',
    countableIds: ['recent'],
  }), true);
  assert.equal(folderShowsUnread(sessions, {
    unreadIds,
    runningIds: [],
    activeId: 'recent',
    countableIds: ['recent'],
  }), false);
  assert.equal(folderShowsUnread(sessions, {
    unreadIds,
    runningIds: [],
    activeId: '',
    countableIds: ['visible-read'],
  }), false);
  assert.equal(folderShowsUnread(sessions, {
    unreadIds,
    runningIds: ['recent'],
    activeId: '',
    countableIds: ['recent'],
  }), false);
});

test('fit columns wrap one long cell instead of letting it set the column', () => {
  const longNote = 'pick up the black bowl between the plate and the ramekin and place it on the plate';
  const layout = optimizeTableColumnWidths([
    [
      { text: 'suite', isHeader: true },
      { text: 'id', isHeader: true },
      { text: 'instruction', isHeader: true },
      { text: 'rate', isHeader: true },
    ],
    ['spatial', 'T00', longNote, '90% (9/10)'],
    ['spatial', 'T01', 'pick up the black bowl next to the ramekin and place it on the plate', '100% (10/10)'],
    ['spatial', 'T04', 'pick up the black bowl in the top drawer of the wooden cabinet and place it on the plate', '60% (6/10)'],
    ['spatial', 'T09', 'pick up the black bowl on the wooden cabinet and place it on the plate', '100% (10/10)'],
  ], {
    maxTableWidth: 760,
    fontSize: 14,
    lineHeight: 22,
    cellHorizontalPadding: 24,
    compactness: 0.12,
  });

  const natural = defaultHeuristicMeasureText(longNote, 14);
  const [suite, id, instruction, rate] = layout.columnContentWidths;
  assert.ok(layout.totalTableWidth <= 760 + 1, `table wider than pane: ${layout.totalTableWidth}`);
  assert.equal(layout.requiresHorizontalScroll, false);
  assert.ok(instruction < natural, `instruction ${instruction} exceeded natural ${natural}`);
  assert.ok(instruction > 280, `instruction ${instruction} stayed too narrow`);
  assert.ok(suite < 100 && id < 70, `short columns grew: ${layout.columnContentWidths.join(',')}`);
  assert.ok(rate < instruction * 0.35, `rate ${rate} tracked the long instruction ${instruction}`);
});

test('uniform table columns stay near each other instead of collapsing to the minimum', () => {
  const layout = optimizeTableColumnWidths([
    ['alpha', 'bravo', 'charlie'],
    ['alpha', 'bravo', 'charlie'],
    ['alpha', 'bravo', 'charlie'],
  ], {
    maxTableWidth: 900,
    fontSize: 14,
    lineHeight: 22,
    cellHorizontalPadding: 24,
  });
  const widths = layout.columnContentWidths;
  const natural = ['alpha', 'bravo', 'charlie'].map((word) => defaultHeuristicMeasureText(word, 14));
  const naturalRatio = Math.max(...natural) / Math.min(...natural);
  const widthRatio = Math.max(...widths) / Math.min(...widths);
  widths.forEach((width, index) => {
    assert.ok(width > natural[index], `column ${index} stayed at content width ${width}, natural ${natural[index].toFixed(1)}`);
  });
  assert.ok(Math.abs(widthRatio - naturalRatio) < 0.08, `columns lost their proportion: ${widths.join(',')} vs ${natural.map((n) => n.toFixed(1)).join(',')}`);
  assert.ok(Math.abs(layout.totalTableWidth - 900) < 2, `table did not fill the pane: ${layout.totalTableWidth}`);
  assert.deepEqual(layout.estimatedRowLineCounts, [1, 1, 1]);
});

test('a short table grows to the pane when every column already fits', () => {
  const layout = optimizeTableColumnWidths([
    ['Platform', 'Architecture / minimum OS', 'Backend'],
    ['Windows', 'x64', 'Vulkan (vk)'],
    ['Linux', 'x86-64, glibc 2.28+', 'Vulkan (vk)'],
    ['macOS', 'Apple Silicon (ARM64), macOS 15+', 'Metal (metal)'],
  ], {
    maxTableWidth: 820,
    fontSize: 15,
    lineHeight: 24,
    cellHorizontalPadding: 24,
  });
  assert.equal(layout.requiresHorizontalScroll, false);
  assert.ok(Math.abs(layout.totalTableWidth - 820) < 2, `table stayed narrow: ${layout.totalTableWidth}`);
  assert.ok(layout.columnContentWidths[2] > layout.columnContentWidths[0]);
});

test('agy-preview update installs a newer release and leaves unrelated files out', async () => {
  assert.equal(compareVersions('0.4.2', '0.4.3'), -1);
  assert.equal(compareVersions('v0.4.3', '0.4.3'), 0);
  assert.equal(decideUpdate('0.4.2', '0.4.3'), 'upgrade');
  assert.equal(decideUpdate('0.4.3', '0.4.3'), 'current');
  assert.equal(decideUpdate('0.4.4', '0.4.3'), 'ahead');
  assert.match(tagArchiveUrl('v0.4.3'), /\/archive\/refs\/tags\/v0\.4\.3\.tar\.gz$/);

  const root = mkdtempSync(join(tmpdir(), 'agy-update-'));
  const srcParent = join(root, 'src-parent');
  const src = join(srcParent, 'antigravity-session-preview-9.9.9');
  const install = join(root, 'install');
  const binDir = join(root, 'bin');
  const archive = join(root, 'release.tar.gz');
  try {
    mkdirSync(join(src, 'scripts'), { recursive: true });
    mkdirSync(join(src, 'public', 'js'), { recursive: true });
    mkdirSync(join(src, 'tests'), { recursive: true });
    writeFileSync(join(src, 'plugin.json'), JSON.stringify({ version: '9.9.9' }));
    writeFileSync(join(src, 'scripts', 'hook-sync.mjs'), 'export const hook = true;\n');
    writeFileSync(join(src, 'public', 'js', 'app.js'), 'export const fresh = true;\n');
    writeFileSync(join(src, 'tests', 'secret.txt'), 'do not install');
    mkdirSync(join(install, 'public', 'js'), { recursive: true });
    writeFileSync(join(install, 'plugin.json'), JSON.stringify({ version: '0.1.0' }));
    writeFileSync(join(install, 'public', 'js', 'stale.js'), 'old');
    execFileSync('tar', ['-czf', archive, '-C', srcParent, 'antigravity-session-preview-9.9.9']);
    const bytes = readFileSync(archive);
    const result = await runPluginUpdate({
      installRoot: install,
      binDir,
      fetchImpl: async (url) => {
        if (String(url).includes('api.github.com')) {
          return { ok: true, status: 200, json: async () => ({ tag_name: 'v9.9.9' }) };
        }
        return { ok: true, status: 200, arrayBuffer: async () => bytes };
      },
    });
    assert.equal(result.action, 'upgrade');
    assert.equal(result.localVersion, '0.1.0');
    assert.equal(result.remoteVersion, '9.9.9');
    assert.match(readFileSync(join(install, 'plugin.json'), 'utf-8'), /9\.9\.9/);
    assert.match(readFileSync(join(install, 'public', 'js', 'app.js'), 'utf-8'), /fresh/);
    assert.equal(existsSync(join(install, 'scripts', 'hook-sync.mjs')), true);
    assert.equal(existsSync(join(install, 'public', 'js', 'stale.js')), false);
    assert.equal(existsSync(join(install, 'tests', 'secret.txt')), false);
    assert.equal(existsSync(join(binDir, 'agy-preview')), true);

    const same = await runPluginUpdate({
      installRoot: install,
      binDir,
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ tag_name: 'v9.9.9' }) }),
    });
    assert.equal(same.action, 'current');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the latest /btw card is the one that stays open', () => {
  assert.equal(pickLatestBtwKey([
    { key: 'cmd:1:old', time: 10 },
    { key: 'cmd:2:new', time: 30 },
    { key: 'note:manual', time: 20 },
  ]), 'cmd:2:new');
  assert.equal(pickLatestBtwKey([
    { key: 'cmd:0:first', time: 0 },
    { key: 'note:later', time: 0 },
  ]), 'note:later');
});

test('a saved /btw keeps the question, answer, and fork id', () => {
  const turn = buildBtwSavedTurn({
    question: 'Why did the last edit fail?',
    answer: 'The selector missed the button.',
    noteId: 'btw-11111111-2222-4333-8444-555555555555',
    toolCount: 3,
    durationText: '12s',
    status: 'success',
  });
  assert.equal(turn.scheduleLabel, '/btw');
  assert.equal(turn.user.request, 'Why did the last edit fail?');
  assert.equal(turn.items[0].text, 'The selector missed the button.');
  assert.equal(turn.stats.toolCount, 3);
  assert.equal(btwForkConversationId(turn.btw.noteId), '11111111-2222-4333-8444-555555555555');
  assert.equal(btwForkConversationId('btw-1700000000000-ab12'), '');
});

test('saved turns keep the full interaction and can be listed again', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-saved-turns-'));
  try {
    const store = new SavedTurnStore({ dir });
    const summary = store.create({
      conversationId: 'conv-1',
      flavor: 'antigravity-cli',
      conversationTitle: 'Poster edits',
      projectName: 'ChengzhuUwU.github.io',
      turn: {
        id: 'turn-4',
        index: 2,
        user: { request: 'Fix the poster spacing', mentions: [], metadataBlocks: [] },
        items: [
          { kind: 'thinking', text: 'Looking at the layout.' },
          {
            kind: 'tool_group',
            tools: [{ name: 'view_file', args: { Path: 'poster.html' }, outputPreview: { text: '<main>', truncated: false, totalLength: 6 } }],
          },
          { kind: 'markdown', intermediate: false, text: 'Updated the spacing.' },
        ],
      },
    });
    assert.match(summary.id, /^st-/);
    assert.equal(summary.promptPreview, 'Fix the poster spacing');
    assert.equal(store.list().length, 1);

    const loaded = store.get(summary.id);
    assert.equal(loaded.turn.items[1].tools[0].name, 'view_file');
    assert.equal(loaded.turn.items[1].tools[0].args.Path, 'poster.html');
    assert.equal(loaded.turn.items[2].text, 'Updated the spacing.');
    assert.equal(loaded.conversationTitle, 'Poster edits');

    const again = new SavedTurnStore({ dir });
    assert.equal(again.list()[0].id, summary.id);
    assert.equal(again.delete(summary.id), true);
    assert.equal(again.list().length, 0);
    assert.equal(again.get(summary.id), null);
    assert.throws(() => again.delete('../index'), /invalid saved turn id/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('native file picker chooses the OS dialog and hides a missing Linux tool', async () => {
  assert.deepEqual(pickerCandidates('win32').map((item) => item.id), ['powershell']);
  assert.deepEqual(pickerCandidates('darwin').map((item) => item.id), ['osascript']);
  assert.deepEqual(pickerCandidates('linux').map((item) => item.id), ['zenity', 'kdialog', 'qarma', 'yad']);
  assert.deepEqual(pickerCandidates('freebsd'), []);

  const powershell = buildPickerLaunch('powershell');
  assert.equal(powershell.command, 'powershell.exe');
  assert.ok(powershell.args.includes('-STA'));
  assert.match(powershell.args.at(-1), /OpenFileDialog/);

  const mac = buildPickerLaunch('osascript');
  assert.equal(mac.command, 'osascript');
  assert.match(mac.args[1], /choose file/);

  const kde = buildPickerLaunch('kdialog');
  assert.equal(kde.args[0], '--title');
  assert.ok(kde.args.includes('--getopenfilename'));

  assert.equal(cleanPickedPath('  "/tmp/a.md"\n'), '/tmp/a.md');
  assert.deepEqual(interpretPickerOutput({ code: 1, stdout: '' }), { available: true, canceled: true, path: '' });
  assert.deepEqual(interpretPickerOutput({ code: -1, stdout: '', errorCode: 'ENOENT' }), { available: false, canceled: false, path: '' });

  const none = await resolveNativeFilePicker('linux', async () => false);
  assert.equal(none, null);
  const kdeOnly = await resolveNativeFilePicker('linux', async (command) => command === 'kdialog');
  assert.equal(kdeOnly.id, 'kdialog');

  function scriptedSpawn(stdout, code) {
    return () => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = { resume() {} };
      queueMicrotask(() => {
        if (stdout) child.stdout.emit('data', Buffer.from(stdout));
        child.emit('close', code);
      });
      return child;
    };
  }

  const picked = await runNativeFilePicker({
    platform: 'linux',
    exists: async (command) => command === 'zenity',
    spawnImpl: scriptedSpawn('/home/me/notes.md\n', 0),
  });
  assert.equal(picked.provider, 'zenity');
  assert.equal(picked.path, '/home/me/notes.md');
  assert.equal(picked.canceled, false);

  const canceled = await runNativeFilePicker({
    platform: 'darwin',
    exists: async () => true,
    spawnImpl: scriptedSpawn('', 1),
  });
  assert.equal(canceled.canceled, true);
  assert.equal(canceled.path, '');
});

test('PDF export builds a print page and a headless print command', () => {
  const session = pdfPageParams({ kind: 'session', conv: 'conv-1', flavor: 'antigravity-cli' });
  assert.equal(session.get('pdf'), '1');
  assert.equal(session.get('conv'), 'conv-1');
  assert.equal(session.get('flavor'), 'antigravity-cli');
  const preview = pdfPageParams({ kind: 'preview', preview: 'doc-1' });
  assert.equal(preview.get('preview'), 'doc-1');
  assert.equal(pdfPageParams({ kind: 'preview' }), null);
  const file = pdfPageParams({ kind: 'file', filePath: 'C:\\docs\\note.md', base: 'C:\\docs' });
  assert.equal(file.get('pdfFile'), 'C:\\docs\\note.md');
  assert.equal(file.get('pdfBase'), 'C:\\docs');
  const btw = pdfPageParams({ kind: 'btw', conv: 'conv-1', flavor: 'antigravity-cli' });
  assert.equal(btw.get('pdfBtw'), '1');
  assert.equal(btw.get('conv'), 'conv-1');
  const styled = pdfPageParams({
    kind: 'session',
    conv: 'conv-1',
    prefs: { theme: 'dark', palette: 'slate', lang: 'zh', source: '1', width: 'wide', tables: 'expand', ignoreInlineCode: '1', prose: 'serif', proseCjk: 'kai' },
  });
  assert.equal(styled.get('pdfTheme'), 'dark');
  assert.equal(styled.get('pdfPalette'), 'slate');
  assert.equal(styled.get('pdfLang'), 'zh');
  assert.equal(styled.get('pdfSource'), '1');
  assert.equal(styled.get('pdfWidth'), 'wide');
  assert.equal(styled.get('pdfTables'), 'expand');
  assert.equal(styled.get('pdfInlineCode'), '1');
  assert.equal(styled.get('pdfProse'), 'serif');
  assert.equal(styled.get('pdfProseCjk'), 'kai');

  const args = headlessPdfArgs(
    'http://127.0.0.1:19420/?pdf=1&preview=doc-1',
    'C:\\Temp\\out.pdf',
    'C:\\Temp\\profile',
    { virtualTimeBudgetMs: 5000 },
  );
  assert.equal(args[0], '--headless=new');
  assert.ok(args.includes('--print-to-pdf=C:\\Temp\\out.pdf'));
  assert.ok(args.includes('--user-data-dir=C:\\Temp\\profile'));
  assert.ok(args.includes('--virtual-time-budget=5000'));
  assert.ok(args.includes('--no-pdf-header-footer'));
  assert.equal(args.at(-1), 'http://127.0.0.1:19420/?pdf=1&preview=doc-1');
  assert.equal(sanitizePdfFilename('report: part 1/2?.pdf'), 'report_ part 1_2_.pdf');
  assert.equal(sanitizePdfFilename(''), 'preview.pdf');
});

test('consecutive inspections show only their newest turn by default', () => {
  const turn = (id, kind = 'user') => ({ id, kind, scheduleLabel: kind === 'schedule' ? `定时巡检 #${id}` : '', items: [] });
  const turns = [
    turn('u1'), turn('s1', 'schedule'), turn('s2', 'schedule'), turn('s3', 'schedule'),
    turn('u2'), turn('s4', 'schedule'), turn('s5', 'schedule'), turn('s6', 'schedule'),
    turn('u3'), turn('s7', 'schedule'),
  ];
  const closed = planInspectionGroups(turns);
  assert.deepEqual(closed.units.map((unit) => unit.type === 'inspection' ? `group:${unit.id}:${unit.count}` : unit.turn.id), [
    'u1', 'group:inspections-s1:2', 's3', 'u2', 'group:inspections-s4:2', 's6', 'u3', 's7',
  ]);
  assert.deepEqual(closed.groups.map((group) => group.count), [2, 2]);

  const opened = planInspectionGroups(turns, new Set(['inspections-s1', 'inspections-s4']));
  assert.deepEqual(opened.units.map((unit) => unit.type === 'inspection' ? `group:${unit.id}` : unit.turn.id), [
    'u1', 'group:inspections-s1', 's1', 's2', 's3', 'u2', 'group:inspections-s4', 's4', 's5', 's6', 'u3', 's7',
  ]);
});

test('fullscreen diagram and image modals paint above preview windows', () => {
  const css = readFileSync(join(process.cwd(), 'public', 'styles.css'), 'utf8');
  const zIndex = (selector) => {
    const block = css.match(new RegExp(`${selector.replace(/[.#]/g, '\\$&')}\\s*\\{([^}]*)\\}`));
    return Number(block?.[1].match(/z-index:\s*(\d+)/)?.[1]);
  };
  const modal = zIndex('.modal-backdrop');
  const floatLayer = zIndex('#float-layer');
  assert.ok(Number.isFinite(modal) && Number.isFinite(floatLayer), 'expected z-index rules');
  // A link preview can cover the whole page, and the zoom modals open from inside it.
  assert.ok(modal > floatLayer, `modal ${modal} must paint above #float-layer ${floatLayer}`);
});

test('SSE clients coalesce frames under backpressure instead of buffering every update', () => {
  const res = new EventEmitter();
  res.destroyed = false;
  res.writableEnded = false;
  res.finished = false;
  res.writableLength = 0;
  res.writes = [];
  res.destroyedByClient = false;
  res.destroy = () => { res.destroyedByClient = true; res.destroyed = true; };
  let writesOk = false;
  res.write = (frame) => {
    res.writes.push(frame);
    return writesOk;
  };
  let dropped = 0;
  const client = new SseClient(res, { onDrop: () => { dropped += 1; } });

  // The first megabyte frame fills the socket; subsequent updates stay coalesced
  // to one newest frame per event type instead of piling up in the response queue.
  client.send('transcript', 'transcript-1');
  assert.deepEqual(res.writes, ['transcript-1']);
  assert.equal(client.backedUp, true);
  for (let i = 2; i <= 200; i++) {
    client.send('transcript', `transcript-${i}`);
  }
  client.send('hook', 'hook-1');
  client.send('hook', 'hook-2');
  assert.equal(client.pending.size, 2);
  assert.equal(client.pending.get('transcript'), 'transcript-200');
  assert.equal(client.pending.get('hook'), 'hook-2');

  // Drain still applies backpressure: only the first queued frame is attempted.
  res.writes = [];
  res.writableLength = 8 * 1024 * 1024;
  res.emit('drain');
  assert.deepEqual(res.writes, ['transcript-200']);
  assert.equal(client.backedUp, true);
  assert.equal(client.pending.size, 1);
  assert.equal(client.pending.get('hook'), 'hook-2');

  // Once the socket drains again the latest remaining state is delivered.
  writesOk = true;
  res.writableLength = 0;
  res.writes = [];
  res.emit('drain');
  assert.deepEqual(res.writes, ['hook-2']);
  assert.equal(client.backedUp, false);
  assert.equal(client.pending.size, 0);

  // A heartbeat is skipped while blocked, and a healthy client receives it.
  writesOk = false;
  client.send('transcript', 'transcript-201');
  res.writes = [];
  client.ping();
  assert.deepEqual(res.writes, []);
  client.close();
  assert.equal(client.pending.size, 0);
  assert.equal(dropped, 1);
  assert.equal(res.destroyedByClient, true);
  client.close();
  assert.equal(dropped, 1);
});

test('SSE client drops when its response buffer exceeds the safety cap', () => {
  const res = new EventEmitter();
  res.destroyed = false;
  res.writableEnded = false;
  res.finished = false;
  res.writableLength = SSE_MAX_BUFFERED_BYTES + 1;
  res.destroy = () => { res.destroyed = true; };
  let dropped = 0;
  const client = new SseClient(res, { onDrop: () => { dropped += 1; } });
  client.send('transcript', 'too-large');
  assert.equal(client.closed, true);
  assert.equal(dropped, 1);
  assert.equal(res.destroyed, true);
});

test('extra session tools read tasks, artifacts, agents, quota payloads, and render their panels', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'amp-tools-'));
  try {
    // Conversation folder artifacts: Markdown by default; media with includeMedia.
    writeFileSync(join(tmp, 'report.md'), '# Report\n');
    writeFileSync(join(tmp, 'report.md.metadata.json'), JSON.stringify({ summary: 'Final report', userFacing: true }));
    writeFileSync(join(tmp, 'preview.png'), 'png');
    writeFileSync(join(tmp, 'clip.mp4'), 'mp4');
    const mdOnly = listArtifacts(tmp);
    assert.deepEqual(mdOnly.map((item) => item.filename), ['report.md']);
    const allArtifacts = listArtifacts(tmp, { includeMedia: true });
    assert.deepEqual(allArtifacts.map((item) => item.filename).sort(), ['clip.mp4', 'preview.png', 'report.md']);
    assert.equal(allArtifacts.find((item) => item.filename === 'report.md').metadata.summary, 'Final report');

    // Background task logs + step metadata.
    mkdirSync(join(tmp, '.system_generated', 'tasks'), { recursive: true });
    writeFileSync(join(tmp, '.system_generated', 'tasks', 'task-7.log'), '');
    writeFileSync(join(tmp, '.system_generated', 'tasks', 'task-42.log'), 'first line\nsecond line\n');
    const taskListing = listConversationTasks(tmp, { tailLimit: 120 });
    assert.equal(taskListing.total, 2);
    const task42 = taskListing.tasks.find((task) => task.id === 'task-42');
    assert.equal(task42.step, 42);
    assert.match(task42.tail, /first line/);
    assert.match(task42.tail, /second line/);

    // Workspace custom agents are discovered from .agents/agents/<name>/agent.md.
    const agentDir = join(tmp, '.agents', 'agents', 'reviewer');
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, 'agent.md'), '---\nname: code-reviewer\ndescription: Reviews diffs for edge cases\n---\nBody\n');
    const agents = listCustomAgents(tmp);
    const reviewer = agents.find((agent) => agent.name === 'code-reviewer');
    assert.ok(reviewer);
    assert.equal(reviewer.scope, 'workspace');
    assert.match(reviewer.description, /Reviews diffs/);

    // Settings summary is always safe to read even when keys are absent.
    const settings = getCliSettingsSummary('antigravity-cli', tmp);
    assert.equal(typeof settings.available, 'boolean');
    assert.equal(typeof settings.workspaceTrusted, 'boolean');

    // edit_file Edits batches keep every hunk for the /diff panel.
    const edited = buildNormalizedView([
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>Fix it</USER_REQUEST>' },
      {
        step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '',
        tool_calls: [{
          name: 'edit_file',
          args: { Path: 'src/a.js', Edits: [{ Target: 'old-1', Replacement: 'new-1' }, { Target: 'old-2', Replacement: 'new-2' }] },
        }],
      },
      { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'Done' },
    ]);
    const editTool = edited.turns[0].items.find((item) => item.kind === 'tool_group').tools[0];
    assert.equal(editTool.diff.edits.length, 2);
    assert.equal(editTool.diff.before, 'old-1');
    assert.equal(editTool.diff.after, 'new-1');

    const view = {
      turns: [
        {
          id: 'turn-1', index: 1, createdAt: '2026-12-20T10:00:00Z',
          items: [
            {
              kind: 'tool_group',
              tools: [
                { name: 'edit_file', status: 'done', stepIndex: 1, targetFile: 'src/a.js', diff: editTool.diff },
                {
                  name: 'run_command', status: 'running', stepIndex: 2, resultStepIndex: 3,
                  args: { CommandLine: 'echo hi' },
                  taskLogPath: 'C:/tmp/task-42.log',
                  outputPreview: { text: 'Tool is running as a background task with task id: conv/task-42', truncated: false, totalLength: 68 },
                },
              ],
            },
            { kind: 'system', stepIndex: 4, type: 'SYSTEM_MESSAGE', text: 'Task id "conv/task-42" finished with result: OK' },
          ],
        },
        {
          id: 'turn-2', index: 2, kind: 'schedule', scheduleLabel: '定时巡检 #1', createdAt: '2026-12-20T10:05:00Z',
          user: { request: 'check status' },
          items: [
            { kind: 'tool_group', tools: [{ name: 'schedule', status: 'done', stepIndex: 3, args: { Prompt: 'check status', DurationSeconds: 120, TimerCondition: 'any' } }] },
            { kind: 'markdown', intermediate: false, text: 'All good.' },
          ],
        },
      ],
    };
    const editSummary = collectSessionEdits(view);
    assert.equal(editSummary.files.length, 1);
    assert.equal(editSummary.files[0].edits.length, 2);
    assert.deepEqual(countScheduledItems(view), { timers: 1, wakeups: 1, total: 2 });

    const baseCtx = {
      viewData: {
        view,
        allArtifacts,
        subagents: [{ id: 'sub-1', title: 'Research subagent', agentName: 'research', active: false, stepCount: 4, updatedAt: Date.now() }],
        updatedAt: Date.parse('2026-12-20T10:06:00Z'),
        baseDir: tmp,
        conversationId: 'conv-demo',
        flavor: 'antigravity-cli',
        projectName: 'Demo',
        cliInsights: { availableAgents: agents, settings, globalUsage: { configuredModel: 'Gemini Helium', configuredEffort: 'high' } },
      },
      cliInsights: { availableAgents: agents, settings, globalUsage: { configuredModel: 'Gemini Helium', configuredEffort: 'high' } },
      baseDir: tmp,
      tasksData: { tasks: task42 ? [task42] : [], total: taskListing.total, loading: false, error: '' },
    };
    const diffHtml = renderToolPanelHtml('diff', baseCtx);
    assert.match(diffHtml, /src\/a\.js/);
    assert.match(diffHtml, /- old-1/);
    assert.match(diffHtml, /\+ new-2/);
    const tasksHtml = renderToolPanelHtml('tasks', baseCtx);
    assert.match(tasksHtml, /task-42/);
    assert.match(tasksHtml, /echo hi/);
    assert.match(tasksHtml, /second line/);
    // The launch result says "running", but the later system notice finished it.
    const task42Markup = tasksHtml.slice(tasksHtml.indexOf('task-42'), tasksHtml.indexOf('task-42') + 900);
    assert.match(task42Markup, /tool-status-pill done">done/);
    assert.doesNotMatch(task42Markup, /tool-status-pill running">running/);
    const agentsHtml = renderToolPanelHtml('agents', baseCtx);
    assert.match(agentsHtml, /Research subagent/);
    assert.match(agentsHtml, /code-reviewer/);
    const artifactsHtml = renderToolPanelHtml('artifact', baseCtx);
    assert.match(artifactsHtml, /report\.md/);
    assert.match(artifactsHtml, /preview\.png/);
    const scheduleHtml = renderToolPanelHtml('schedule', baseCtx);
    assert.match(scheduleHtml, /check status/);
    assert.match(scheduleHtml, /定时巡检 #1/);
    const sessionHtml = renderToolPanelHtml('session', baseCtx);
    assert.match(sessionHtml, /conv-demo/);
    assert.match(sessionHtml, /Gemini Helium/);

    // Sidecar plugin loader must include the new module before app.js.
    const indexHtml = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
    const appJs = readFileSync(new URL('../public/js/app.js', import.meta.url), 'utf8');
    const css = readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');
    assert.match(indexHtml, /'js\/tools-view\.js'/);
    // Cards in the scrollable Tools body must not shrink into one another.
    assert.match(css, /\.cli-tools-popup-body > \* \{[^}]*flex:\s*0 0 auto/);
    for (const tab of ['diff', 'tasks', 'agents', 'artifact', 'schedule', 'session']) {
      assert.match(appJs, new RegExp(`cmd: '/${tab}'|cmd: '/${tab}s'`));
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('long sessions keep every turn reachable through collapsed history sections', () => {
  const makeTurns = (count) => Array.from({ length: count }, (_, i) => ({
    id: `turn-${i + 1}`,
    index: i + 1,
    user: { request: `Question ${i + 1}` },
    items: [{ kind: 'markdown', intermediate: false, text: `Reply ${i + 1}` }],
    stats: { thinkingCount: 0, toolCount: 0, errorCount: 0 },
  }));

  // Short conversations have no history section at all.
  const short = transcriptSections(makeTurns(20), new Set());
  assert.equal(short.recentStart, 0);
  assert.equal(short.sections.length, 1);
  assert.equal(short.sections[0].turns.length, 20);

  const turns = makeTurns(120);
  const open = new Set();
  const { sections, recentStart } = transcriptSections(turns, open);
  const history = sections.filter((section) => !section.recent);

  assert.equal(recentStart, 85);
  assert.deepEqual(history.map((section) => section.id), [
    'history-turn-1',
    'history-turn-36',
    'history-turn-71',
  ]);
  assert.deepEqual(history.map((section) => section.count), [35, 35, 15]);
  // Each turn belongs to exactly one section, so none is dropped from the outline.
  assert.equal(sections.reduce((sum, section) => sum + section.count, 0), turns.length);
  // Collapsed sections mount nothing; the visible batches stay contiguous.
  assert.equal(history.every((section) => section.turns.length === 0), true);
  assert.equal(sections.at(-1).turns[0].id, 'turn-86');

  // Expanding one section mounts exactly that batch, in order.
  open.add(history[1].id);
  const expanded = transcriptSections(turns, open).sections;
  assert.deepEqual(expanded[1].turns.map((turn) => turn.id).slice(0, 2), ['turn-36', 'turn-37']);
  assert.equal(expanded[1].turns.length, 35);
  assert.equal(expanded[0].turns.length, 0);
  assert.equal(expanded[2].turns.length, 0);

  // A frozen boundary keeps the reader's batch mounted while new replies arrive.
  const frozen = transcriptSections(makeTurns(130), open, recentStart, { roll: false });
  assert.equal(frozen.recentStart, recentStart);
  assert.equal(frozen.sections.at(-1).count, 130 - recentStart);
  // …but it still rolls once a whole extra batch piled up, so the DOM cannot grow forever.
  const forced = transcriptSections(makeTurns(170), open, recentStart, { roll: false });
  assert.equal(forced.recentStart, 170 - 35);
  assert.equal(forced.sections.filter((section) => !section.recent).length, 4);
  // Opening or collapsing a section must not move it either.
  assert.equal(transcriptSections(turns, open, recentStart, { roll: false }).recentStart, recentStart);
  // At the bottom the boundary rolls with the newest replies, but never below the cutoff.
  assert.equal(transcriptSections(makeTurns(130), open, recentStart).recentStart, 95);

  // Switching conversation clears the remembered boundary.
  assert.equal(transcriptSections(turns, new Set(), null).recentStart, 85);
});
