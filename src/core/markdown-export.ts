import type { AsyncStorageAdapter } from '../contracts/async-storage.js';
import type { MemoryScope } from '../contracts/identity.js';
import type { MarkdownExportOptions, MarkdownExportResult } from '../contracts/export.js';
import { limitFor } from '../adapters/shared/input.js';
import { MEMORY_EXPORT_MARKER } from '../contracts/belief.js';
import { later } from '../contracts/native-sync.js';
import type { MemoryEventRecord, TemporalId, TimelineResult } from '../contracts/temporal.js';
import type { KnowledgeMemory, PaginationOptions } from '../contracts/types.js';
import { standingLabel } from './formatter.js';
import { proofsOf, withProof } from './proofs.js';
import { readable } from './readable.js';

/** Of a list that is read to its end, so many at a time. */
const PAGE = 500;

function formatValidityWindow({ valid_from: from, valid_until: until }: KnowledgeMemory) {
  const formatDate = (epoch: number): string => new Date(epoch * 1000).toISOString().slice(0, 10);
  if (from != null && until != null) return `valid: ${formatDate(from)} – ${formatDate(until)}`;
  if (from != null) return `valid from: ${formatDate(from)}`;
  return until != null ? `valid until: ${formatDate(until)}` : null;
}

function sanitizeMarkdownUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  if (/^(?:javascript|data):/i.test(trimmed)) {
    return null;
  }
  try {
    return encodeURI(trimmed)
      .replaceAll('(', '%28')
      .replaceAll(')', '%29')
      .replaceAll('[', '%5B')
      .replaceAll(']', '%5D');
  } catch {
    return null;
  }
}

const OWN_FILES = ['index', 'changelog', 'sources'];

/** The name of a file for any name, which stays in its folder and takes the place of no other file. */
function safeName(name: string): string {
  const safe = name.replace(/[^\p{L}\p{N}_-]/gu, '_').slice(0, 100) || '_empty';
  return OWN_FILES.includes(safe.toLowerCase()) ? `_${safe}` : safe;
}

interface Group {
  name: string;
  facts: Set<KnowledgeMemory>;
}

function groupsOf(knowledge: KnowledgeMemory[], by: MarkdownExportOptions['groupBy']): Group[] {
  const namesOf = (fact: KnowledgeMemory): string[] => {
    if (by === 'flat') return ['all'];
    if (by === 'topic') return [fact.fact_subject ?? 'general'];
    if (by === 'tag') return fact.tags.length > 0 ? fact.tags : ['_untagged'];
    return [fact.knowledge_class];
  };
  // Some disks take two names that differ in their case for one.
  const groups = new Map<string, Group>(
    by === 'flat' ? [['all', { name: 'all', facts: new Set() }]] : [],
  );
  for (const fact of knowledge) {
    for (const name of namesOf(fact).map(safeName)) {
      const key = name.toLowerCase();
      const group = groups.get(key) ?? { name, facts: new Set() };
      groups.set(key, group);
      group.facts.add(fact);
    }
  }
  return [...groups.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** How many facts there are of each kind. */
function countsBy(title: string, kinds: string[]): string[] {
  if (kinds.length === 0) return [];
  const counts = new Map<string, number>();
  for (const kind of kinds) counts.set(kind, (counts.get(kind) ?? 0) + 1);
  const lines = [...counts].sort().map(([kind, count]) => `- ${kind}: ${count}`);
  return [`### By ${title}`, '', ...lines, ''];
}

async function changelogOf(
  adapter: AsyncStorageAdapter,
  scope: MemoryScope,
  most: number,
): Promise<string[]> {
  let latest: MemoryEventRecord[] = [];
  let cursor: TemporalId | null = null;
  // The log is read from its start, so the latest entries come last.
  do {
    const page: TimelineResult = await adapter.listMemoryEvents(scope, {
      limit: PAGE,
      ...(cursor !== null && { cursor }),
    });
    latest = [...latest, ...page.events].slice(-most);
    cursor = page.nextCursor;
  } while (cursor !== null);
  return latest.map(({ event_type: type, entity_kind: kind, entity_id: id, created_at: at }) => {
    return `- **${type}** on ${kind}/${id} — ${new Date(at * 1000).toISOString()}`;
  });
}

async function documentsOf(adapter: AsyncStorageAdapter, scope: MemoryScope): Promise<string[]> {
  const lines: string[] = [];
  let cursor: PaginationOptions['cursor'];
  do {
    const page = await adapter.listSourceDocuments(scope, { limit: PAGE, cursor });
    for (const { title, url, status, fact_count: count } of page.items) {
      const safeUrl = url ? sanitizeMarkdownUrl(url) : null;
      lines.push(`- **${title}**${safeUrl ? ` — [link](${safeUrl})` : ''}`);
      lines.push(`  - Status: ${status}, Facts: ${count}`);
    }
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return lines;
}

export async function exportAsMarkdown(
  adapter: AsyncStorageAdapter,
  scope: MemoryScope,
  options: MarkdownExportOptions = {},
): Promise<MarkdownExportResult> {
  const { filterByTags = [], changelogLimit = 50 } = options;
  const active = await adapter.getActiveKnowledgeMemory(scope);
  const knowledge = active.filter(
    ({ tags }) => filterByTags.length === 0 || tags.some((tag) => filterByTags.includes(tag)),
  );
  const associations = await readable(adapter)
    .listAssociations(scope)
    .catch(() => []);
  const groups = groupsOf(knowledge, options.groupBy);

  const files = new Map<string, string>();
  const write = (name: string, title: string, lines: string[]): void => {
    files.set(`${name}.md`, [MEMORY_EXPORT_MARKER, `# ${title}`, '', ...lines, ''].join('\n'));
  };
  const linkTo = (name: string): string => `- [${name}](${encodeURIComponent(name)}.md)`;
  write('index', 'Knowledge Base', [
    '## Summary',
    '',
    `- **Total facts**: ${knowledge.length}`,
    `- **Associations**: ${associations.length}`,
    '',
    ...countsBy(
      'State',
      knowledge.map((fact) => fact.knowledge_state),
    ),
    ...countsBy(
      'Class',
      knowledge.map((fact) => fact.knowledge_class),
    ),
    ...(groups.length > 0
      ? ['## Contents', '', ...groups.map(({ name }) => linkTo(name)), '']
      : []),
    ...(options.includeChangelog ? [linkTo('changelog')] : []),
    ...(options.includeSourceDocuments ? [linkTo('sources')] : []),
  ]);

  for (const { name, facts } of groups) {
    const lines: string[] = [];
    const bullets = [...facts].map((fact) => {
      const about = [
        ...standingLabel(fact.knowledge_state),
        ...(options.includeTrustMetadata
          ? [
              `trust: ${fact.trust_score.toFixed(2)}`,
              `state: ${fact.knowledge_state}`,
              `evidence: ${fact.evidence_count}`,
            ]
          : []),
        formatValidityWindow(fact) ?? [],
      ].flat();
      return {
        id: fact.id,
        text: `${fact.fact}${about.length > 0 ? ` (${about.join(', ')})` : ''}`,
      };
    });
    const proofs = await later(proofsOf(adapter, scope, bullets));
    for (const [i, fact] of [...facts].entries()) {
      lines.push(`- ${withProof(bullets[i], proofs[i])}`);
      if (!options.includeEvidence) continue;
      // Not every store can list evidence.
      const evidence = await adapter.listKnowledgeEvidenceForKnowledge(fact.id).catch(() => []);
      for (const { id, source_type: type, support_polarity: polarity } of evidence) {
        lines.push(`  - Evidence #${id}: ${type} (${polarity})`);
      }
    }
    write(name, name, lines);
  }

  const orNote = (entries: Promise<string[]>, none: string, unable: string): Promise<string[]> =>
    entries.then((lines) => (lines.length > 0 ? lines : [none])).catch(() => [unable]);
  if (options.includeChangelog) {
    const entries = changelogLimit > 0 ? changelogOf(adapter, scope, limitFor(changelogLimit)) : [];
    const lines = Promise.resolve(entries);
    const [none, unable] = ['No events recorded.', 'Unable to retrieve events.'];
    write('changelog', 'Changelog', await orNote(lines, none, unable));
  }
  if (options.includeSourceDocuments) {
    const [none, unable] = ['No source documents.', 'Unable to retrieve source documents.'];
    write('sources', 'Source Documents', await orNote(documentsOf(adapter, scope), none, unable));
  }

  return {
    files,
    stats: {
      totalFacts: knowledge.length,
      totalFiles: files.size,
      totalAssociations: associations.length,
    },
  };
}
