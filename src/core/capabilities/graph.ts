import { matchesScope, normalizeScope, type MemoryScope } from '../../contracts/identity.js';
import {
  ResourceNotFoundError,
  ScopeMismatchError,
  ValidationError,
} from '../../contracts/errors.js';
import type { Association, AssociationTargetKind, NewAssociation } from '../../contracts/types.js';
import type { DiscoverOptions, DiscoveryReport } from '../../contracts/discovery.js';
import type { GraphReportOptions, GraphReport } from '../../contracts/graph-report.js';
import { traverseAssociations, type AssociationGraph } from '../associations.js';
import { getGraphReport } from '../graph-report.js';
import { discover } from '../discover.js';
import { assertAssociationEndpointInScope, resolveSyncAdapter } from '../manager-support.js';
import { readable } from '../readable.js';
import type { CapabilityContext } from './context.js';

/**
 * Graph namespace (Phase 6.2): associations between memory entities, graph
 * traversal, whole-graph reporting, and cluster/alias discovery.
 */
export interface GraphCapability {
  addAssociation(input: Omit<NewAssociation, keyof MemoryScope>): Promise<Association>;
  getAssociations(
    kind: AssociationTargetKind,
    id: number,
  ): Promise<{ from: Association[]; to: Association[] }>;
  traverseAssociations(
    kind: AssociationTargetKind,
    id: number,
    options?: { maxDepth?: number; maxNodes?: number },
  ): Promise<AssociationGraph>;
  removeAssociation(id: number): Promise<void>;
  getGraphReport(options?: GraphReportOptions): Promise<GraphReport>;
  discover(options?: DiscoverOptions): Promise<DiscoveryReport>;
}

export type GraphContext = Pick<CapabilityContext, 'asyncAdapter' | 'config'>;

export function createGraphCapability(ctx: GraphContext): GraphCapability {
  const { asyncAdapter: adapter, config } = ctx;
  const reads = readable(adapter, config);
  const sync = (method: string) => readable(resolveSyncAdapter(config, adapter, method), config);

  return {
    async addAssociation(input) {
      // Validate source/target IDs are positive integers. Callers (HTTP/MCP)
      // only check typeof number, so this is the authoritative guard.
      for (const end of ['source_id', 'target_id'] as const) {
        if (!Number.isInteger(input[end]) || input[end] <= 0) {
          throw new ValidationError(
            `addAssociation: ${end} must be a positive integer, got ${input[end]}`,
          );
        }
      }
      if (input.source_kind === input.target_kind && input.source_id === input.target_id) {
        throw new ValidationError('addAssociation: self-referential associations are not allowed');
      }
      // Validate confidence is in [0, 1] when provided.
      const given = input.confidence;
      if (given !== undefined && !(typeof given === 'number' && given >= 0 && given <= 1)) {
        throw new ValidationError(
          `addAssociation: confidence must be a number in [0, 1], got ${given}`,
        );
      }
      // Resolve source and target: both must exist and belong to the caller's
      // scope. Without this, callers can create orphaned or cross-scope edges,
      // polluting the graph and weakening isolation guarantees.
      const norm = normalizeScope(config.scope);
      const { source_kind, source_id, target_kind, target_id } = input;
      await assertAssociationEndpointInScope(adapter, norm, source_kind, source_id, 'source');
      await assertAssociationEndpointInScope(adapter, norm, target_kind, target_id, 'target');
      // When the caller does not specify provenance, infer from auto_generated:
      // user-created (non-auto) edges are 'extracted' with full confidence.
      const provenance = input.provenance ?? (input.auto_generated ? 'inferred' : 'extracted');
      const confidence = input.confidence ?? (input.auto_generated ? 0.8 : 1.0);
      return adapter.insertAssociation({
        ...input,
        ...norm,
        provenance,
        confidence,
      });
    },

    async getAssociations(kind, id) {
      const [from, to] = await Promise.all([
        reads.getAssociationsFrom(kind, id, config.scope),
        reads.getAssociationsTo(kind, id, config.scope),
      ]);
      return { from, to };
    },

    async traverseAssociations(kind, id, options) {
      return traverseAssociations(reads, config.scope, kind, id, options);
    },

    async removeAssociation(id) {
      // Scope safety: verify the association belongs to the current scope by
      // checking the association row's own scope columns. Scanning through
      // active knowledge/playbooks/WM/work items would incorrectly reject
      // associations attached to archived/expired/orphaned nodes, leaving
      // stale edges permanently in the graph.
      if (!Number.isInteger(id) || id <= 0) {
        throw new ValidationError(`removeAssociation: id must be a positive integer, got ${id}`);
      }
      const association = await adapter.getAssociationById(id);
      if (!association) {
        throw new ResourceNotFoundError(`Association ${id} not found`);
      }
      if (!matchesScope(association, config.scope)) {
        throw new ScopeMismatchError(`Association ${id} not found in the current scope`);
      }
      await adapter.deleteAssociation(id);
    },

    async getGraphReport(options) {
      return getGraphReport(sync('getGraphReport()'), config.scope, options);
    },

    async discover(options) {
      return discover(sync('discover()'), config.scope, options);
    },
  };
}
