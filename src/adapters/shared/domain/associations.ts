import { normalizeScope, type MemoryScope } from '../../../contracts/identity.js';
import { UniqueConstraintError } from '../../../contracts/storage.js';
import type { Association, NewAssociation } from '../../../contracts/types.js';
import { nowSeconds } from '../../../core/validation.js';
import { dateOf } from '../input.js';
import { find, record, remove, select, type Operation, type Table, type Test } from './port.js';
import { add, SCOPE_COLUMNS } from './rows.js';

export const ASSOCIATIONS: Table<Association> = {
  name: 'associations',
  order: 'id',
  columns: {
    id: 'number',
    ...SCOPE_COLUMNS,
    visibility_class: 'text',
    source_kind: 'text',
    source_id: 'number',
    target_kind: 'text',
    target_id: 'number',
    association_type: 'text',
    provenance: 'text',
    confidence: 'number',
    auto_generated: 'flag',
    created_at: 'number',
  },
  unique: ['source_kind', 'source_id', 'target_kind', 'target_id', 'association_type'],
};

const atEnd =
  (end: 'source' | 'target') =>
  (kind: Association['source_kind'], id: number, scope: MemoryScope) =>
    select(
      ASSOCIATIONS,
      {
        scope,
        tests: [
          [`${end}_kind`, '=', kind],
          [`${end}_id`, '=', id],
        ],
      },
      { newest: true, via: `idx_assoc_${end}` },
    );

const isOf = (type: Association['association_type']): Test => ['association_type', '=', type];

export const associationReads = {
  getAssociationById: (id: number) => find(ASSOCIATIONS, { id }),
  getAssociationsFrom: atEnd('source'),
  getAssociationsTo: atEnd('target'),
  listAssociations: (scope: MemoryScope, type?: Association['association_type']) =>
    select(ASSOCIATIONS, { scope, tests: type && [isOf(type)] }, { newest: true }),
};

export const associationWrites = {
  *insertAssociation(input: NewAssociation): Operation<Association> {
    const { source_kind, source_id, target_kind, target_id, association_type } = input;
    const at = dateOf(input.created_at);
    const association = yield* add(
      ASSOCIATIONS,
      {
        ...normalizeScope(input),
        visibility_class: input.visibility_class ?? 'private',
        source_kind,
        source_id,
        target_kind,
        target_id,
        association_type,
        provenance: input.provenance ?? 'inferred',
        confidence: input.confidence ?? 0.8,
        auto_generated: input.auto_generated ?? false,
        created_at: at,
      },
      { type: 'association.created', at },
    );
    if (association) return association;
    throw new UniqueConstraintError(
      `Association already exists: ${source_kind}:${source_id} -> ${target_kind}:${target_id} (${association_type})`,
    );
  },

  *deleteAssociation(id: number): Operation<void> {
    const before = yield* find(ASSOCIATIONS, { id }, { lock: true });
    if (!before) return;
    yield* remove(ASSOCIATIONS, { id });
    yield* record({ type: 'association.deleted', before, at: nowSeconds() });
  },
};
