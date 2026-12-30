#!/usr/bin/env node
/**
 * Writes what a request may carry into openapi.yaml: the parameters and bodies of all paths,
 * from the operation table, and the package version. Summaries and responses stay as authored.
 *
 *   npm run build && node scripts/generate-openapi.mjs
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const SCOPE_PARAMETERS = ['ScopeTenant', 'ScopeSystem', 'ScopeWorkspace', 'ScopeCollaboration', 'ScopeId'].map(
  (name) => ({ $ref: `#/components/parameters/${name}` }),
);

const scalar = (value) =>
  typeof value === 'string' && !/^[A-Za-z](?!.*(: | #))/.test(value) ? `'${value.replaceAll("'", "''")}'` : String(value);

/** The lines of a map, indented by `depth` spaces. */
function yaml(map, depth) {
  const pad = ' '.repeat(depth);
  return Object.entries(map).flatMap(([key, value]) => {
    if (value === undefined) return [];
    if (typeof value !== 'object') return [`${pad}${key}: ${scalar(value)}`];
    if (!Array.isArray(value)) return [`${pad}${key}:`, ...yaml(value, depth + 2)];
    if (typeof value[0] !== 'object') return [`${pad}${key}: [${value.map(scalar).join(', ')}]`];
    return [
      `${pad}${key}:`,
      ...value.flatMap((item) => {
        const [first, ...rest] = yaml(item, depth + 4);
        return [`${pad}  - ${first.trimStart()}`, ...rest];
      }),
    ];
  });
}

const schemaOf = (field) => ({ ...field.schema, default: field.default });

function parameter({ name, field, from }) {
  const { description, ...schema } = schemaOf(field);
  return { name, in: from, required: field.required, description, schema };
}

function bodySchema(fields) {
  const required = fields.filter(({ field }) => field.required).map(({ name }) => name);
  const properties = Object.fromEntries(fields.map(({ name, field }) => [name, schemaOf(field)]));
  return {
    type: 'object',
    required: required.length > 0 ? required : undefined,
    properties: { ...properties, scope: { $ref: '#/components/schemas/Scope' } },
  };
}

export function renderOpenApi(spec, version, { OPERATIONS, fieldsOf, takesBody }) {
  const lines = spec.replace(/^ {2}version: .*$/m, `  version: ${version}`).split('\n');
  /** Where the block that begins at `start` ends. */
  const endOf = (start) => {
    const depth = lines[start].search(/\S/);
    const end = lines.findIndex((line, at) => at > start && line.trim() && line.search(/\S/) <= depth);
    return end < 0 ? lines.length : end;
  };
  /** Where a line is, inside the block that begins at `block`. */
  const find = (text, block) => {
    if (block < 0) return -1;
    const at = lines.indexOf(text, block);
    return at < endOf(block) ? at : -1;
  };
  const take = (block) => (block < 0 ? [] : lines.splice(block, endOf(block) - block));

  for (const op of OPERATIONS) {
    const { method, path } = op.http;
    const pathLine = lines.indexOf(`  ${path.replace(/:\w+\}/g, '}')}:`);
    const start = find(`    ${method.toLowerCase()}:`, pathLine);
    if (start < 0) throw new Error(`openapi.yaml has no summary and responses for ${method} ${path}`);

    const fields = fieldsOf(op, 'http');
    const parameters = fields.filter(({ from }) => from !== 'body').map(parameter);
    if (!takesBody(op)) parameters.push(...SCOPE_PARAMETERS);
    take(find('      parameters:', start));
    const oldBody = take(find('      requestBody:', start)).join('\n');

    const schema = bodySchema(fields.filter(({ from }) => from === 'body'));
    const [ref, name] = /\$ref: '(#\/components\/schemas\/(\w+Request))'/.exec(oldBody)?.slice(1) ?? [];
    const requestBody = {
      required: schema.required !== undefined,
      content: { 'application/json': { schema: ref ? { $ref: ref } : schema } },
    };
    const request = {
      parameters: parameters.length > 0 ? parameters : undefined,
      requestBody: takesBody(op) ? requestBody : undefined,
    };
    lines.splice(find('      responses:', start), 0, ...yaml(request, 6));
    if (name) {
      const component = lines.indexOf(`    ${name}:`);
      lines.splice(component + 1, endOf(component) - component - 1, ...yaml(schema, 6));
    }
  }
  return lines.join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = new URL('../openapi.yaml', import.meta.url);
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const { OPERATIONS } = await import('../dist/server/operations/registry.js');
  const types = await import('../dist/server/operations/types.js');
  writeFileSync(file, renderOpenApi(readFileSync(file, 'utf8'), version, { OPERATIONS, ...types }));
}
