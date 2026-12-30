import type { AliasMap } from '../contracts/aliases.js';
import type { OntologyConfig } from '../contracts/ontology.js';
import { ValidationError } from '../contracts/errors.js';
import {
  ASSOCIATION_TYPES,
  KNOWLEDGE_CLASSES,
} from '../contracts/types.js';

export const SCOPE_CONFIG_KEYS = {
  aliases: 'aliases',
  ontology: 'ontology',
} as const;

export type ScopeConfigKey = (typeof SCOPE_CONFIG_KEYS)[keyof typeof SCOPE_CONFIG_KEYS];

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function invalidField(path: string): ValidationError {
  return new ValidationError(`Invalid field: ${path}`);
}

function requireString(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw invalidField(path);
  }
  return value.trim();
}

type Read<T> = (value: unknown, path: string) => T;

const flag: Read<boolean> = (value, path) => {
  if (typeof value !== 'boolean') throw invalidField(path);
  return value;
};

const oneOf = <T extends string>(allowed: readonly T[]): Read<T> => (value, path) => {
  const name = requireString(value, path) as T;
  if (!allowed.includes(name)) throw invalidField(path);
  return name;
};

const arrayOf = <T>(read: Read<T>): Read<T[]> => (value, path) => {
  if (!Array.isArray(value)) throw invalidField(path);
  return value.map((entry, i) => read(entry, `${path}[${i}]`));
};

const strings = arrayOf(requireString);
const relation = oneOf(ASSOCIATION_TYPES);
const baseClass = oneOf(KNOWLEDGE_CLASSES);

export function normalizeAliasMap(value: unknown, path = 'aliases'): AliasMap {
  if (!isRecord(value)) {
    throw invalidField(path);
  }
  const normalized: AliasMap = {};
  for (const [canonical, aliases] of Object.entries(value)) {
    const canonicalName = requireString(canonical, `${path}.<key>`);
    const aliasValues = strings(aliases, `${path}.${canonicalName}`);
    normalized[canonicalName] = [...new Set(aliasValues)];
  }
  return normalized;
}

type Field = <T>(name: string, read: Read<T>) => T;

/** Read each entry with its own field names, keeping the full path in validation errors. */
function entries<T>(parse: (field: Field) => T) {
  return arrayOf((entry, path) => {
    if (!isRecord(entry)) throw invalidField(path);
    return parse((key, read) => read(entry[key], `${path}.${key}`));
  });
}

const entities = entries((field) => ({
  name: field('name', requireString),
  description: field('description', requireString),
  extendsClass: field('extendsClass', (v, at) => v == null ? undefined : baseClass(v, at)),
  allowedRelationships: field('allowedRelationships', arrayOf(relation)),
}));

const constraints = entries((field) => ({
  sourceType: field('sourceType', requireString),
  targetType: field('targetType', requireString),
  relationshipType: field('relationshipType', relation),
  bidirectional: field('bidirectional', flag),
}));

const rules = entries((field) => ({
  id: field('id', requireString),
  description: field('description', requireString),
  appliesTo: field('appliesTo', strings),
  severity: field('severity', oneOf(['error', 'warning'] as const)),
}));

export function normalizeOntologyConfig(value: unknown, path = 'ontology'): OntologyConfig {
  if (!isRecord(value)) throw invalidField(path);
  for (const key of ['entityTypes', 'relationshipConstraints', 'validationRules'])
    if (!Array.isArray(value[key])) throw invalidField(`${path}.${key}`);
  return {
    entityTypes: entities(value.entityTypes, `${path}.entityTypes`),
    relationshipConstraints: constraints(
      value.relationshipConstraints,
      `${path}.relationshipConstraints`,
    ),
    validationRules: rules(value.validationRules, `${path}.validationRules`),
  };
}

export function serializeAliases(aliasMap: AliasMap): string {
  return JSON.stringify(normalizeAliasMap(aliasMap));
}

function parseConfig<T>(value: string | null, normalize: (data: unknown) => T): T | undefined {
  if (value == null) return undefined;
  try {
    return normalize(JSON.parse(value));
  } catch {
    return undefined;
  }
}

export function parseAliases(value: string | null): AliasMap | undefined {
  return parseConfig(value, normalizeAliasMap);
}

export function serializeOntology(ontology: OntologyConfig): string {
  return JSON.stringify(normalizeOntologyConfig(ontology));
}

export function parseOntology(value: string | null): OntologyConfig | undefined {
  return parseConfig(value, normalizeOntologyConfig);
}
