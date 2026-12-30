import type { OntologyConfig, EntityTypeDefinition } from '../contracts/ontology.js';
import type { FactType, KnowledgeClass, KnowledgeMemory, Association } from '../contracts/types.js';
import type { LintIssue } from '../contracts/lint.js';
import type { NormalizedExtractedFact } from './extractor.js';

/** What a rule asks of a fact, by the id of the rule. */
type Part = 'subject' | 'attribute' | 'value';
const REQUIRED = new Map<string, { part: Part; named: string }>([
  ['require_subject', { part: 'subject', named: 'a subject' }],
  ['require_attribute', { part: 'attribute', named: 'an attribute' }],
  ['require_value', { part: 'value', named: 'a value' }],
]);

const violation = (
  message: string,
  knowledgeIds: number[],
  details: Record<string, unknown>,
): LintIssue => ({
  severity: 'warning',
  category: 'ontology_violation',
  message,
  knowledgeIds,
  details,
});

/**
 * Result of validating a knowledge fact against ontology constraints.
 */
export interface OntologyValidationResult {
  valid: boolean;
  warnings: OntologyViolation[];
  errors: OntologyViolation[];
}

export interface OntologyViolation {
  ruleId: string | null;
  message: string;
  severity: 'warning' | 'error';
  entityType?: string;
  relationshipType?: string;
}

/**
 * Look up the entity type definition for a knowledge class.
 * Returns the matching EntityTypeDefinition if found, or undefined.
 */
export function resolveEntityType(
  knowledgeClass: KnowledgeClass | string,
  config: OntologyConfig,
): EntityTypeDefinition | undefined {
  return config.entityTypes.find(
    (et) => et.name === knowledgeClass || et.extendsClass === knowledgeClass,
  );
}

/**
 * Get all entity type names defined in the ontology, including built-in classes
 * that are extended by entity type definitions.
 */
export function getDefinedEntityTypes(config: OntologyConfig): Set<string> {
  return new Set(
    config.entityTypes.flatMap(({ name, extendsClass }) =>
      extendsClass ? [name, extendsClass] : [name],
    ),
  );
}

/**
 * Derive the knowledge class from a fact type, matching the orchestrator's mapping.
 */
export function inferKnowledgeClass(factType: FactType): KnowledgeClass {
  if (factType === 'entity') return 'identity';
  if (factType === 'preference') return 'preference';
  if (factType === 'constraint') return 'constraint';
  if (factType === 'decision') return 'procedure';
  return 'project_fact';
}

/**
 * Validate an extracted fact against ontology entity type definitions.
 * Returns warnings for facts whose inferred knowledge_class doesn't match any defined entity type.
 */
export function validateFactEntityType(
  fact: NormalizedExtractedFact,
  config: OntologyConfig,
): OntologyViolation[] {
  const factClass = inferKnowledgeClass(fact.factType);
  if (config.entityTypes.length === 0 || getDefinedEntityTypes(config).has(factClass)) return [];
  return [
    {
      ruleId: null,
      message: `Knowledge class '${factClass}' (from fact type '${fact.factType}') is not defined in the ontology`,
      severity: 'warning',
      entityType: factClass,
    },
  ];
}

/**
 * Validate a relationship (association) against ontology constraints.
 * Checks that the source and target entity types are allowed for the given
 * relationship type.
 */
export function validateRelationship(
  sourceClass: string,
  targetClass: string,
  relationshipType: string,
  config: OntologyConfig,
): OntologyViolation[] {
  const constraints = config.relationshipConstraints.filter(
    (constraint) => constraint.relationshipType === relationshipType,
  );
  const isPermitted = constraints.some(
    ({ sourceType, targetType, bidirectional }) =>
      (sourceType === sourceClass && targetType === targetClass) ||
      (bidirectional && sourceType === targetClass && targetType === sourceClass),
  );
  if (constraints.length === 0 || isPermitted) return [];
  return [
    {
      ruleId: null,
      message: `Relationship '${relationshipType}' between '${sourceClass}' and '${targetClass}' violates ontology constraints`,
      severity: 'warning',
      entityType: sourceClass,
      relationshipType,
    },
  ];
}

/**
 * Validate a fact against ontology validation rules.
 */
export function validateRules(
  fact: NormalizedExtractedFact,
  config: OntologyConfig,
): OntologyViolation[] {
  const factClass = inferKnowledgeClass(fact.factType);
  return config.validationRules.flatMap(({ id, description, severity, appliesTo }) => {
    const required = REQUIRED.get(id);
    const applies = appliesTo.length === 0 || appliesTo.includes(factClass);
    if (!required || !applies || fact[required.part]) return [];
    const message = `${description}: fact is missing ${required.named}`;
    return [{ ruleId: id, message, severity, entityType: factClass }];
  });
}

/**
 * Full validation of an extracted fact against all ontology constraints.
 */
export function validateFact(
  fact: NormalizedExtractedFact,
  config: OntologyConfig,
): OntologyValidationResult {
  const violations = [...validateFactEntityType(fact, config), ...validateRules(fact, config)];
  const warnings = violations.filter(({ severity }) => severity === 'warning');
  const errors = violations.filter(({ severity }) => severity === 'error');
  return { valid: errors.length === 0, warnings, errors };
}

/**
 * Validate extracted facts against ontology and return violations.
 * Facts with error-level violations are filtered out.
 * Facts with warning-level violations pass through with warnings collected.
 */
export function validateExtractedFacts(
  facts: NormalizedExtractedFact[],
  config: OntologyConfig | undefined,
): { facts: NormalizedExtractedFact[]; violations: OntologyViolation[] } {
  if (!config) return { facts, violations: [] };

  const results = facts.map((fact) => ({ fact, ...validateFact(fact, config) }));
  return {
    facts: results.filter(({ valid }) => valid).map(({ fact }) => fact),
    violations: results.flatMap(({ warnings, errors }) => [...warnings, ...errors]),
  };
}

/**
 * Check existing knowledge and associations against ontology constraints
 * and return lint issues for violations. Used by the lint system to surface
 * ontology problems in lint reports.
 */
export function checkOntologyViolations(
  knowledge: KnowledgeMemory[],
  associations: Association[],
  config: OntologyConfig | undefined,
): LintIssue[] {
  if (!config) return [];

  const defined = getDefinedEntityTypes(config);
  const unknown =
    config.entityTypes.length === 0 ? [] : knowledge.filter((k) => !defined.has(k.knowledge_class));
  const byId = new Map(knowledge.map((k) => [k.id, k]));
  return [
    ...unknown.map(({ id, fact, knowledge_class: knowledgeClass }) =>
      violation(
        `Knowledge #${id} has class '${knowledgeClass}' which is not defined in the ontology`,
        [id],
        { fact, knowledgeClass },
      ),
    ),
    ...associations.flatMap((association) => {
      const { id, source_id, target_id, association_type: associationType } = association;
      if (association.source_kind !== 'knowledge' || association.target_kind !== 'knowledge')
        return [];
      const sourceClass = byId.get(source_id)?.knowledge_class;
      const targetClass = byId.get(target_id)?.knowledge_class;
      if (!sourceClass || !targetClass) return [];
      return validateRelationship(sourceClass, targetClass, associationType, config).map(
        ({ message }) =>
          violation(message, [source_id, target_id], {
            associationId: id,
            associationType,
            sourceClass,
            targetClass,
          }),
      );
    }),
    ...config.validationRules.flatMap(({ id: ruleId, description, appliesTo }) => {
      const required = REQUIRED.get(ruleId);
      if (!required) return [];
      return knowledge
        .filter((k) => appliesTo.length === 0 || appliesTo.includes(k.knowledge_class))
        .filter((k) => !k[`fact_${required.part}`])
        .map(({ id, fact }) =>
          violation(`${description}: Knowledge #${id} is missing ${required.named}`, [id], {
            fact,
            ruleId,
          }),
        );
    }),
  ];
}
