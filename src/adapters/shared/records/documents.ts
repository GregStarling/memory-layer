import { normalizeScope, type MemoryScope } from '../../../contracts/identity.js';
import type {
  NewSourceDocument,
  PaginatedResult,
  PaginationOptions,
  SourceDocument,
  SourceDocumentPatch,
} from '../../../contracts/types.js';
import { nowSeconds } from '../../../core/validation.js';
import { boundedLimit } from '../input.js';
import { find, select, type Operation, type Table, type Test } from '../domain/port.js';
import { add, change, given, isEmpty, SCOPE_COLUMNS } from '../domain/rows.js';

const DOCUMENTS: Table<SourceDocument> = {
  name: 'source_documents',
  order: 'id',
  columns: {
    id: 'number',
    ...SCOPE_COLUMNS,
    title: 'text',
    content_hash: 'text',
    mime_type: 'text',
    url: 'text',
    metadata: 'json',
    status: 'text',
    fact_count: 'number',
    token_estimate: 'number',
    created_at: 'number',
    processed_at: 'number',
  },
};

export const documentReads = {
  getSourceDocumentById: (id: number) => find(DOCUMENTS, { id }),

  getSourceDocumentByHash: (contentHash: string, scope: MemoryScope) =>
    find(DOCUMENTS, { scope, tests: [['content_hash', '=', contentHash]] }),

  *listSourceDocuments(
    scope: MemoryScope,
    options: PaginationOptions = {},
  ): Operation<PaginatedResult<SourceDocument>> {
    const limit = boundedLimit(options.limit ?? 50);
    const after: Test[] = options.cursor == null ? [] : [['id', '<', options.cursor]];
    const reading = { newest: true, limit: limit + 1 };
    const rows = yield* select(DOCUMENTS, { scope, tests: after }, reading);
    const items = rows.slice(0, limit);
    const hasMore = rows.length > limit;
    return { items, hasMore, nextCursor: hasMore ? items[limit - 1].id : null };
  },
};

export const documentWrites = {
  *insertSourceDocument(input: NewSourceDocument): Operation<SourceDocument> {
    const at = nowSeconds();
    const document = yield* add(
      DOCUMENTS,
      {
        ...normalizeScope(input),
        title: input.title,
        content_hash: input.content_hash,
        mime_type: input.mime_type ?? 'text/plain',
        url: input.url ?? null,
        metadata: input.metadata ?? {},
        status: input.status ?? 'pending',
        fact_count: 0,
        token_estimate: input.token_estimate ?? 0,
        created_at: at,
        processed_at: null,
      },
      { type: 'source_document.created', at },
    );
    return document!;
  },

  *updateSourceDocument(
    id: number,
    input: SourceDocumentPatch,
  ): Operation<SourceDocument | null> {
    const patch = given(input, ['status', 'fact_count', 'processed_at', 'content_hash']);
    const document = yield* find(DOCUMENTS, { id }, { lock: true });
    if (!document || isEmpty(patch)) return document;
    return yield* change<SourceDocument>(DOCUMENTS, document, patch, {
      type: 'source_document.updated',
      patch,
      at: nowSeconds(),
    });
  },
};
