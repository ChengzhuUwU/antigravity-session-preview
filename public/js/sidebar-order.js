/**
 * Freeze the left-sidebar project and session order for one page lifetime.
 * The first roster keeps activity order. Later messages do not reshuffle it.
 * A project that appears after that snapshot is inserted at the top.
 * A project that gains a new root session also returns to the top, so a new
 * conversation cannot stay buried under projects that were listed earlier.
 * A new session is inserted at the top of its project, newest first.
 * Already listed sessions keep their order. Unassigned stays last.
 */

export function createSidebarOrder() {
  return {
    projects: [],
    sessions: new Map(),
  };
}

function activityRank(item) {
  const stamp = Number(item?.latestUpdatedAt ?? item?.updatedAt) || 0;
  return stamp;
}

function compareActivityThenKey(a, b) {
  const delta = activityRank(b) - activityRank(a);
  if (delta !== 0) return delta;
  return String(a.key || a.id || '').localeCompare(String(b.key || b.id || ''));
}

/**
 * Remember the full conversation roster. Call this with the unfiltered list
 * so a sidebar search cannot drop projects from the frozen order.
 */
export function noteSidebarRoster(groups, order, { unassignedKey = 'Unassigned' } = {}) {
  if (!groups || groups.length === 0) return order;
  const present = new Map(groups.map((group) => [group.key, group]));
  const known = new Set(order.projects);
  const newcomers = [];
  const revived = [];
  for (const group of groups || []) {
    if (!group?.key || group.key === unassignedKey) continue;
    if (!known.has(group.key)) {
      newcomers.push(group);
      continue;
    }
    const prevIds = order.sessions.get(group.key);
    if (!prevIds) continue;
    const prevSet = new Set(prevIds);
    const hasNewRoot = (group.items || []).some((item) => item?.id && !item.isSubagent && !prevSet.has(item.id));
    if (hasNewRoot) revived.push(group);
  }
  const rising = [...newcomers, ...revived].sort(compareActivityThenKey);
  const risingKeys = new Set(rising.map((group) => group.key));

  const kept = order.projects.filter((key) => present.has(key) && key !== unassignedKey && !risingKeys.has(key));
  order.projects = [
    ...rising.map((group) => group.key),
    ...kept,
    ...(present.has(unassignedKey) ? [unassignedKey] : []),
  ];

  const liveKeys = new Set(order.projects);
  for (const key of [...order.sessions.keys()]) {
    if (!liveKeys.has(key)) order.sessions.delete(key);
  }

  for (const group of groups || []) {
    if (!group?.key) continue;
    const prev = order.sessions.get(group.key) || [];
    const prevSet = new Set(prev);
    const items = Array.isArray(group.items) ? group.items : [];
    const liveIds = new Set(items.map((item) => item?.id).filter(Boolean));
    const fresh = items
      .filter((item) => item?.id && !prevSet.has(item.id))
      .sort(compareActivityThenKey);
    const keptIds = prev.filter((id) => liveIds.has(id));
    order.sessions.set(group.key, [...fresh.map((item) => item.id), ...keptIds]);
  }

  return order;
}

/**
 * Move one project in front of another. Unassigned stays last and cannot be dragged.
 * Dropping onto Unassigned places the project at the end of the real project list.
 */
export function moveSidebarProject(order, fromKey, beforeKey, { unassignedKey = 'Unassigned' } = {}) {
  if (!order || !fromKey || !beforeKey || fromKey === beforeKey || fromKey === unassignedKey) return false;
  const projects = (order.projects || []).filter((key) => key && key !== unassignedKey);
  if (!projects.includes(fromKey)) return false;
  const rest = projects.filter((key) => key !== fromKey);
  const insertAt = beforeKey === unassignedKey ? rest.length : rest.indexOf(beforeKey);
  if (insertAt < 0) return false;
  rest.splice(insertAt, 0, fromKey);
  const keepUnassigned = (order.projects || []).includes(unassignedKey);
  order.projects = keepUnassigned ? [...rest, unassignedKey] : rest;
  return true;
}

/** Isolated subagent worktrees are not projects. Their folder name looks like `subagent-Isolated-...`. */
export function isIsolatedSubagentLocation(value) {
  const text = String(value || '').replace(/\\/g, '/');
  return /(?:^|\/)subagent-isolated-/i.test(text);
}

/**
 * A subagent's workspace is often a temporary worktree, so its own folder
 * name must not become a sidebar project. Use the root conversation's project.
 */
export function inheritSubagentProjectLabels(items, labelOf = (item) => String(item?.projectName || '').trim()) {
  const byId = new Map();
  for (const item of items || []) {
    if (item?.id) byId.set(item.id, item);
  }
  for (const item of items || []) {
    if (!item?.parentConversationId) continue;
    let cursor = item;
    const seen = new Set();
    let root = null;
    while (cursor?.parentConversationId && !seen.has(cursor.id)) {
      seen.add(cursor.id);
      const parent = byId.get(cursor.parentConversationId);
      if (!parent) break;
      root = parent;
      cursor = parent;
    }
    if (!root || root === item) continue;
    const label = labelOf(root);
    if (label) item.projectName = label;
  }
  return items;
}

/** Sort a display subset. Does not change the remembered order. */
export function sortGroupsBySidebarOrder(groups, order, { unassignedKey = 'Unassigned' } = {}) {
  const projectRank = new Map(order.projects.map((key, index) => [key, index]));
  const sorted = [...(groups || [])].sort((a, b) => {
    const rankOf = (group) => {
      if (projectRank.has(group.key)) return projectRank.get(group.key);
      return group.key === unassignedKey ? 1_000_000 : -1;
    };
    return rankOf(a) - rankOf(b);
  });

  for (const group of sorted) {
    const ranks = new Map((order.sessions.get(group.key) || []).map((id, index) => [id, index]));
    if (!Array.isArray(group.items)) continue;
    group.items.sort((a, b) => {
      const ai = ranks.has(a.id) ? ranks.get(a.id) : -1;
      const bi = ranks.has(b.id) ? ranks.get(b.id) : -1;
      if (ai !== bi) return ai - bi;
      return compareActivityThenKey(a, b);
    });
  }
  return sorted;
}
