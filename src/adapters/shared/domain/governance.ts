import type {
  ContextContract,
  ContextEscalationPolicy,
  ContextInvariant,
  PersistedGovernanceState,
} from '../../../contracts/context-contract.js';
import type { MemoryScope } from '../../../contracts/identity.js';
import { nowSeconds } from '../../../core/validation.js';
import type { Change } from '../recorder.js';
import { find, record, select, type Operation, type Table } from './port.js';
import { put, SCOPE_COLUMNS } from './rows.js';

/** In all of these tables a scope has one row for each key. */
const KEPT = {
  id: 'number',
  ...SCOPE_COLUMNS,
  created_at: 'number',
  updated_at: 'number',
} as const;

const SCOPE_CONFIG: Table = {
  name: 'scope_config',
  isUnlogged: true,
  columns: { ...KEPT, config_key: 'text', config_value: 'text' },
};

interface Contract {
  name: string | null;
  is_default: boolean;
  is_deleted: boolean;
  contract_json: string | null;
}

const CONTRACTS: Table<Contract> = {
  name: 'context_contracts',
  order: 'id',
  columns: {
    ...KEPT,
    name: 'text',
    is_default: 'flag',
    is_deleted: 'flag',
    contract_json: 'text',
  },
};

interface Invariant {
  invariant_id: string;
  title: string | null;
  instruction: string | null;
  severity: ContextInvariant['severity'] | null;
  scope_level: ContextInvariant['scopeLevel'] | null;
  is_deleted: boolean;
}

const INVARIANTS: Table<Invariant> = {
  name: 'context_invariants',
  order: 'id',
  columns: {
    ...KEPT,
    invariant_id: 'text',
    title: 'text',
    instruction: 'text',
    severity: 'text',
    scope_level: 'text',
    is_deleted: 'flag',
  },
};

const POLICIES: Table<{ policy_json: string }> = {
  name: 'context_escalation_policies',
  columns: { ...KEPT, policy_json: 'text' },
};

const log = (
  scope: MemoryScope,
  id: string,
  event: Pick<Change, 'type' | 'after' | 'refs'>,
): Operation<string> => record({ ...event, owner: { scope, id }, at: nowSeconds() });

const toInvariant = (row: Invariant): ContextInvariant => ({
  id: row.invariant_id,
  title: row.title!,
  instruction: row.instruction!,
  ...(row.severity && { severity: row.severity }),
  ...(row.scope_level && { scopeLevel: row.scope_level }),
});

export const governanceReads = {
  *getScopeConfig(scope: MemoryScope, key: string): Operation<string | null> {
    const row = yield* find(SCOPE_CONFIG, { scope, tests: [['config_key', '=', key]] });
    return row?.config_value ?? null;
  },

  /** Lists are in the order in which their items were first set or deleted. */
  *getGovernanceState(scope: MemoryScope): Operation<PersistedGovernanceState | null> {
    const contracts = yield* select(CONTRACTS, { scope });
    const invariants = yield* select(INVARIANTS, { scope });
    const policy = yield* find(POLICIES, { scope });
    if (contracts.length === 0 && invariants.length === 0 && !policy) return null;
    const contractOf = (row: Contract): ContextContract => JSON.parse(row.contract_json!);
    const standard = contracts.find((row) => row.is_default);
    const named = contracts.filter((row) => !row.is_default);
    return {
      defaultContract:
        standard === undefined
          ? null
          : standard.is_deleted
            ? { state: 'cleared' }
            : { state: 'set', contract: contractOf(standard) },
      namedContracts: Object.fromEntries(
        named.filter((row) => !row.is_deleted).map((row) => [row.name!, contractOf(row)]),
      ),
      deletedContractNames: named.filter((row) => row.is_deleted).map((row) => row.name!),
      invariants: invariants.filter((row) => !row.is_deleted).map(toInvariant),
      deletedInvariantIds: invariants
        .filter((row) => row.is_deleted)
        .map((row) => row.invariant_id),
      escalationPolicy: policy && JSON.parse(policy.policy_json),
    };
  },
};

export const settingWrites = {
  *setScopeConfig(scope: MemoryScope, key: string, value: string): Operation<void> {
    yield* put(SCOPE_CONFIG, scope, { config_key: key }, { config_value: value });
  },
};

/** The last write wins. What was set before is in the events. */
export const governanceWrites = {
  *upsertDefaultContextContract(
    scope: MemoryScope,
    contract: ContextContract | null,
  ): Operation<void> {
    const contract_json = contract && JSON.stringify(contract);
    yield* put(CONTRACTS, scope, { is_default: true }, { is_deleted: !contract, contract_json });
    yield* log(scope, '__default__', {
      type: contract ? 'context_contract.set' : 'context_contract.deleted',
      after: contract ? { state: 'set', contract } : { state: 'cleared' },
      refs: { name: null, isDefault: true },
    });
  },

  *upsertNamedContextContract(
    scope: MemoryScope,
    name: string,
    contract: ContextContract,
  ): Operation<void> {
    const values = { is_deleted: false, contract_json: JSON.stringify(contract) };
    yield* put(CONTRACTS, scope, { is_default: false, name }, values);
    const refs = { name, isDefault: false };
    yield* log(scope, name, { type: 'context_contract.set', after: contract, refs });
  },

  *deleteNamedContextContract(scope: MemoryScope, name: string): Operation<boolean> {
    const none = { is_deleted: true, contract_json: null };
    const { before } = yield* put(CONTRACTS, scope, { is_default: false, name }, none);
    const existed = before !== null && !before.is_deleted;
    const refs = { name, isDefault: false, existed };
    yield* log(scope, name, { type: 'context_contract.deleted', refs });
    return existed;
  },

  *upsertContextInvariant(scope: MemoryScope, invariant: ContextInvariant): Operation<void> {
    const { id, title, instruction, severity = null, scopeLevel = null } = invariant;
    const values = {
      title,
      instruction,
      severity,
      scope_level: scopeLevel,
      is_deleted: false,
    };
    yield* put(INVARIANTS, scope, { invariant_id: id }, values);
    yield* log(scope, id, { type: 'context_invariant.set', after: invariant });
  },

  *deleteContextInvariant(scope: MemoryScope, invariantId: string): Operation<boolean> {
    const none = { title: null, instruction: null, severity: null, scope_level: null };
    const key = { invariant_id: invariantId };
    const { before } = yield* put(INVARIANTS, scope, key, { ...none, is_deleted: true });
    const existed = before !== null && !before.is_deleted;
    const refs = { invariantId, existed };
    yield* log(scope, invariantId, { type: 'context_invariant.deleted', refs });
    return existed;
  },

  *upsertContextEscalationPolicy(
    scope: MemoryScope,
    policy: ContextEscalationPolicy,
  ): Operation<void> {
    yield* put(POLICIES, scope, {}, { policy_json: JSON.stringify(policy) });
    yield* log(scope, '__policy__', {
      type: 'context_escalation_policy.set',
      after: policy,
    });
  },
};
