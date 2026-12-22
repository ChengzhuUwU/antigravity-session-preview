// Read-only session tool panels shown in the Tools window:
// /diff, /tasks, /agents, /artifact, /schedule, /session.
// All rendering is derived from local transcript data, conversation metadata,
// and read-only CLI commands; nothing here mutates the session.

import { t } from './i18n.js';
import { escapeHtml, renderMarkdownHtml } from './markdown.js';

function formatBytes(n) {
  const value = Number(n) || 0;
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  if (value < 1024 * 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`;
  return `${(value / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function formatCompact(n) {
  const value = Number(n) || 0;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(value);
}

function formatTime(value) {
  const ms = typeof value === 'number' ? value : Date.parse(value || '');
  if (!Number.isFinite(ms) || ms <= 0) return '';
  try {
    return new Date(ms).toLocaleString([], {
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
  } catch {
    return new Date(ms).toISOString();
  }
}

function formatDurationMs(ms) {
  const n = Number(ms) || 0;
  if (n <= 0) return '';
  if (n < 1000) return `${n}ms`;
  if (n < 60_000) return `${(n / 1000).toFixed(1)}s`;
  const mins = Math.floor(n / 60_000);
  const secs = Math.round((n % 60_000) / 1000);
  return `${mins}m ${secs}s`;
}

function formatSeconds(sec) {
  const n = Number(sec);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n < 60) return `${n}s`;
  if (n < 3600) {
    const m = Math.floor(n / 60);
    const s = Math.round(n % 60);
    return s ? `${m}m ${s}s` : `${m}m`;
  }
  const h = Math.floor(n / 3600);
  const m = Math.round((n % 3600) / 60);
  return m ? `${h}h ${m}m` : `${h}h`;
}

function statusPill(status) {
  const value = String(status || '').toLowerCase();
  const cls = value === 'error' ? 'error'
    : value === 'running' || value === 'pending' ? 'running'
      : value === 'waiting' ? 'waiting'
        : value === 'canceled' || value === 'interrupted' ? 'canceled'
          : 'done';
  return `<span class="tool-status-pill ${cls}">${escapeHtml(value || 'done')}</span>`;
}

function emptyBlock(text) {
  return `<div class="tool-empty-hint">${escapeHtml(text)}</div>`;
}

function buildLineDiff(before, after) {
  const a = String(before ?? '').split(/\r?\n/);
  const b = String(after ?? '').split(/\r?\n/);
  if (a.length === 1 && a[0] === '' && b.length === 1 && b[0] === '') {
    return { lines: [], additions: 0, deletions: 0, truncated: false };
  }
  let lines = [];
  let truncated = false;
  if (a.length * b.length > 120000) {
    lines = [
      ...a.map((text) => ({ type: 'del', text })),
      ...b.map((text) => ({ type: 'add', text })),
    ];
    truncated = lines.length > 240;
  } else {
    const dp = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
    for (let i = a.length - 1; i >= 0; i--) {
      for (let j = b.length - 1; j >= 0; j--) {
        dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < a.length && j < b.length) {
      if (a[i] === b[j]) {
        lines.push({ type: 'ctx', text: a[i] });
        i += 1;
        j += 1;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        lines.push({ type: 'del', text: a[i] });
        i += 1;
      } else {
        lines.push({ type: 'add', text: b[j] });
        j += 1;
      }
    }
    while (i < a.length) lines.push({ type: 'del', text: a[i++] });
    while (j < b.length) lines.push({ type: 'add', text: b[j++] });
    truncated = lines.length > 240;
  }
  const additions = lines.filter((line) => line.type === 'add').length;
  const deletions = lines.filter((line) => line.type === 'del').length;
  if (truncated) lines = lines.slice(0, 240);
  return { lines, additions, deletions, truncated };
}

function localFileActions(path, baseDir, labelOpen, labelSidebar) {
  if (!path) return '';
  return `
    <button type="button" class="code-mini-btn" data-local-href="${escapeHtml(path)}" data-base-dir="${escapeHtml(baseDir || '')}" data-preview-mode="popup">${escapeHtml(labelOpen)}</button>
    <button type="button" class="code-mini-btn" data-local-href="${escapeHtml(path)}" data-base-dir="${escapeHtml(baseDir || '')}" data-preview-mode="sidebar">${escapeHtml(labelSidebar)}</button>
  `;
}

export function collectSessionEdits(view) {
  const files = new Map();
  const edits = [];
  for (const turn of view?.turns || []) {
    const turnLabel = turn.kind === 'schedule'
      ? (turn.scheduleLabel || t('schInspection'))
      : (turn.index ? t('toolTurnLabel', { n: turn.index }) : '');
    for (const item of turn.items || []) {
      if (item.kind !== 'tool_group') continue;
      for (const tool of item.tools || []) {
        const diff = tool.diff;
        if (!diff) continue;
        const path = diff.path || tool.targetFile || '';
        const rawEdits = Array.isArray(diff.edits) && diff.edits.length > 0
          ? diff.edits
          : [{ before: diff.before || '', after: diff.after || '' }];
        for (const edit of rawEdits) {
          const record = {
            path,
            turnId: turn.id,
            turnLabel,
            turnIndex: turn.index,
            toolName: tool.name || '',
            status: tool.status || '',
            stepIndex: tool.stepIndex,
            createdAt: tool.createdAt || turn.createdAt || '',
            before: String(edit.before ?? ''),
            after: String(edit.after ?? ''),
            isNewFile: Boolean(diff.isNewFile),
          };
          edits.push(record);
          const key = path || '(unknown)';
          if (!files.has(key)) files.set(key, { path, edits: [], additions: 0, deletions: 0 });
          const entry = files.get(key);
          entry.edits.push(record);
          const stats = buildLineDiff(record.before, record.after);
          entry.additions += stats.additions;
          entry.deletions += stats.deletions;
        }
      }
    }
  }
  return { files: Array.from(files.values()), edits };
}

export function countEditedFiles(view) {
  const paths = new Set();
  for (const turn of view?.turns || []) {
    for (const item of turn.items || []) {
      if (item.kind !== 'tool_group') continue;
      for (const tool of item.tools || []) {
        if (!tool.diff) continue;
        paths.add(tool.diff.path || tool.targetFile || '(unknown)');
      }
    }
  }
  return paths.size;
}

export function diffChangeSignature(view) {
  const parts = [];
  for (const turn of view?.turns || []) {
    for (const item of turn.items || []) {
      if (item.kind !== 'tool_group') continue;
      for (const tool of item.tools || []) {
        const diff = tool.diff;
        if (!diff) continue;
        const edits = Array.isArray(diff.edits) && diff.edits.length > 0
          ? diff.edits
          : [{ before: diff.before || '', after: diff.after || '' }];
        parts.push(`${diff.path || tool.targetFile || ''}:${tool.status || ''}:${edits.map((e) => `${String(e.before || '').length}/${String(e.after || '').length}/${String(e.after || '').slice(0, 24)}`).join(',')}`);
      }
    }
  }
  return parts.join('|');
}

export function countScheduledItems(view) {
  let timers = 0;
  let wakeups = 0;
  for (const turn of view?.turns || []) {
    if (turn.kind === 'schedule') wakeups += 1;
    for (const item of turn.items || []) {
      if (item.kind !== 'tool_group') continue;
      for (const tool of item.tools || []) {
        if (String(tool.name || '').toLowerCase() === 'schedule') timers += 1;
      }
    }
  }
  return { timers, wakeups, total: timers + wakeups };
}

export function renderDiffPanel({ viewData, baseDir = '' }) {
  const view = viewData?.view;
  const { files, edits } = collectSessionEdits(view);
  if (files.length === 0) return emptyBlock(t('toolDiffEmpty'));
  const header = `<div class="tool-summary-bar">
    <span>${escapeHtml(t('toolDiffSummary', { files: files.length, edits: edits.length }))}</span>
  </div>`;
  const body = files.map((file, idx) => {
    const stats = `<span class="tool-diff-stat add">+${file.additions}</span> <span class="tool-diff-stat del">-${file.deletions}</span>`;
    const editBlocks = file.edits.map((edit) => {
      const diff = buildLineDiff(edit.before, edit.after);
      const linesHtml = diff.lines.length > 0
        ? diff.lines.map((line) => {
            const prefix = line.type === 'add' ? '+' : (line.type === 'del' ? '-' : ' ');
            return `<div class="tool-diff-line ${line.type}">${prefix} ${escapeHtml(line.text)}</div>`;
          }).join('')
        : `<div class="tool-diff-line ctx">${escapeHtml(t('toolDiffNoText'))}</div>`;
      const truncNote = diff.truncated ? `<div class="tool-mini-note">${escapeHtml(t('toolDiffTruncated'))}</div>` : '';
      return `<div class="tool-diff-edit">
        <div class="tool-card-head">
          <span class="tool-meta-inline">${escapeHtml(edit.turnLabel || '')}${edit.turnLabel ? ' · ' : ''}${escapeHtml(edit.toolName || 'edit')}${edit.isNewFile ? ` · ${escapeHtml(t('toolDiffNewFile'))}` : ''}</span>
          <span class="tool-card-actions">${statusPill(edit.status)}</span>
        </div>
        <div class="tool-diff-box">${linesHtml}</div>
        ${truncNote}
      </div>`;
    }).join('');
    return `<details class="tool-card tool-diff-file" data-tool-detail-key="diff:${escapeHtml(file.path || String(idx))}"${idx === 0 ? ' open' : ''}>
      <summary class="tool-card-summary">
        <span class="tool-card-title tool-mono">${escapeHtml(file.path || '(unknown)')}</span>
        <span class="tool-card-meta">${stats} · ${escapeHtml(t('toolEditCount', { count: file.edits.length }))}</span>
      </summary>
      <div class="tool-card-body">
        <div class="tool-card-actions tool-card-actions-row">${localFileActions(file.path, baseDir, t('toolOpenFile'), t('openInSidebar'))}${file.path ? `<button type="button" class="code-mini-btn" data-tool-reveal="${escapeHtml(file.path)}">${escapeHtml(t('openFolderBtn'))}</button>` : ''}</div>
        ${editBlocks}
      </div>
    </details>`;
  }).join('');
  return header + body;
}

function buildTaskMetaByStep(view) {
  const map = new Map();
  for (const turn of view?.turns || []) {
    for (const item of turn.items || []) {
      if (item.kind !== 'tool_group') continue;
      for (const tool of item.tools || []) {
        const taskPath = String(tool.taskLogPath || '');
        const match = taskPath.match(/task-(\d+)\.log/i);
        if (!match) continue;
        const step = Number(match[1]);
        if (!map.has(step)) {
          map.set(step, {
            toolName: tool.name || '',
            command: String(tool.args?.CommandLine || tool.args?.Command || tool.args?.command || tool.summary || ''),
            status: tool.status || '',
            durationMs: tool.durationMs,
            createdAt: tool.createdAt || '',
          });
        }
      }
    }
  }
  return map;
}

function taskIdsInText(text) {
  const ids = new Set();
  const raw = String(text || '');
  for (const match of raw.matchAll(/\/task-(\d+)\b/gi)) ids.add(Number(match[1]));
  for (const match of raw.matchAll(/\btask-(\d+)\.log\b/gi)) ids.add(Number(match[1]));
  return ids;
}

function statusFromTaskOutput(text) {
  const raw = String(text || '');
  if (!raw) return '';
  if (/finished with result|task finished|finished successfully|Status:\s*(?:DONE|COMPLETED|SUCCESS)/i.test(raw)) return 'done';
  if (/\bcancelled\b|\bcanceled\b|Status:\s*CANCEL/i.test(raw)) return 'canceled';
  if (/still running|Status:\s*RUNNING|running as a background task/i.test(raw)) return 'running';
  if (/Status:\s*(?:ERROR|FAILED)/i.test(raw)) return 'error';
  return '';
}

/**
 * The launching run_command stays "running" in the normalized transcript even
 * after a background task completes. Later manage_task results and the final
 * system notice carry the real lifecycle state, so keep the newest evidence
 * per task step and prefer that over the stale launch status.
 */
function buildTaskStatusEvidence(view) {
  const latest = new Map();
  const record = (step, status, evidenceStep) => {
    if (!status) return;
    const prev = latest.get(step);
    if (prev && prev.evidenceStep > evidenceStep) return;
    latest.set(step, { status, evidenceStep });
  };
  for (const turn of view?.turns || []) {
    for (const item of turn.items || []) {
      if (item.kind === 'tool_group') {
        for (const tool of item.tools || []) {
          const evidenceStep = Number.isInteger(tool.resultStepIndex)
            ? tool.resultStepIndex
            : (Number.isInteger(tool.stepIndex) ? tool.stepIndex : 0);
          const text = String(tool.outputPreview?.text || '');
          const ids = new Set(taskIdsInText(text));
          taskIdsInText(tool.taskLogPath || '').forEach((id) => ids.add(id));
          taskIdsInText(tool.args?.TaskId || '').forEach((id) => ids.add(id));
          const status = statusFromTaskOutput(text);
          for (const id of ids) record(id, status, evidenceStep);
        }
      } else if (item.kind === 'system') {
        const text = String(item.text || '');
        const ids = taskIdsInText(text);
        if (ids.size === 0) continue;
        const status = statusFromTaskOutput(text);
        const evidenceStep = Number.isInteger(item.stepIndex) ? item.stepIndex : 0;
        for (const id of ids) record(id, status, evidenceStep);
      }
    }
  }
  return latest;
}

export function renderTasksPanel({ viewData, tasksData, baseDir = '' }) {
  const tasks = tasksData?.tasks || [];
  const loading = Boolean(tasksData?.loading);
  const error = tasksData?.error || '';
  const header = `<div class="tool-summary-bar">
    <span>${escapeHtml(t('toolTasksSummary', { shown: tasks.length, total: tasksData?.total ?? tasks.length }))}</span>
    <button type="button" class="code-mini-btn" data-tool-refresh="tasks">${escapeHtml(t('toolRefresh'))}</button>
  </div>`;
  if (error) {
    return header + `<div class="notice-banner error">${escapeHtml(t('toolTasksError', { error }))}</div>`;
  }
  if (loading && tasks.length === 0) return header + emptyBlock(t('toolLoading'));
  if (tasks.length === 0) return header + emptyBlock(t('toolTasksEmpty'));
  const metaByStep = buildTaskMetaByStep(viewData?.view);
  const evidenceByStep = buildTaskStatusEvidence(viewData?.view);
  const cards = tasks.map((task) => {
    const meta = task.step != null ? metaByStep.get(task.step) : null;
    const evidence = task.step != null ? evidenceByStep.get(task.step)?.status : '';
    const status = evidence === 'error' || evidence === 'canceled' ? evidence
      : evidence === 'done' ? 'done'
        : (evidence === 'running' && task.active) ? 'running'
          : meta?.status === 'error' ? 'error'
            : meta?.status === 'canceled' ? 'canceled'
              : task.active ? 'running' : 'done';
    const command = meta?.command || '';
    const duration = formatDurationMs(meta?.durationMs);
    const sizeText = formatBytes(task.size);
    const updatedText = formatTime(task.updatedAt);
    const summaryText = command ? command.replace(/\s+/g, ' ').trim().slice(0, 120) : '';
    const tail = task.tail || '';
    return `<details class="tool-card tool-task-card" data-tool-detail-key="task:${escapeHtml(task.id)}">
      <summary class="tool-card-summary">
        <span class="tool-card-title tool-mono">${escapeHtml(task.id)}</span>
        <span class="tool-card-meta">${statusPill(status)} <span>${escapeHtml(sizeText)}</span>${updatedText ? ` <span>${escapeHtml(updatedText)}</span>` : ''}</span>
      </summary>
      <div class="tool-card-body">
        ${summaryText ? `<div class="tool-task-command" title="${escapeHtml(command)}">${escapeHtml(summaryText)}</div>` : ''}
        <div class="tool-task-meta">
          ${duration ? `<span>${escapeHtml(t('toolTaskDuration', { duration }))}</span>` : ''}
          ${task.step != null ? `<span>${escapeHtml(t('toolTaskStep', { step: task.step }))}</span>` : ''}
        </div>
        <pre class="tool-log-tail">${escapeHtml(tail || t('toolNoOutput'))}</pre>
        <div class="tool-card-actions tool-card-actions-row">
          ${localFileActions(task.path, baseDir, t('toolOpenLog'), t('openInSidebar'))}
          <button type="button" class="code-mini-btn" data-tool-reveal="${escapeHtml(task.path)}">${escapeHtml(t('openFolderBtn'))}</button>
        </div>
      </div>
    </details>`;
  }).join('');
  return header + cards;
}

export function renderAgentsPanel({ viewData, cliInsights }) {
  const subagents = viewData?.subagents || [];
  const available = cliInsights?.availableAgents || [];
  const parent = viewData?.parentSession;
  const subagentCards = subagents.map((sub) => {
    const status = sub.waitingDecision ? 'waiting' : (sub.active ? 'running' : 'done');
    const updated = formatTime(sub.updatedAt);
    return `<div class="tool-card tool-agent-card">
      <div class="tool-card-head">
        <span class="tool-card-title">${escapeHtml(sub.title || sub.id)}</span>
        <span class="tool-card-actions">${statusPill(status)}</span>
      </div>
      <div class="tool-task-meta">
        ${sub.agentName ? `<span>${escapeHtml(t('toolAgentName', { name: sub.agentName }))}</span>` : ''}
        <span>${escapeHtml(t('toolAgentSteps', { count: sub.stepCount || 0 }))}</span>
        ${updated ? `<span>${escapeHtml(updated)}</span>` : ''}
      </div>
      <div class="tool-card-actions tool-card-actions-row">
        <button type="button" class="code-mini-btn" data-open-conv="${escapeHtml(sub.id)}">${escapeHtml(t('viewSubagentBtn'))}</button>
      </div>
    </div>`;
  }).join('');
  const agentRows = [
    `<div class="tool-list-row"><span class="tool-name-pill">Default agent</span><span class="tool-mini-note">${escapeHtml(t('toolDefaultAgent'))}</span></div>`,
    ...available.map((agent) => `<div class="tool-list-row">
      <span class="tool-name-pill">${escapeHtml(agent.name)}</span>
      <span class="tool-scope-pill">${escapeHtml(agent.scope === 'workspace' ? t('toolScopeWorkspace') : t('toolScopeGlobal'))}</span>
      <span class="tool-mini-note">${escapeHtml(agent.description || '')}</span>
    </div>`),
  ].join('');
  const parentRow = parent
    ? `<div class="tool-card-actions tool-card-actions-row"><button type="button" class="code-mini-btn" data-open-conv="${escapeHtml(parent.id)}">${escapeHtml(t('parentBtn', { title: String(parent.title || '').slice(0, 32) }))}</button></div>`
    : '';
  return `
    <div class="tool-section-head">
      <span>${escapeHtml(t('toolSubagentsTitle'))}</span>
      <span class="tool-count-pill">${subagents.length}</span>
    </div>
    ${parentRow}
    ${subagentCards || emptyBlock(t('toolNoSubagents'))}
    <div class="tool-section-head"><span>${escapeHtml(t('toolAvailableAgents'))}</span><span class="tool-count-pill">${available.length + 1}</span></div>
    <div class="tool-list">${agentRows}</div>
  `;
}

export function renderArtifactsPanel({ viewData, baseDir = '' }) {
  const artifacts = viewData?.allArtifacts || viewData?.artifacts || [];
  if (artifacts.length === 0) return emptyBlock(t('toolArtifactsEmpty'));
  const imageExts = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp', '.ico', '.avif']);
  const videoExts = new Set(['.mp4', '.webm', '.mov', '.m4v', '.ogv', '.mkv', '.avi']);
  const cards = artifacts.map((artifact) => {
    const ext = String(artifact.ext || (artifact.filename.match(/\.[^.]+$/) || [''])[0]).toLowerCase();
    const isImage = imageExts.has(ext);
    const kind = isImage ? 'IMG' : videoExts.has(ext) ? 'VID' : ext === '.pdf' ? 'PDF' : 'MD';
    const summary = artifact.metadata?.summary ? String(artifact.metadata.summary) : '';
    const rawUrl = `/api/raw-file?path=${encodeURIComponent(artifact.path || '')}`;
    const thumb = isImage
      ? `<img class="tool-artifact-thumb" src="${escapeHtml(rawUrl)}" alt="" loading="lazy">`
      : `<div class="tool-artifact-thumb tool-artifact-kind">${kind}</div>`;
    return `<div class="tool-artifact-card">
      ${thumb}
      <div class="tool-artifact-main">
        <div class="tool-card-title tool-mono" title="${escapeHtml(artifact.filename || '')}">${escapeHtml(artifact.filename || '')}</div>
        <div class="tool-task-meta">
          <span>${escapeHtml(formatBytes(artifact.size))}</span>
          ${artifact.updatedAt ? `<span>${escapeHtml(formatTime(artifact.updatedAt))}</span>` : ''}
          ${artifact.metadata?.userFacing ? `<span class="tool-scope-pill">${escapeHtml(t('toolUserFacing'))}</span>` : ''}
        </div>
        ${summary ? `<div class="tool-mini-note tool-artifact-summary">${escapeHtml(summary)}</div>` : ''}
        <div class="tool-card-actions tool-card-actions-row">
          ${localFileActions(artifact.path, baseDir, t('toolOpenFile'), t('openInSidebar'))}
          <button type="button" class="code-mini-btn" data-tool-reveal="${escapeHtml(artifact.path)}">${escapeHtml(t('openFolderBtn'))}</button>
        </div>
      </div>
    </div>`;
  }).join('');
  return `<div class="tool-summary-bar"><span>${escapeHtml(t('toolArtifactsSummary', { count: artifacts.length }))}</span></div><div class="tool-artifact-list">${cards}</div>`;
}

export function renderSchedulePanel({ viewData, baseDir = '' }) {
  const timers = [];
  const wakeups = [];
  for (const turn of viewData?.view?.turns || []) {
    const turnLabel = turn.kind === 'schedule'
      ? (turn.scheduleLabel || t('schInspection'))
      : (turn.index ? t('toolTurnLabel', { n: turn.index }) : '');
    if (turn.kind === 'schedule') {
      const finalText = [...(turn.items || [])].reverse()
        .find((item) => item.kind === 'markdown' && !item.intermediate)?.text || '';
      wakeups.push({
        id: turn.id,
        label: turn.scheduleLabel || t('schInspection'),
        prompt: turn.user?.request || '',
        createdAt: turn.createdAt || '',
        finalText,
      });
    }
    for (const item of turn.items || []) {
      if (item.kind !== 'tool_group') continue;
      for (const tool of item.tools || []) {
        if (String(tool.name || '').toLowerCase() !== 'schedule') continue;
        const args = tool.args || {};
        const output = String(tool.outputPreview?.text || '');
        const taskMatch = output.match(/task(?:\s+id:|\s+id)?[:\s]+([^\s,;]+)/i);
        timers.push({
          prompt: String(args.Prompt || args.prompt || args.Description || ''),
          durationSeconds: Number(args.DurationSeconds || args.duration_seconds || 0),
          condition: String(args.TimerCondition || args.timer_condition || ''),
          status: tool.status || '',
          createdAt: tool.createdAt || turn.createdAt || '',
          turnLabel,
          taskId: taskMatch ? taskMatch[1].replace(/[),.;]+$/g, '') : '',
        });
      }
    }
  }
  if (timers.length === 0 && wakeups.length === 0) return emptyBlock(t('toolScheduleEmpty'));
  const shownTimers = timers.slice().reverse().slice(0, 60);
  const shownWakeups = wakeups.slice().reverse().slice(0, 40);
  const timerLimitNote = timers.length > shownTimers.length
    ? `<div class="tool-mini-note">${escapeHtml(t('toolShowingLatest', { shown: shownTimers.length, total: timers.length }))}</div>`
    : '';
  const wakeLimitNote = wakeups.length > shownWakeups.length
    ? `<div class="tool-mini-note">${escapeHtml(t('toolShowingLatest', { shown: shownWakeups.length, total: wakeups.length }))}</div>`
    : '';
  const timersHtml = timers.length > 0
    ? `<div class="tool-section-head"><span>${escapeHtml(t('toolScheduleTimers'))}</span><span class="tool-count-pill">${timers.length}</span></div>
      ${timerLimitNote}
      ${shownTimers.map((timer) => {
        const duration = formatSeconds(timer.durationSeconds);
        const created = formatTime(timer.createdAt);
        return `<div class="tool-card tool-schedule-card">
          <div class="tool-card-head">
            <span class="tool-card-title">${escapeHtml(timer.prompt || t('toolScheduleUnnamed'))}</span>
            <span class="tool-card-actions">${statusPill(timer.status)}</span>
          </div>
          <div class="tool-task-meta">
            ${duration ? `<span>${escapeHtml(t('toolScheduleDuration', { duration }))}</span>` : ''}
            ${timer.condition ? `<span>${escapeHtml(t('toolScheduleCondition', { condition: timer.condition }))}</span>` : ''}
            ${timer.turnLabel ? `<span>${escapeHtml(timer.turnLabel)}</span>` : ''}
            ${created ? `<span>${escapeHtml(created)}</span>` : ''}
          </div>
          ${timer.taskId ? `<div class="tool-mini-note tool-mono">${escapeHtml(timer.taskId)}</div>` : ''}
        </div>`;
      }).join('')}`
    : '';
  const wakeupsHtml = wakeups.length > 0
    ? `<div class="tool-section-head"><span>${escapeHtml(t('toolScheduleWakeups'))}</span><span class="tool-count-pill">${wakeups.length}</span></div>
      ${wakeLimitNote}
      ${shownWakeups.map((wakeup, idx) => `<details class="tool-card tool-schedule-wakeup" data-tool-detail-key="wake:${escapeHtml(wakeup.id)}"${idx === 0 ? ' open' : ''}>
        <summary class="tool-card-summary">
          <span class="tool-card-title">${escapeHtml(wakeup.label)}</span>
          <span class="tool-card-meta">${wakeup.createdAt ? escapeHtml(formatTime(wakeup.createdAt)) : ''}</span>
        </summary>
        <div class="tool-card-body">
          ${wakeup.prompt ? `<div class="tool-section-label">${escapeHtml(t('toolSchedulePrompt'))}</div><pre class="tool-pre">${escapeHtml(wakeup.prompt)}</pre>` : ''}
          ${wakeup.finalText ? `<div class="tool-section-label">${escapeHtml(t('toolScheduleReply'))}</div><div class="assistant-markdown">${renderMarkdownHtml(wakeup.finalText, { baseDir })}</div>` : ''}
        </div>
      </details>`).join('')}`
    : '';
  return timersHtml + wakeupsHtml;
}

export function renderSessionPanel({ viewData, cliInsights, baseDir = '' }) {
  const s = viewData?.view?.summary || {};
  const ctx = s.contextWindow || {};
  const gu = cliInsights?.globalUsage || {};
  const settings = cliInsights?.settings || {};
  const updated = formatTime(viewData?.updatedAt);
  const totalTok = (s.totalInputTokens || 0) + (s.totalCacheReadTokens || 0) + (s.totalOutputTokens || 0);
  const rows = [
    ['toolInfoModel', ctx.model || s.activeModel || '—'],
    ['toolInfoConfiguredModel', settings.model || gu.configuredModel || '—'],
    ['toolInfoEffort', gu.configuredEffort || '—'],
    ['toolInfoAgentMode', settings.agentMode || 'default'],
    ['toolInfoPermission', settings.toolPermission || 'request-review'],
    ['toolInfoSandbox', settings.enableTerminalSandbox ? t('toolOn') : t('toolOff')],
    ['toolInfoThinking', settings.showThinking ? t('toolOn') : t('toolOff')],
    ['toolInfoColorScheme', settings.colorScheme || '—'],
    ['toolInfoTrusted', settings.available ? (settings.workspaceTrusted ? t('toolYes') : t('toolNo')) : '—'],
    ['toolInfoStatus', s.activeStatus || 'idle'],
    ['toolInfoProject', viewData?.projectName || '—'],
    ['toolInfoFlavor', viewData?.flavor || '—'],
    ['toolInfoSessionId', viewData?.conversationId || '—'],
    ['toolInfoUpdated', updated || '—'],
    ['toolInfoTurns', String(s.totalTurns || 0)],
    ['toolInfoSteps', String(s.totalSteps || 0)],
    ['toolInfoToolCalls', String(s.totalToolCalls || 0)],
    ['toolInfoErrors', String(s.totalErrors || 0)],
    ['toolInfoTokens', `${formatCompact(s.totalInputTokens)} in · ${formatCompact(s.totalCacheReadTokens)} cache · ${formatCompact(s.totalOutputTokens)} out`],
    ['toolInfoTotalTokens', formatCompact(totalTok)],
    ['toolInfoContext', ctx.limit ? `${formatCompact(ctx.used)} / ${formatCompact(ctx.limit)} (${((ctx.usageRatio || 0) * 100).toFixed(1)}%)` : '—'],
    ['toolInfoSubagents', String((viewData?.subagents || []).length)],
  ];
  const parent = viewData?.parentSession;
  const infoHtml = rows.map(([key, value]) => `<div class="tool-info-row"><span class="tool-info-label">${escapeHtml(t(key))}</span><span class="tool-info-value">${escapeHtml(String(value))}</span></div>`).join('');
  const workspacePath = viewData?.baseDir || baseDir || '';
  return `<div class="tool-info-grid">${infoHtml}
    ${parent ? `<div class="tool-info-row"><span class="tool-info-label">${escapeHtml(t('toolInfoParent'))}</span><span class="tool-info-value"><button type="button" class="code-mini-btn" data-open-conv="${escapeHtml(parent.id)}">${escapeHtml(String(parent.title || parent.id).slice(0, 80))}</button></span></div>` : ''}
    ${workspacePath ? `<div class="tool-info-row"><span class="tool-info-label">${escapeHtml(t('toolInfoWorkspace'))}</span><span class="tool-info-value tool-mono" title="${escapeHtml(workspacePath)}">${escapeHtml(workspacePath)} <button type="button" class="code-mini-btn" data-tool-reveal="${escapeHtml(workspacePath)}">${escapeHtml(t('openFolderBtn'))}</button></span></div>` : ''}
  </div>`;
}

export function renderToolPanelHtml(tab, ctx) {
  if (tab === 'diff') return renderDiffPanel(ctx);
  if (tab === 'tasks') return renderTasksPanel(ctx);
  if (tab === 'agents') return renderAgentsPanel(ctx);
  if (tab === 'artifact') return renderArtifactsPanel(ctx);
  if (tab === 'schedule') return renderSchedulePanel(ctx);
  if (tab === 'session') return renderSessionPanel(ctx);
  return '';
}
