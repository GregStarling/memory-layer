/**
 * One row of the operation table describes an operation to every surface: the HTTP server and
 * the MCP server answer from it, and openapi.yaml, the MCP tool schemas and the Python client
 * are generated from it.
 */
import type { MemoryScope, ScopeLevel } from '../../contracts/identity.js';
import type { MemoryEventType } from '../../contracts/observability.js';
import type { Principal, Reach } from '../../contracts/belief.js';
import type { MemoryManager } from '../../core/manager.js';
import type { ServerContext } from '../server-context.js';
import type { DiffLimits, Field, Params, Schema, Values } from './params.js';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH';
export type Transport = 'http' | 'mcp';

/** `admin` needs the admin key over HTTP and the admin tools over MCP. */
export type OperationAuth = 'tenant' | 'admin';

/** The frozen contexts of a server, one per session of a scope. */
export interface Snapshots {
  capture(
    scope: string | MemoryScope,
    sessionId: string,
    options: SnapshotOptions,
  ): Promise<unknown>;
  refresh(
    scope: string | MemoryScope,
    sessionId: string,
    options: SnapshotOptions,
  ): Promise<unknown>;
  get(scope: string | MemoryScope, sessionId: string): Promise<unknown>;
}

export interface SnapshotOptions {
  relevanceQuery?: string;
  contract?: string;
}

/** What an operation may use beside the memory of its scope. */
export interface Call {
  scope: string | MemoryScope;
  speaker: Principal;
  /** How far the speaker may rule. */
  reach: Reach;
  /** The widest level that the key may ask for, where it has one. */
  keyLevel?: ScopeLevel;
  server: ServerContext;
  snapshots: Snapshots;
  /** Refuses callers without admin rights. `what` is named in the answer. */
  requireAdmin(what: string): void;
}

/** A response of server-sent events. It begins with the first event. */
export interface EventStream {
  send(event: unknown): void;
  /** Also sends what the server's memories report, as far as the listener may see it. */
  listen(level: ScopeLevel, types?: Set<MemoryEventType>): void;
  /** Aborted when the client leaves. */
  signal: AbortSignal;
}

export interface OperationSpec<P extends Params = Params, Result = unknown> {
  /** Unique, stable internal name for the operation. */
  name: string;
  http: {
    method: HttpMethod;
    /**
     * Parameters use `{name}` with an optional matcher hint: `{id:int}` for digits,
     * `{kind:slug}` for `[a-z_]+`, `{name}` for any segment.
     */
    path: string;
    /** Of a successful answer. Defaults to 200. */
    status?: number;
    /** A write that takes nothing from a body, so one that cannot be read does not fail it. */
    ignoresBody?: boolean;
  };
  auth: OperationAuth;
  mcp?: {
    toolName: string;
    /** Advertised by default. The others need the admin tools to be on. */
    core: boolean;
    description: string;
  };
  params?: P;
  run?(memory: MemoryManager, params: Values<P>, call: Call): Promise<Result> | Result;
  /** `run` ignores `memory`: it uses that of a session, or none. An HTTP request then makes none. */
  withoutMemory?: true;
  /**
   * Answers over HTTP with events instead of the result of `run`. It is given no memory: that
   * one is made for a scope is an event too, and a listener who came first hears it.
   */
  stream?(params: Values<P>, call: Call, out: EventStream): Promise<void>;
  /** Where a transport answers with something else than the result. */
  reply?: { [T in Transport]?: (result: Result, params: Values<P>) => unknown };
}

/** Types `run` and `reply` by the row's own parameters. */
export function operation<P extends Params, Result>(spec: OperationSpec<P, Result>): OperationSpec {
  return spec as unknown as OperationSpec;
}

/** The names of the path's parameters. */
function pathNames({ http }: OperationSpec): string[] {
  return [...http.path.matchAll(/\{([^}:]+)/g)].map(([, name]) => name);
}

export function takesBody({ http }: OperationSpec): boolean {
  return http.method !== 'GET' && !http.ignoresBody;
}

export interface TransportField {
  key: string;
  name: string;
  field: Field<unknown>;
  /** Where an HTTP request carries it. */
  from: 'path' | 'query' | 'body';
}

/** The parameters that a transport takes. */
export function fieldsOf(op: OperationSpec, transport: Transport): TransportField[] {
  const inPath = pathNames(op);
  return Object.entries(op.params ?? {}).flatMap(([key, param]) => {
    const field = 'read' in param ? param : param[transport];
    if (!field) return [];
    const name = field.name ?? key;
    const from = inPath.includes(name)
      ? 'path'
      : takesBody(op) && !field.inQuery
        ? 'body'
        : 'query';
    return [{ key, name, field, from }];
  });
}

/** Reads and checks the parameters of a request, in the order of the table. */
export function readParams(
  fields: TransportField[],
  valueOf: (field: TransportField) => unknown,
  limits: DiffLimits,
): Record<string, unknown> {
  return Object.fromEntries(
    fields.map((entry) => [entry.key, entry.field.read(valueOf(entry), entry.name, limits)]),
  );
}

/** A server does not start with an operation it could not answer. */
export function assertRunnable(operations: readonly OperationSpec[]): void {
  for (const { name, run, stream, mcp } of operations) {
    if (!run && (mcp || !stream)) throw new Error(`Operation has no run function: ${name}`);
  }
}

/** MCP clients have always been told `number` for whole numbers, and `object` for named schemas. */
function mcpSchema({ $ref, ...schema }: Schema): Schema {
  if ($ref) return { type: 'object', ...schema };
  if (schema.type === 'integer') return { ...schema, type: 'number' };
  if (!schema.properties) return schema;
  const properties = Object.entries(schema.properties as Record<string, Schema>);
  return {
    ...schema,
    properties: Object.fromEntries(properties.map(([name, inner]) => [name, mcpSchema(inner)])),
  };
}

export interface McpTool {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
  };
}

export function toolOf(op: OperationSpec & { mcp: object }): McpTool {
  const fields = fieldsOf(op, 'mcp').filter(({ field }) => !field.unlisted);
  const required = fields.filter(({ field }) => field.required).map(({ name }) => name);
  return {
    name: op.mcp.toolName,
    description: op.mcp.description,
    inputSchema: {
      type: 'object',
      properties: Object.fromEntries(
        fields.map(({ name, field }) => [name, mcpSchema(field.schema)]),
      ),
      ...(required.length > 0 ? { required } : {}),
    },
  };
}

/** Collapse every `{...}` path parameter to `{}` so a registry path and its
 * documented spec path compare equal regardless of param name or matcher hint. */
export function normalizeOperationPath(path: string): string {
  return path.replace(/\{[^}]+\}/g, '{}');
}

function paramPattern(hint: string | undefined): string {
  switch (hint) {
    case 'int':
      return '(\\d+)';
    case 'slug':
      return '([a-z_]+)';
    default:
      return '([^/]+)';
  }
}

export interface OperationMatch {
  spec: OperationSpec;
  params: Record<string, string>;
}

/** Finds the operation of a method and path, with the values in the path. The first match wins. */
export function createOperationMatcher(
  operations: readonly OperationSpec[],
): (method: string, path: string) => OperationMatch | undefined {
  const compiled = operations.map((spec) => ({
    spec,
    names: pathNames(spec),
    regexp: new RegExp(
      `^${spec.http.path.replace(/\{[^}:]+:?([^}]*)\}/g, (_all, hint: string) => paramPattern(hint))}$`,
    ),
  }));
  return (method, path) => {
    for (const { spec, names, regexp } of compiled) {
      const match = spec.http.method === method && regexp.exec(path);
      if (!match) continue;
      const params = names.map((name, index) => [name, decodeURIComponent(match[index + 1])]);
      return { spec, params: Object.fromEntries(params) };
    }
    return undefined;
  };
}
