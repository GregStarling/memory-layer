#!/usr/bin/env node

const args = process.argv.slice(2);

// Self-contained: works on plain files, so it needs no database or server.
if (args[0] === 'experience') {
  const { runExperienceCommand } = await import('../dist/cli/experience.js');
  let [stream, text, code] = [process.stdout, '', 0];
  try {
    text = runExperienceCommand(args.slice(1));
  } catch (error) {
    [stream, text, code] = [process.stderr, error.message, 1];
  }
  // A reader such as `head` may stop early. That is no error.
  stream.on('error', (error) => process.exit(error.code === 'EPIPE' ? code : 1));
  // Exit only once a slow reader has taken everything.
  await new Promise((done) => stream.write(`${text}\n`, done));
  process.exit(code);
}

function getArg(name) {
  const index = args.indexOf(`--${name}`);
  if (index === -1) return undefined;
  return args[index + 1];
}

if (args.includes('--help') || args.includes('-h')) {
  console.log(`
memory-layer - Drop-in memory server for AI systems

Usage:
  memory-layer serve [options]
  memory-layer inspect <knowledge|audits|monitor|compactions|reverification|changes> [options]
  memory-layer why|when <ref> [options]
                       Why something is believed, and since when (<ref>: the id of a fact)
  memory-layer correct <ref> [--to <claim>] --reason <why> [options]
                       Say that something is wrong; --kind changed if it was true before
                       (<ref>: 12, or turn:4 for the words of a turn)
  memory-layer branch <ref> [--to <claim>] --reason <why> [--question <q>] [options]
                       Try a correction without storing it
  memory-layer bisect --question <q> --shows <text> [options]
                       Since when the context for it shows that, or no longer does, and why
  memory-layer proposals [options]
                       Corrections that wait for a decision
  memory-layer experience <record|compile|decide|explain|dream|sources|revoke|merge|trim> [options]
                       Turn past decisions into lessons for another agent (experience --help)

Options:
  --db <path>          Database path (default: ':memory:')
  --database-url <url> Postgres connection string for hosted mode
  --scope <scope>      Default scope identifier (default: 'default')
  --summarizer <type>  Summarizer: extractive|claude|openai (default: extractive)
  --extractor <type>   Extractor: regex|claude|openai|none (default: regex)
  --preset <preset>    Preset: ai_ide|chat_agent|autonomous_agent
  --quality-mode <m>   Quality mode: fast_adoption|balanced_memory|high_fidelity_memory
  --quality-tier <t>   Legacy tier: offline_default|local_semantic|provider_backed
  --cross-scope-level  Cross-scope level: scope|workspace|system|tenant
  --transport <type>   Transport: mcp|http|both (default: mcp)
  --port <port>        HTTP port (default: 3100)
  --host <host>        HTTP host (default: 127.0.0.1)
  --api-key <key>      Bearer auth key for HTTP requests
  --admin-key <key>    Admin key for compaction and maintenance endpoints
  --admin-tools        Advertise the full MCP tool set (default: core set only)
  --body-limit <n>     Maximum HTTP request body bytes (default: 1048576)
  --help               Show this help message
  --tenant <id>        Explicit tenant for inspect mode
  --system <id>        Explicit system for inspect mode
  --workspace <id>     Explicit workspace for inspect mode
  --collaboration <id> Explicit collaboration for inspect mode
  --scope-id <id>      Explicit scope_id for inspect mode
  --id <n>             Knowledge id for inspect mode
  --knowledge-id <n>   Filter audits to a specific knowledge id
  --limit <n>          Limit rows for inspect mode
  --cursor <n>         Pagination cursor for inspect knowledge
  --since <iso>        Lower bound for inspect changes
  --run                Execute reverification instead of only listing due items
  --to <claim>         What is so instead (correct, branch)
  --kind <k>           wrong|changed (default: wrong)
  --reason <text>      Why; kept with the ruling
  --reach <r>          scope|workspace|tenant (default: scope)
  --since <seconds>    With --kind changed: from when the new claim holds
  --dry-run            Report what correct would do and change nothing
  --question <q>       Show the context for it before and after (branch), or search it (bisect)
  --shows <text>       What to look for in that context (bisect)
  --at-event <n>       Look at, branch or search from that point (why, branch, bisect)
  --at-time <seconds>  The same by time
  --json               Print JSON

Environment variables:
  MEMORY_DB_PATH       Database path
  MEMORY_SCOPE         Default scope
  MEMORY_DATABASE_URL  Postgres connection string
  MEMORY_SUMMARIZER    Summarizer type
  MEMORY_EXTRACTOR     Extractor type
  MEMORY_PRESET        Preset name
  MEMORY_QUALITY_MODE  Hosted quality mode
  MEMORY_QUALITY_TIER  Legacy hosted quality tier
  MEMORY_CROSS_SCOPE_LEVEL Default hosted cross-scope level
  MEMORY_API_KEY       API key for HTTP bearer auth
  MEMORY_ADMIN_API_KEY Admin key for privileged endpoints
  MEMORY_MCP_ADMIN_TOOLS  Set to 1 to advertise the full MCP tool set
  MEMORY_MCP_VOICE     Who speaks over MCP: person|tool|document|model (default: person)
  MEMORY_MCP_PRINCIPAL_ID Name of that speaker
  MEMORY_TRANSPORT     Transport type (mcp|http|both)
  MEMORY_HOST          HTTP host
  MEMORY_PORT          HTTP port (default: 3100)
  MEMORY_BODY_LIMIT    Maximum HTTP request body bytes

Examples:
  npx memory-layer serve --db ./memory.db --preset ai_ide
  npx memory-layer serve --transport http --port 3100
  npx memory-layer serve --transport both --db ./shared.db
  npx memory-layer inspect knowledge --db ./memory.db --limit 20
  npx memory-layer inspect reverification --db ./memory.db --run
  `);
  process.exit(0);
}

const command = args[0];
const COMMANDS = ['serve', 'inspect', 'why', 'when', 'correct', 'proposals', 'branch', 'bisect'];
if (command && !COMMANDS.includes(command)) {
  console.error(
    `Unknown command: ${command}. Use '${COMMANDS.join("', '")}', 'experience', or --help.`,
  );
  process.exit(1);
}

const config = {
  dbPath: getArg('db') ?? process.env.MEMORY_DB_PATH ?? ':memory:',
  databaseUrl: getArg('database-url') ?? process.env.MEMORY_DATABASE_URL ?? undefined,
  scope: getArg('scope') ?? process.env.MEMORY_SCOPE ?? 'default',
  summarizer: getArg('summarizer') ?? process.env.MEMORY_SUMMARIZER ?? 'extractive',
  extractor: getArg('extractor') ?? process.env.MEMORY_EXTRACTOR ?? 'regex',
  preset: getArg('preset') ?? process.env.MEMORY_PRESET ?? undefined,
  qualityMode: getArg('quality-mode') ?? process.env.MEMORY_QUALITY_MODE ?? undefined,
  qualityTier: getArg('quality-tier') ?? process.env.MEMORY_QUALITY_TIER ?? undefined,
  crossScopeLevel: getArg('cross-scope-level') ?? process.env.MEMORY_CROSS_SCOPE_LEVEL ?? undefined,
  apiKey: getArg('api-key') ?? process.env.MEMORY_API_KEY ?? undefined,
  adminApiKey: getArg('admin-key') ?? process.env.MEMORY_ADMIN_API_KEY ?? undefined,
  host: getArg('host') ?? process.env.MEMORY_HOST ?? '127.0.0.1',
  bodyLimitBytes: Number(getArg('body-limit') ?? process.env.MEMORY_BODY_LIMIT ?? 1048576),
  // Phase 6.3: advertise the full/admin MCP tool set. Default is the curated
  // core set (<=25 daily drivers) to stay inside LLM tool-selection comfort.
  adminTools: args.includes('--admin-tools') || process.env.MEMORY_MCP_ADMIN_TOOLS === '1',
};

if (config.extractor === 'none') {
  config.extractor = false;
}

const transport = getArg('transport') ?? process.env.MEMORY_TRANSPORT ?? 'mcp';
const port = Number(getArg('port') ?? process.env.MEMORY_PORT ?? 3100);

/** What says where the memory is. */
const WHERE = [
  ...['db', 'database-url', 'scope', 'tenant', 'system', 'workspace', 'collaboration', 'scope-id'],
  ...['quality-mode', 'quality-tier', 'cross-scope-level'],
];
const CORRECTION = ['to', 'kind', 'reason', 'reach', 'since'];
const TAKES = {
  why: ['at-event', 'at-time'],
  when: [],
  correct: CORRECTION,
  proposals: ['limit', 'cursor'],
  branch: [...CORRECTION, 'question', 'at-event', 'at-time'],
  bisect: ['question', 'shows', 'at-event', 'at-time'],
};

/** A mistyped `--dry-run`, or a flag without its value, must not turn a trial into a change. */
function checkBeliefArgs() {
  const valued = [...WHERE, ...TAKES[command]].map((name) => `--${name}`);
  const switches = command === 'correct' ? ['--json', '--dry-run'] : ['--json'];
  const hasTarget = !['proposals', 'bisect'].includes(command) && !args[1]?.startsWith('-');
  for (let i = hasTarget ? 2 : 1; i < args.length; i += 1) {
    if (switches.includes(args[i])) continue;
    if (!valued.includes(args[i])) {
      throw new Error(`memory-layer ${command} does not take '${args[i]}'`);
    }
    i += 1;
    if (args[i] === undefined || args[i].startsWith('--')) {
      throw new Error(`${args[i - 1]} needs a value`);
    }
  }
}

function inspectOptions() {
  return {
    dbPath: config.dbPath,
    databaseUrl: config.databaseUrl,
    scope: config.scope,
    tenantId: getArg('tenant'),
    systemId: getArg('system'),
    workspaceId: getArg('workspace'),
    collaborationId: getArg('collaboration'),
    scopeId: getArg('scope-id'),
    qualityMode: config.qualityMode,
    qualityTier: config.qualityTier,
    crossScopeLevel: getArg('cross-scope-level') ?? process.env.MEMORY_CROSS_SCOPE_LEVEL,
  };
}

function getNumber(name) {
  const value = getArg(name);
  return value === undefined ? undefined : Number(value);
}

async function main() {
  if (COMMANDS.slice(2).includes(command)) {
    checkBeliefArgs();
    const { runBeliefCommand } = await import('../dist/cli/belief.js');
    const at = { event: getArg('at-event'), time: getNumber('at-time') };
    const isPast = at.event !== undefined || at.time !== undefined;
    const flags = {
      why: { at_event: at.event, at_time: at.time },
      correct: {
        to: getArg('to'),
        kind: getArg('kind'),
        reason: getArg('reason'),
        reach: getArg('reach'),
        since: getNumber('since'),
        dryRun: args.includes('--dry-run'),
      },
      proposals: { limit: getNumber('limit'), cursor: getNumber('cursor') },
    };
    flags.branch = {
      ...flags.correct,
      question: getArg('question'),
      at: isPast ? at : undefined,
    };
    flags.bisect = { question: getArg('question'), shows: getArg('shows'), good: flags.branch.at };
    const target = args[1]?.startsWith('--') ? undefined : args[1];
    const options = { ...inspectOptions(), json: args.includes('--json') };
    console.log(await runBeliefCommand(command, target, flags[command] ?? {}, options));
    return;
  }

  if (command === 'inspect') {
    const target = args[1] ?? 'knowledge';
    const { runInspectCommand } = await import('../dist/cli/inspect.js');
    const output = await runInspectCommand(target, {
      ...inspectOptions(),
      id: getArg('id') ? Number(getArg('id')) : undefined,
      knowledgeId: getArg('knowledge-id') ? Number(getArg('knowledge-id')) : undefined,
      limit: getArg('limit') ? Number(getArg('limit')) : undefined,
      cursor: getArg('cursor') ? Number(getArg('cursor')) : undefined,
      since: getArg('since'),
      run: args.includes('--run'),
    });
    console.log(output);
    return;
  }

  if (transport === 'mcp' || transport === 'both') {
    const { startMcpServer } = await import('../dist/server/mcp-server.js');
    if (transport === 'mcp') {
      await startMcpServer(config);
      return;
    }
    // For 'both', start MCP in background (it reads stdin)
    startMcpServer(config).catch((err) => {
      console.error('MCP server error:', err);
    });
  }

  if (transport === 'http' || transport === 'both') {
    const { startHttpServer } = await import('../dist/server/http-server.js');
    const { server } = await startHttpServer({ ...config, port });
    console.error(`memory-layer HTTP server listening on ${config.host}:${port}`);

    process.on('SIGINT', () => {
      server.close();
      process.exit(0);
    });
  }
}

main().catch((error) => {
  if (command && command !== 'serve' && command !== 'inspect') console.error(error.message);
  else console.error('Failed to start memory-layer server:', error);
  process.exit(1);
});
