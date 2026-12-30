/**
 * The parameters of the operation table. A field says what a request may call a value, how it
 * is described to callers and how it is read, so one line covers MCP schemas, openapi.yaml and
 * the check of a request.
 */
import { normalizeTemporalId } from '../../contracts/temporal.js';
import {
  invalid,
  isRecord,
  optionalCount,
  optionalEnum,
  optionalInteger,
  optionalNumber,
  optionalString,
  parseActorRef,
  parseContextContract,
  parseLimit,
  requireEnum,
  requireString,
  type NumberRange,
} from '../parsing.js';

export interface Schema {
  type?: string;
  $ref?: string;
  description?: string;
  [keyword: string]: unknown;
}

/** How many events one state diff may read. */
export interface DiffLimits {
  defaultDiffMaxEvents: number;
  maxDiffMaxEvents: number;
}

export interface Field<T> {
  schema: Schema;
  read(value: unknown, name: string, limits: DiffLimits): T;
  /** What requests call it, if not the key in the table. */
  name?: string;
  required?: boolean;
  /** What stands in for it. */
  default?: unknown;
  /** Read, but not described to callers. */
  unlisted?: boolean;
  /** Sent in the query, even beside a body. */
  inQuery?: boolean;
}

/** One field for both transports, or one for each that takes the parameter. */
export type Param = Field<unknown> | { http?: Field<unknown>; mcp?: Field<unknown> };
export type Params = Record<string, Param>;

type Value<P> =
  P extends Field<infer T>
    ? T
    :
        | (P extends { http: Field<infer T> } ? T : undefined)
        | (P extends { mcp: Field<infer T> } ? T : undefined);
export type Values<P extends Params> = { [Key in keyof P]: Value<P[Key]> };

export function field<T>(
  schema: Schema,
  description: string | undefined,
  read: Field<T>['read'],
): Field<T> {
  return { schema: description ? { ...schema, description } : schema, read };
}

// What is done to a field

export function named<T>(name: string, of: Field<T>): Field<T> {
  return { ...of, name };
}

/** A parameter that both take alike, except that HTTP has its own name for it. */
export const renamed = <T>(httpName: string, of: Field<T>) => ({
  http: named(httpName, of),
  mcp: of,
});

export function needed<T>(of: Field<T>, message?: string): Field<NonNullable<T>> {
  return {
    ...of,
    required: true,
    read: (value, name, limits) =>
      of.read(value, name, limits) ?? invalid(message ?? `Missing or invalid field: ${name}`),
  };
}

export function orElse<T, D extends NonNullable<T>>(of: Field<T>, other: D): Field<NonNullable<T>> {
  return {
    ...of,
    default: other,
    read: (value, name, limits) => of.read(value ?? undefined, name, limits) ?? other,
  };
}

/** Empty text, 0 and false count as absent. */
export function blank<T>(of: Field<T>): Field<T> {
  return { ...of, read: (value, name, limits) => of.read(value || undefined, name, limits) };
}

/** Taken as sent: what is described is not enforced here. */
export function unchecked<T>(of: Field<T>): Field<T> {
  return { ...of, read: (value) => value as T };
}

// Text

export const text = (description?: string) =>
  field({ type: 'string' }, description, optionalString);
export const requiredText = (description?: string) => ({
  ...field({ type: 'string' }, description, requireString),
  required: true,
});
/** May be left out, not emptied. */
export const nonBlank = (description?: string) =>
  field({ type: 'string' }, description, (value, name) =>
    value == null ? undefined : requireString(value, name),
  );
/** A part of the path, which is there or the path would not match. */
export const pathText = (description?: string) => ({
  ...field({ type: 'string' }, description, String),
  required: true,
});
/** Anything, as text. */
export const anyText = (description?: string) =>
  field({ type: 'string' }, description, (value) => (value ? String(value) : undefined));
export const oneOf = <T extends string>(
  values: readonly T[],
  description?: string,
  shown: readonly T[] = values,
) =>
  field({ type: 'string', enum: shown }, description, (value, name) =>
    optionalEnum(value, values, name),
  );
export const requiredOneOf = <T extends string>(
  values: readonly T[],
  description?: string,
  shown?: readonly T[],
) => ({
  ...oneOf(values, description, shown),
  required: true,
  read: (value: unknown, name: string) => requireEnum(value, values, name),
});

const split = (value: unknown) => (value ? String(value).split(',') : undefined);
const splitAndTrim = (value: unknown) =>
  split(value)
    ?.map((item) => item.trim())
    .filter(Boolean);
export const csv = (description?: string) => field({ type: 'string' }, description, split);
export const trimmedCsv = (description?: string) =>
  field({ type: 'string' }, description, splitAndTrim);
export const csvOf = <T extends string>(values: readonly T[], description?: string) =>
  field({ type: 'string' }, description, (value, name) =>
    split(value)?.map((item) => requireEnum(item.trim(), values, name)),
  );

// Numbers

export const number = (description?: string, range?: NumberRange) =>
  field({ type: 'number' }, description, (value, name) => optionalNumber(value, name, range));
export const integer = (description?: string, range?: NumberRange) =>
  field({ type: 'integer' }, description, (value, name) => optionalInteger(value, name, range));
/** Seconds. Described as whole, though a fraction is taken. */
export const timestamp = (description?: string) => ({
  ...number(description),
  schema: integer(description).schema,
});
const spelledInteger = (value: unknown) =>
  value != null && value !== '' && Number.isInteger(Number(value)) ? Number(value) : undefined;
/** In a query: what is not a whole number is ignored, or refused with `message`. */
export const queryInteger = (description?: string, message?: string) =>
  field({ type: 'integer' }, description, (value) => {
    const parsed = spelledInteger(value);
    if (message && value && parsed === undefined) invalid(message);
    return parsed;
  });
/** In JSON: never text that spells a number. */
export const jsonInteger = (description?: string, message?: string) =>
  field({ type: 'integer' }, description, (value, name) => {
    if (value == null) return undefined;
    if (!Number.isInteger(value)) invalid(message ?? `Invalid field: ${name}`);
    return value as number;
  });
export const count = (description?: string) =>
  field({ type: 'integer' }, description, optionalCount);
export const positiveInteger = (description?: string) => ({
  required: true,
  ...field({ type: 'integer' }, description, (value, name) => {
    if (!Number.isInteger(value) || (value as number) <= 0) {
      invalid(`Missing or invalid field: ${name} (must be positive integer)`);
    }
    return value as number;
  }),
});
export const limit = (description?: string) => field({ type: 'integer' }, description, parseLimit);
/** The id of one record: in the path over HTTP, named `mcpName` over MCP. */
export const recordId = (mcpName: string, description?: string, pathName = 'id') => ({
  http: { ...field({ type: 'integer' }, undefined, Number), name: pathName, required: true },
  mcp: named(mcpName, needed(integer(description, { min: 1 }))),
});

// Yes or no

export const flag = (description?: string) =>
  field({ type: 'boolean' }, description, (value) => value === true);
export const queryFlag = (description?: string) =>
  field({ type: 'boolean' }, description, (value) =>
    value == null ? undefined : value === 'true',
  );
export const truthy = (description?: string) =>
  field({ type: 'boolean' }, description, (value) => (value == null ? undefined : Boolean(value)));

// Structures

/** A value of another type is ignored. */
export const only = <T extends 'string' | 'number' | 'boolean'>(type: T, description?: string) =>
  field(
    { type },
    description,
    (value) =>
      (typeof value === type ? value : undefined) as
        | { string: string; number: number; boolean: boolean }[T]
        | undefined,
  );
/** Anything but a list is ignored, and the items are taken as sent. */
export const list = <T = string>(description?: string, items: Schema = { type: 'string' }) =>
  field({ type: 'array', items }, description, (value) =>
    Array.isArray(value) ? (value as T[]) : undefined,
  );
export const texts = (description?: string) =>
  field({ type: 'array', items: { type: 'string' } }, description, (value) =>
    Array.isArray(value) ? value.map(String) : undefined,
  );
export const listOf = <T extends string>(
  values: readonly T[],
  description?: string,
  itemName = (name: string) => name,
) =>
  field({ type: 'array', items: { type: 'string', enum: values } }, description, (value, name) =>
    Array.isArray(value)
      ? value.map((item) => requireEnum(item, values, itemName(name)))
      : undefined,
  );
export const record = (description?: string, schema: Schema = {}) =>
  field({ type: 'object', ...schema }, description, (value) =>
    isRecord(value) ? value : undefined,
  );

export const actor = (description?: string) =>
  field({ $ref: '#/components/schemas/ActorRef' }, description, parseActorRef);
export const contract = (description?: string) =>
  field({ $ref: '#/components/schemas/ContextContract' }, description, parseContextContract);
export const temporalId = (description?: string) =>
  field({ anyOf: [{ type: 'number' }, { type: 'string' }] }, description, (value, name) => {
    if (value == null || value === '') return undefined;
    try {
      return normalizeTemporalId(value as string);
    } catch {
      return invalid(`Invalid field: ${name}`);
    }
  });
const bound = (description: string) => ({ type: 'integer', description });
export const timeRange = (description?: string) =>
  field(
    {
      type: 'object',
      properties: {
        start_at: bound('Unix timestamp lower bound'),
        end_at: bound('Unix timestamp upper bound'),
      },
    },
    description,
    (value, name) =>
      isRecord(value)
        ? {
            start_at: optionalNumber(value.start_at, `${name}.start_at`),
            end_at: optionalNumber(value.end_at, `${name}.end_at`),
          }
        : undefined,
  );
