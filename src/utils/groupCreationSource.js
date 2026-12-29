/** Coarse acquisition labels only, never a URL, device/session ID or invite code. */
const CREATION_SOURCES = Object.freeze(["group_calculator", "other_calculator", "content", "homepage"]);
const isCreationSource = (value) => typeof value === "string" && CREATION_SOURCES.includes(value);

/** Aggregate real, non-deleted groups supplied by the existing cohort query.
 * A joined member is based on the presence of a linked device on a non-creator
 * member row, not the ID itself, and counts at most once per group.
 * Open counts are independently aggregated, not stitched to visitors/groups. */
function summarizeCreationSources(groups = [], connectedByGroup = {}) {
  const result = CREATION_SOURCES.map((source) => ({
    source, groupsCreated: 0, groupsWithConnectedMember: 0,
  }));
  const bySource = new Map(result.map((row) => [row.source, row]));
  for (const group of groups) {
    const row = bySource.get(group.creationSource);
    if (!row) continue;
    row.groupsCreated += 1;
    if ((connectedByGroup[String(group.id)] || 0) > 0) row.groupsWithConnectedMember += 1;
  }
  return result;
}

module.exports = { CREATION_SOURCES, isCreationSource, summarizeCreationSources };
