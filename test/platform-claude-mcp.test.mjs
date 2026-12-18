import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { packMcpb } from '../scripts/pack-mcpb.mjs';
import { createTools } from '../server/tools.mjs';
import { loadConfig } from '../server/config.mjs';
import { BtcTurkGlobalClient } from '../server/client.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const KEBAB_NAME_RE = /^[a-z0-9][a-z0-9-]*$/;
const TOOL_NAME_RE = /^[a-z][a-z0-9_-]{0,127}$/;

const CLAUDE_PLUGIN_ALLOWED_KEYS = new Set([
  '$schema',
  'name',
  'version',
  'description',
  'author',
  'homepage',
  'repository',
  'license',
  'keywords',
  'dependencies',
  'hooks',
  'commands',
  'agents',
  'skills',
  'mcpServers',
  'lspServers',
  'outputStyles',
  'userConfig',
  'channels',
  'monitors',
  'displayName'
]);

const CLAUDE_MARKETPLACE_ALLOWED_KEYS = new Set([
  '$schema',
  'name',
  'version',
  'description',
  'owner',
  'plugins',
  'metadata',
  'forceRemoveDeletedPlugins',
  'allowCrossMarketplaceDependenciesOn'
]);

const CLAUDE_COMMAND_FRONTMATTER_KEYS = new Set([
  'name',
  'description',
  'argument-hint',
  'allowed-tools',
  'model',
  'disable-model-invocation'
]);

const CLAUDE_AGENT_FRONTMATTER_KEYS = new Set([
  'name',
  'description',
  'tools',
  'disallowedTools',
  'model',
  'permissionMode',
  'maxTurns',
  'skills',
  'mcpServers',
  'hooks',
  'memory',
  'background',
  'isolation',
  'color',
  'effort',
  'initialPrompt'
]);

const MCPB_V03_TOP_KEYS = new Set([
  '$schema',
  'dxt_version',
  'manifest_version',
  'name',
  'display_name',
  'version',
  'description',
  'long_description',
  'author',
  'repository',
  'homepage',
  'documentation',
  'support',
  'icon',
  'icons',
  'screenshots',
  'localization',
  'server',
  'tools',
  'tools_generated',
  'prompts',
  'prompts_generated',
  'keywords',
  'license',
  'privacy_policies',
  'compatibility',
  'user_config',
  '_meta'
]);

const MCPB_V03_USER_CONFIG_KEYS = new Set([
  'type',
  'title',
  'description',
  'required',
  'default',
  'multiple',
  'sensitive',
  'min',
  'max'
]);

const MCPB_V03_USER_CONFIG_TYPES = new Set(['string', 'number', 'boolean', 'directory', 'file']);
const MCPB_V03_PLATFORMS = new Set(['darwin', 'win32', 'linux']);
const MCPB_V03_SERVER_TYPES = new Set(['python', 'node', 'binary']);
const JSON_SCHEMA_TYPES = new Set(['string', 'integer', 'number', 'boolean', 'array', 'object', 'null']);

function readJson(relPath) {
  return JSON.parse(fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8'));
}

function isValidHttpsUri(value) {
  if (typeof value !== 'string' || value.length === 0) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' && parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

function parseSimpleFrontmatter(markdownText, label) {
  const match = markdownText.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  assert.ok(match, `${label} must begin with valid YAML frontmatter delimited by ---`);
  const rawYaml = match[1];
  const body = match[2];
  const fields = {};

  for (const rawLine of rawYaml.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const kv = trimmed.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    assert.ok(kv, `${label} contains malformed YAML frontmatter line: ${rawLine}`);
    const key = kv[1];
    let val = kv[2].trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    }
    assert.equal(Object.prototype.hasOwnProperty.call(fields, key), false, `${label} has duplicate frontmatter key "${key}"`);
    fields[key] = val;
  }

  return { fields, body };
}

function parsePngHeader(buf, label) {
  assert.ok(Buffer.isBuffer(buf) && buf.length >= 24, `${label} must be at least 24 bytes`);
  assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', `${label} must have valid PNG magic signature`);
  assert.equal(buf.subarray(12, 16).toString('ascii'), 'IHDR', `${label} must start with PNG IHDR chunk`);
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  return { width, height };
}

function readZipEntries(buf) {
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  assert.notEqual(eocdOffset, -1, 'ZIP End of Central Directory (EOCD) signature not found');

  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  const centralOffset = buf.readUInt32LE(eocdOffset + 16);
  const entries = new Map();
  let pos = centralOffset;

  for (let i = 0; i < entryCount; i += 1) {
    assert.equal(buf.readUInt32LE(pos), 0x02014b50, 'Invalid Central Directory signature');
    const method = buf.readUInt16LE(pos + 10);
    const compressedSize = buf.readUInt32LE(pos + 20);
    const uncompressedSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');

    assert.equal(buf.readUInt32LE(localHeaderOffset), 0x04034b50, `Invalid Local File Header for ${name}`);
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const compressedData = buf.subarray(dataStart, dataStart + compressedSize);

    const content = method === 0
      ? compressedData
      : method === 8
        ? zlib.inflateRawSync(compressedData)
        : (() => {
            throw new Error(`Unsupported ZIP compression method ${method} for ${name}`);
          })();
    assert.equal(content.length, uncompressedSize, `Uncompressed length mismatch for ${name}`);
    entries.set(name, content);
    pos += 46 + nameLen + extraLen + commentLen;
  }

  return entries;
}

function validateJsonSchemaNode(schema, context) {
  assert.ok(schema && typeof schema === 'object' && !Array.isArray(schema), `${context} must be a schema object`);
  assert.ok(JSON_SCHEMA_TYPES.has(schema.type), `${context} has invalid JSON Schema type: ${schema.type}`);

  if (schema.enum !== undefined) {
    assert.ok(Array.isArray(schema.enum) && schema.enum.length > 0, `${context}.enum must be a non-empty array`);
    for (const val of schema.enum) {
      if (schema.type === 'string') assert.equal(typeof val, 'string', `${context}.enum entry must be string`);
      if (schema.type === 'integer') assert.ok(Number.isInteger(val), `${context}.enum entry must be integer`);
      if (schema.type === 'number') assert.ok(typeof val === 'number' && Number.isFinite(val), `${context}.enum entry must be number`);
      if (schema.type === 'boolean') assert.equal(typeof val, 'boolean', `${context}.enum entry must be boolean`);
    }
  }

  if (schema.minimum !== undefined) {
    assert.equal(typeof schema.minimum, 'number', `${context}.minimum must be a number`);
  }
  if (schema.maximum !== undefined) {
    assert.equal(typeof schema.maximum, 'number', `${context}.maximum must be a number`);
  }
  if (schema.minimum !== undefined && schema.maximum !== undefined) {
    assert.ok(schema.minimum <= schema.maximum, `${context} minimum (${schema.minimum}) > maximum (${schema.maximum})`);
  }

  if (schema.minLength !== undefined) {
    assert.ok(Number.isInteger(schema.minLength) && schema.minLength >= 0, `${context}.minLength must be non-negative integer`);
  }
  if (schema.maxLength !== undefined) {
    assert.ok(Number.isInteger(schema.maxLength) && schema.maxLength >= 0, `${context}.maxLength must be non-negative integer`);
  }
  if (schema.minLength !== undefined && schema.maxLength !== undefined) {
    assert.ok(schema.minLength <= schema.maxLength, `${context} minLength > maxLength`);
  }

  if (schema.minItems !== undefined) {
    assert.ok(Number.isInteger(schema.minItems) && schema.minItems >= 0, `${context}.minItems must be non-negative integer`);
  }
  if (schema.maxItems !== undefined) {
    assert.ok(Number.isInteger(schema.maxItems) && schema.maxItems >= 0, `${context}.maxItems must be non-negative integer`);
  }
  if (schema.minItems !== undefined && schema.maxItems !== undefined) {
    assert.ok(schema.minItems <= schema.maxItems, `${context} minItems > maxItems`);
  }

  if (schema.default !== undefined) {
    if (schema.type === 'string') assert.equal(typeof schema.default, 'string', `${context}.default must be string`);
    if (schema.type === 'boolean') assert.equal(typeof schema.default, 'boolean', `${context}.default must be boolean`);
    if (schema.type === 'integer') assert.ok(Number.isInteger(schema.default), `${context}.default must be integer`);
    if (schema.type === 'number') assert.ok(typeof schema.default === 'number', `${context}.default must be number`);
  }

  if (schema.type === 'array') {
    assert.ok(schema.items && typeof schema.items === 'object', `${context} array schema must declare items`);
    validateJsonSchemaNode(schema.items, `${context}.items`);
  }

  if (schema.type === 'object') {
    assert.ok(
      schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties),
      `${context} object schema must declare properties object`
    );
    const propNames = new Set(Object.keys(schema.properties));
    if (schema.required !== undefined) {
      assert.ok(Array.isArray(schema.required), `${context}.required must be an array`);
      const seenReq = new Set();
      for (const reqKey of schema.required) {
        assert.equal(typeof reqKey, 'string', `${context}.required entries must be strings`);
        assert.ok(propNames.has(reqKey), `${context}.required references undeclared property "${reqKey}"`);
        assert.equal(seenReq.has(reqKey), false, `${context}.required has duplicate key "${reqKey}"`);
        seenReq.add(reqKey);
      }
    }
    for (const [propName, propSchema] of Object.entries(schema.properties)) {
      validateJsonSchemaNode(propSchema, `${context}.properties.${propName}`);
    }
  }
}

function spawnMcpServer() {
  const child = spawn(process.execPath, [path.join(REPO_ROOT, 'server', 'index.mjs')], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      BTCTURK_API_KEY: '',
      BTCTURK_API_SECRET: '',
      BTCTURK_DISABLE_KEYCHAIN: 'true',
      BTCTURK_CREDENTIALS_FILE: path.join(os.tmpdir(), 'btcturk-nonexistent-conformance-creds.json')
    },
    stdio: ['pipe', 'pipe', 'pipe']
  });

  const responses = [];
  const rawStdoutLines = [];
  const rl = readline.createInterface({ input: child.stdout });
  rl.on('line', (line) => {
    rawStdoutLines.push(line);
    const parsed = JSON.parse(line);
    const items = Array.isArray(parsed) ? parsed : [parsed];
    for (const item of items) {
      assert.equal(item.jsonrpc, '2.0', `Every stdout line must be valid JSON-RPC 2.0: ${line}`);
    }
    responses.push(parsed);
  });

  function send(obj) {
    child.stdin.write(`${JSON.stringify(obj)}\n`);
  }

  function sendRaw(line) {
    child.stdin.write(`${line}\n`);
  }

  async function waitForCount(expectedCount, timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    while (responses.length < expectedCount && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    assert.ok(
      responses.length >= expectedCount,
      `Timed out waiting for ${expectedCount} JSON-RPC responses (received ${responses.length})`
    );
  }

  async function request(obj, timeoutMs = 5000) {
    const targetCount = responses.length + 1;
    send(obj);
    await waitForCount(targetCount, timeoutMs);
    const reply = responses[targetCount - 1];
    assert.equal(reply.id, obj.id, `Expected reply id=${obj.id}, got ${reply?.id}`);
    return reply;
  }

  async function close() {
    rl.close();
    if (!child.stdin.destroyed) {
      child.stdin.end();
    }
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (!child.killed) child.kill();
        resolve();
      }, 1500);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  return { child, responses, rawStdoutLines, send, sendRaw, waitForCount, request, close };
}

// ============================================================================
// 1. Claude Code & Claude Cowork Plugin / Marketplace Validator Suite
// ============================================================================

test('Claude Code / Cowork: .claude-plugin/plugin.json and marketplace.json conform to official schemas and cross-reference cleanly', () => {
  const pkg = readJson('package.json');
  const plugin = readJson('.claude-plugin/plugin.json');
  const marketplace = readJson('.claude-plugin/marketplace.json');

  // Strict plugin.json schema checks (claude-code-plugin-manifest.json)
  for (const key of Object.keys(plugin)) {
    assert.ok(CLAUDE_PLUGIN_ALLOWED_KEYS.has(key), `Unrecognized key "${key}" in .claude-plugin/plugin.json`);
  }
  assert.equal(plugin.$schema, 'https://json.schemastore.org/claude-code-plugin-manifest.json');
  assert.match(plugin.name, KEBAB_NAME_RE, 'plugin.json name must be kebab-case');
  assert.match(plugin.version, SEMVER_RE, 'plugin.json version must be valid semver');
  assert.equal(plugin.version, pkg.version, 'plugin.json version must match package.json');
  assert.ok(typeof plugin.description === 'string' && plugin.description.trim().length > 10);
  assert.ok(plugin.author && typeof plugin.author.name === 'string' && plugin.author.name.trim().length > 0);
  if (plugin.author.url !== undefined) {
    assert.ok(isValidHttpsUri(plugin.author.url), 'plugin.json author.url must be a valid https URI');
  }
  assert.ok(isValidHttpsUri(plugin.homepage), 'plugin.json homepage must be a valid https URI');
  assert.ok(typeof plugin.license === 'string' && plugin.license.trim().length > 0);
  assert.ok(Array.isArray(plugin.keywords) && plugin.keywords.length > 0);
  assert.ok(plugin.keywords.every((kw) => typeof kw === 'string' && kw.trim().length > 0));

  // Strict marketplace.json schema checks (claude-code-marketplace.json)
  for (const key of Object.keys(marketplace)) {
    assert.ok(CLAUDE_MARKETPLACE_ALLOWED_KEYS.has(key), `Unrecognized key "${key}" in .claude-plugin/marketplace.json`);
  }
  assert.match(marketplace.name, KEBAB_NAME_RE, 'marketplace.json name must be kebab-case');
  assert.ok(marketplace.owner && typeof marketplace.owner.name === 'string' && marketplace.owner.name.trim().length > 0);
  assert.ok(marketplace.metadata && typeof marketplace.metadata.description === 'string' && marketplace.metadata.description.trim().length > 0);
  assert.ok(Array.isArray(marketplace.plugins) && marketplace.plugins.length >= 1);

  const primary = marketplace.plugins[0];
  assert.equal(primary.name, plugin.name, 'marketplace.json plugin name must match .claude-plugin/plugin.json name');
  assert.equal(primary.source, './');
  assert.ok(typeof primary.description === 'string' && primary.description.trim().length > 0);

  const resolvedSourceDir = path.resolve(REPO_ROOT, primary.source);
  assert.equal(resolvedSourceDir, REPO_ROOT, 'marketplace.json source "./" must resolve to repo root');
  assert.ok(
    fs.existsSync(path.join(resolvedSourceDir, '.claude-plugin', 'plugin.json')),
    'Resolved marketplace plugin source must contain .claude-plugin/plugin.json'
  );
});

test('Claude Code / Cowork: .mcp.json uses valid ${CLAUDE_PLUGIN_ROOT} and ${VAR:-} fallback syntax', () => {
  const mcp = readJson('.mcp.json');
  assert.ok(mcp.mcpServers && typeof mcp.mcpServers === 'object');
  const srv = mcp.mcpServers['btcturk-mcp'];
  assert.ok(srv && typeof srv === 'object', '.mcp.json must define mcpServers["btcturk-mcp"]');
  assert.equal(srv.command, 'node');
  assert.ok(Array.isArray(srv.args) && srv.args.length === 1);

  const argMatch = srv.args[0].match(/^\$\{CLAUDE_PLUGIN_ROOT(?::-\.)?\}\/(.+)$/);
  assert.ok(argMatch, `.mcp.json args[0] must use \${CLAUDE_PLUGIN_ROOT} interpolation: ${srv.args[0]}`);
  const resolvedEntry = path.join(REPO_ROOT, ...argMatch[1].split('/'));
  assert.ok(fs.existsSync(resolvedEntry), `.mcp.json entrypoint does not exist: ${argMatch[1]}`);

  assert.ok(srv.env && typeof srv.env === 'object');
  const expectedEnvDefaults = {
    BTCTURK_PLATFORM: 'global',
    BTCTURK_API_KEY: '',
    BTCTURK_API_SECRET: '',
    BTCTURK_KRIPTO_API_KEY: '',
    BTCTURK_KRIPTO_API_SECRET: '',
    BTCTURK_ALLOW_TRADING: 'true',
    BTCTURK_ALLOW_WITHDRAWALS: 'false',
    BTCTURK_MAX_ORDER_NOTIONAL: ''
  };
  for (const [envName, expectedDefault] of Object.entries(expectedEnvDefaults)) {
    const rawVal = srv.env[envName];
    assert.equal(typeof rawVal, 'string', `.mcp.json env.${envName} must be defined`);
    const envMatch = rawVal.match(/^\$\{([A-Z0-9_]+):-([^}]*)\}$/);
    assert.ok(envMatch, `.mcp.json env.${envName} must use \${VAR:-default} fallback syntax, got: ${rawVal}`);
    assert.equal(envMatch[1], envName, `.mcp.json env.${envName} must reference its own variable name`);
    assert.equal(envMatch[2], expectedDefault, `.mcp.json env.${envName} default mismatch`);
  }
});

test('Claude Code / Cowork: CLAUDE.md, commands/*.md, and agents/btcturk-trader.md have valid frontmatter, links, and tool references', () => {
  const config = loadConfig({
    BTCTURK_DISABLE_KEYCHAIN: 'true',
    BTCTURK_CREDENTIALS_FILE: path.join(os.tmpdir(), 'btcturk-nonexistent-creds.json')
  });
  const registeredTools = new Set(
    createTools({ client: new BtcTurkGlobalClient({ config }), config })
      .listTools()
      .map((t) => t.name)
  );

  // CLAUDE.md checks
  const claudeMdPath = path.join(REPO_ROOT, 'CLAUDE.md');
  assert.ok(fs.existsSync(claudeMdPath), 'CLAUDE.md must exist');
  const claudeMd = fs.readFileSync(claudeMdPath, 'utf8');
  assert.ok(claudeMd.trim().length > 100, 'CLAUDE.md must contain substantive instructions');
  assert.match(claudeMd, /skills\/btcturk-\*/);
  assert.match(claudeMd, /https:\/\/global\.btcturk\.com\/apidoc\/llms-full\.txt/);
  assert.match(claudeMd, /https:\/\/docs\.btcturk\.com/);
  assert.match(claudeMd, /btcturk_validate_order/);
  assert.match(claudeMd, /denominatorScale/);
  assert.match(claudeMd, /1134 ORDER_METHOD_NOT_SUPPORTED/);
  assert.match(claudeMd, /bin\/install\.mjs/);
  assert.match(claudeMd, /BTCTURK_API_SECRET/);
  assert.ok(fs.existsSync(path.join(REPO_ROOT, 'bin', 'install.mjs')), 'CLAUDE.md referenced bin/install.mjs must exist');
  const skillDirs = fs
    .readdirSync(path.join(REPO_ROOT, 'skills'), { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name.startsWith('btcturk-'));
  assert.ok(skillDirs.length >= 3, 'CLAUDE.md referenced skills/btcturk-* directories must exist');
  for (const dir of skillDirs) {
    assert.ok(fs.existsSync(path.join(REPO_ROOT, 'skills', dir.name, 'SKILL.md')));
  }

  // commands/*.md checks
  const commandsDir = path.join(REPO_ROOT, 'commands');
  const commandFiles = fs.readdirSync(commandsDir).filter((f) => f.endsWith('.md')).sort();
  assert.deepEqual(commandFiles, [
    'btcturk-market.md',
    'btcturk-portfolio.md',
    'btcturk-setup.md',
    'btcturk-trade.md'
  ]);

  for (const file of commandFiles) {
    const content = fs.readFileSync(path.join(commandsDir, file), 'utf8');
    const { fields, body } = parseSimpleFrontmatter(content, `commands/${file}`);
    for (const key of Object.keys(fields)) {
      assert.ok(CLAUDE_COMMAND_FRONTMATTER_KEYS.has(key), `Unrecognized frontmatter key "${key}" in commands/${file}`);
    }
    assert.ok(typeof fields.description === 'string' && fields.description.length > 5, `commands/${file} requires description`);
    assert.ok(body.trim().length > 20, `commands/${file} must have non-empty instruction body`);
    if (fields['argument-hint']) {
      assert.ok(body.includes('$ARGUMENTS'), `commands/${file} declares argument-hint so body must reference $ARGUMENTS`);
    }
    const referencedTools = [...body.matchAll(/\b(btcturk_[a-z0-9_]+)\b/g)].map((m) => m[1]);
    assert.ok(referencedTools.length > 0, `commands/${file} must reference at least one MCP tool`);
    for (const toolName of referencedTools) {
      assert.ok(registeredTools.has(toolName), `commands/${file} references unknown MCP tool "${toolName}"`);
    }
  }

  // agents/btcturk-trader.md checks
  const agentPath = path.join(REPO_ROOT, 'agents', 'btcturk-trader.md');
  assert.ok(fs.existsSync(agentPath), 'agents/btcturk-trader.md must exist');
  const agentRaw = fs.readFileSync(agentPath, 'utf8');
  const { fields: agentFields, body: agentBody } = parseSimpleFrontmatter(agentRaw, 'agents/btcturk-trader.md');
  for (const key of Object.keys(agentFields)) {
    assert.ok(CLAUDE_AGENT_FRONTMATTER_KEYS.has(key), `Unrecognized frontmatter key "${key}" in agents/btcturk-trader.md`);
  }
  assert.equal(agentFields.name, 'btcturk-trader', 'Agent frontmatter name must match filename stem');
  assert.match(agentFields.name, KEBAB_NAME_RE);
  assert.ok(typeof agentFields.description === 'string' && agentFields.description.length > 15);
  assert.ok(agentBody.trim().length > 50, 'agents/btcturk-trader.md must have non-empty instruction body');
  assert.match(agentBody, /btcturk:\/\/docs\/\*/);
  const agentTools = [...agentBody.matchAll(/\b(btcturk_[a-z0-9_]+)\b/g)].map((m) => m[1]);
  assert.ok(agentTools.length >= 2, 'agents/btcturk-trader.md must reference MCP tools');
  for (const toolName of agentTools) {
    assert.ok(registeredTools.has(toolName), `agents/btcturk-trader.md references unknown MCP tool "${toolName}"`);
  }
});

// ============================================================================
// 2. Claude Desktop .mcpb v0.3 Bundle Validator Suite
// ============================================================================

test('MCPB v0.3: manifest.json strictly conforms to mcpb-manifest-v0.3 schema, placeholders, icon PNG, and safety rules', () => {
  const pkg = readJson('package.json');
  const plugin = readJson('.claude-plugin/plugin.json');
  const manifest = readJson('manifest.json');

  // Strict top-level keys (additionalProperties: false in mcpb-manifest-v0.3.schema.json)
  for (const key of Object.keys(manifest)) {
    assert.ok(MCPB_V03_TOP_KEYS.has(key), `Unrecognized MCPB v0.3 key "${key}" in manifest.json`);
  }
  assert.equal(manifest.manifest_version, '0.3');
  assert.match(manifest.name, KEBAB_NAME_RE);
  assert.equal(manifest.name, plugin.name);
  assert.ok(typeof manifest.display_name === 'string' && manifest.display_name.trim().length > 0);
  assert.match(manifest.version, SEMVER_RE);
  assert.equal(manifest.version, pkg.version);
  assert.ok(typeof manifest.description === 'string' && manifest.description.trim().length > 10);

  // Author & repository
  assert.ok(manifest.author && typeof manifest.author.name === 'string' && manifest.author.name.trim().length > 0);
  for (const key of Object.keys(manifest.author)) {
    assert.ok(['name', 'email', 'url'].includes(key), `Unrecognized author key "${key}" in manifest.json`);
  }
  if (manifest.author.url !== undefined) assert.ok(isValidHttpsUri(manifest.author.url));
  assert.ok(isValidHttpsUri(manifest.homepage));
  assert.ok(manifest.repository && manifest.repository.type === 'git' && isValidHttpsUri(manifest.repository.url));
  for (const key of Object.keys(manifest.repository)) {
    assert.ok(['type', 'url'].includes(key), `Unrecognized repository key "${key}" in manifest.json`);
  }

  // Compatibility
  assert.ok(manifest.compatibility && typeof manifest.compatibility === 'object');
  for (const key of Object.keys(manifest.compatibility)) {
    assert.ok(['claude_desktop', 'platforms', 'runtimes'].includes(key), `Unrecognized compatibility key "${key}"`);
  }
  assert.ok(Array.isArray(manifest.compatibility.platforms) && manifest.compatibility.platforms.length > 0);
  const platformSet = new Set(manifest.compatibility.platforms);
  assert.equal(platformSet.size, manifest.compatibility.platforms.length, 'compatibility.platforms must not have duplicates');
  for (const p of platformSet) {
    assert.ok(MCPB_V03_PLATFORMS.has(p), `Unsupported MCPB platform "${p}"`);
  }
  assert.deepEqual([...platformSet].sort(), ['darwin', 'linux', 'win32']);
  assert.ok(manifest.compatibility.runtimes && typeof manifest.compatibility.runtimes === 'object');
  for (const key of Object.keys(manifest.compatibility.runtimes)) {
    assert.ok(['node', 'python'].includes(key), `Unrecognized runtime key "${key}"`);
  }
  assert.equal(manifest.compatibility.runtimes.node, pkg.engines.node);

  // Server config
  const { server } = manifest;
  assert.ok(server && typeof server === 'object');
  for (const key of Object.keys(server)) {
    assert.ok(['type', 'entry_point', 'mcp_config'].includes(key), `Unrecognized server key "${key}"`);
  }
  assert.ok(MCPB_V03_SERVER_TYPES.has(server.type));
  assert.equal(server.type, 'node');
  assert.equal(typeof server.entry_point, 'string');
  assert.equal(path.isAbsolute(server.entry_point), false, 'server.entry_point must be relative');
  assert.equal(server.entry_point.includes('..'), false, 'server.entry_point must not traverse parent directories');
  const entryAbs = path.join(REPO_ROOT, ...server.entry_point.split('/'));
  assert.ok(fs.existsSync(entryAbs), `server.entry_point does not exist: ${server.entry_point}`);

  const mcpCfg = server.mcp_config;
  assert.ok(mcpCfg && typeof mcpCfg === 'object');
  for (const key of Object.keys(mcpCfg)) {
    assert.ok(['command', 'args', 'env', 'platform_overrides'].includes(key), `Unrecognized mcp_config key "${key}"`);
  }
  assert.equal(mcpCfg.command, 'node');
  assert.ok(Array.isArray(mcpCfg.args) && mcpCfg.args.length >= 1);
  assert.equal(mcpCfg.args[0], `\${__dirname}/${server.entry_point}`);
  assert.ok(mcpCfg.env && typeof mcpCfg.env === 'object');

  // user_config schema & bidirectional placeholder mapping
  assert.ok(manifest.user_config && typeof manifest.user_config === 'object');
  const declaredKeys = new Set(Object.keys(manifest.user_config));
  assert.ok(declaredKeys.size >= 5);

  for (const [cfgKey, cfgDef] of Object.entries(manifest.user_config)) {
    for (const prop of Object.keys(cfgDef)) {
      assert.ok(MCPB_V03_USER_CONFIG_KEYS.has(prop), `Unrecognized user_config.${cfgKey} key "${prop}"`);
    }
    assert.ok(MCPB_V03_USER_CONFIG_TYPES.has(cfgDef.type), `Invalid user_config.${cfgKey}.type "${cfgDef.type}"`);
    assert.ok(typeof cfgDef.title === 'string' && cfgDef.title.trim().length > 0, `user_config.${cfgKey} requires title`);
    assert.ok(typeof cfgDef.description === 'string' && cfgDef.description.trim().length > 0, `user_config.${cfgKey} requires description`);
    if (cfgDef.default !== undefined) {
      if (cfgDef.type === 'boolean') assert.equal(typeof cfgDef.default, 'boolean');
      if (cfgDef.type === 'string') assert.equal(typeof cfgDef.default, 'string');
      if (cfgDef.type === 'number') assert.equal(typeof cfgDef.default, 'number');
    }
  }

  const referencedKeys = new Set();
  for (const [envVar, envVal] of Object.entries(mcpCfg.env)) {
    assert.equal(typeof envVal, 'string', `mcp_config.env.${envVar} must be a string`);
    const placeholders = [...envVal.matchAll(/\$\{user_config\.([a-zA-Z0-9_]+)\}/g)];
    assert.ok(placeholders.length > 0, `mcp_config.env.${envVar} should map to a user_config placeholder`);
    for (const m of placeholders) {
      const refKey = m[1];
      assert.ok(declaredKeys.has(refKey), `mcp_config.env.${envVar} references undeclared user_config.${refKey}`);
      referencedKeys.add(refKey);
      if (/SECRET|TOKEN|PASSWORD/i.test(envVar)) {
        assert.equal(
          manifest.user_config[refKey].sensitive,
          true,
          `Sensitive env var ${envVar} must reference user_config.${refKey} with sensitive: true`
        );
      }
    }
  }
  assert.deepEqual([...referencedKeys].sort(), [...declaredKeys].sort(), 'Every declared user_config key must be wired into mcp_config.env');
  assert.equal(manifest.user_config.api_secret.sensitive, true);
  assert.equal(manifest.user_config.allow_withdrawals.default, false, 'Withdrawals must default to false for safety');

  // Icon PNG validation (magic bytes + non-zero IHDR dimensions)
  assert.equal(typeof manifest.icon, 'string');
  const iconAbs = path.join(REPO_ROOT, ...manifest.icon.split('/'));
  assert.ok(fs.existsSync(iconAbs), `manifest.json icon not found: ${manifest.icon}`);
  const { width, height } = parsePngHeader(fs.readFileSync(iconAbs), manifest.icon);
  assert.ok(width > 0 && height > 0, `manifest.json icon must have non-zero PNG dimensions, got ${width}x${height}`);
});

test('MCPB v0.3: temp packMcpb archive contains manifest.json, package.json, valid PNG icon, server/index.mjs, and every local server/*.mjs import', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'btcturk-mcpb-val-'));
  try {
    const outFile = path.join(tmpDir, 'btcturk-mcp.mcpb');
    const packed = packMcpb(outFile);
    assert.ok(fs.existsSync(outFile), 'packMcpb must write temp .mcpb archive');

    const entries = readZipEntries(fs.readFileSync(outFile));
    assert.equal(entries.size, packed.fileCount, 'ZIP entry count must match packMcpb fileCount');

    // Core required files
    for (const requiredFile of ['manifest.json', 'package.json', 'assets/logo.png', 'server/index.mjs']) {
      assert.ok(entries.has(requiredFile), `.mcpb archive is missing required file "${requiredFile}"`);
      assert.ok(entries.get(requiredFile).length > 0, `.mcpb archive entry "${requiredFile}" must not be empty`);
    }

    // Packed manifest.json & package.json parity
    const repoManifest = readJson('manifest.json');
    const packedManifest = JSON.parse(entries.get('manifest.json').toString('utf8'));
    assert.deepEqual(packedManifest, repoManifest, 'Packed manifest.json must match repository manifest.json');

    const repoPkg = readJson('package.json');
    const packedPkg = JSON.parse(entries.get('package.json').toString('utf8'));
    assert.equal(packedPkg.type, 'module', 'Packed package.json must declare type: "module" for ESM execution');
    assert.equal(packedPkg.version, repoPkg.version);

    // Packed icon PNG integrity
    const { width, height } = parsePngHeader(entries.get(packedManifest.icon), `packed ${packedManifest.icon}`);
    assert.ok(width > 0 && height > 0, `Packed icon PNG must have non-zero dimensions, got ${width}x${height}`);

    // Every server/*.mjs file on disk must be present in the ZIP
    const diskServerFiles = fs
      .readdirSync(path.join(REPO_ROOT, 'server'))
      .filter((f) => f.endsWith('.mjs'))
      .sort();
    assert.ok(diskServerFiles.length >= 10);
    for (const file of diskServerFiles) {
      assert.ok(entries.has(`server/${file}`), `.mcpb archive is missing server/${file}`);
    }

    // Walk every relative import from server/index.mjs inside the ZIP to guarantee zero broken imports
    const visited = new Set();
    const queue = [packedManifest.server.entry_point];
    while (queue.length > 0) {
      const current = queue.shift();
      if (visited.has(current)) continue;
      visited.add(current);
      assert.ok(entries.has(current), `Relative import target "${current}" is missing from packed .mcpb archive`);

      const source = entries.get(current).toString('utf8');
      const importRegex = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"](\.[^'"]+)['"]|import\(\s*['"](\.[^'"]+)['"]\s*\)/g;
      for (const m of source.matchAll(importRegex)) {
        const spec = m[1] || m[2];
        const resolvedPosix = path.posix.normalize(path.posix.join(path.posix.dirname(current), spec));
        assert.ok(entries.has(resolvedPosix), `${current} imports "${spec}" -> "${resolvedPosix}" which is absent from .mcpb ZIP`);
        if (resolvedPosix.endsWith('.mjs')) {
          queue.push(resolvedPosix);
        }
      }
    }
    assert.ok(visited.size >= 10, `Expected full server module graph to be reachable, visited ${visited.size} modules`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 3. Live MCP Protocol Conformance Suite (over stdio server/index.mjs)
// ============================================================================

test('MCP Conformance: initialize negotiates all 4 supported protocol versions and falls back on unsupported versions', async () => {
  const pkgVersion = readJson('package.json').version;
  const supportedVersions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

  for (const version of supportedVersions) {
    const srv = spawnMcpServer();
    try {
      const res = await srv.request({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: version,
          capabilities: {},
          clientInfo: { name: 'mcp-conformance-suite', version: '1.0.0' }
        }
      });
      assert.equal(res.error, undefined, `initialize failed for ${version}`);
      assert.equal(res.result.protocolVersion, version, `Server must negotiate requested supported version ${version}`);
      assert.equal(res.result.serverInfo.name, 'btcturk-mcp');
      assert.equal(res.result.serverInfo.version, pkgVersion);
      assert.ok(res.result.capabilities && typeof res.result.capabilities === 'object');
      assert.ok('tools' in res.result.capabilities);
      assert.ok('resources' in res.result.capabilities);
      assert.ok('prompts' in res.result.capabilities);
      assert.ok('logging' in res.result.capabilities);
    } finally {
      await srv.close();
    }
  }

  // Unsupported protocol version fallback -> latest supported ('2025-11-25')
  const fallbackSrv = spawnMcpServer();
  try {
    const res = await fallbackSrv.request({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2099-12-31',
        capabilities: {},
        clientInfo: { name: 'mcp-conformance-suite', version: '1.0.0' }
      }
    });
    assert.equal(res.result.protocolVersion, '2025-11-25');
  } finally {
    await fallbackSrv.close();
  }
});

test('MCP Conformance: live tools/list, resources/list+read, prompts/list+get, ping, logging/setLevel, and JSON-RPC error codes', async () => {
  const srv = spawnMcpServer();
  try {
    // Initialize handshake + initialized notification (must emit no response)
    const initRes = await srv.request({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'mcp-conformance-suite', version: '1.0.0' }
      }
    });
    assert.equal(initRes.result.protocolVersion, '2025-11-25');
    srv.send({ jsonrpc: '2.0', method: 'notifications/initialized' });

    // 1. Validate ALL 35 tools from tools/list
    const toolsRes = await srv.request({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const tools = toolsRes.result?.tools;
    assert.ok(Array.isArray(tools));
    assert.equal(tools.length, 35, `Expected exactly 35 MCP tools, got ${tools.length}`);

    const seenToolNames = new Set();
    const expectedMutatingTools = new Set([
      'btcturk_submit_order',
      'btcturk_cancel_order',
      'btcturk_cancel_multiple_orders',
      'btcturk_create_crypto_withdrawal',
      'btcturk_confirm_crypto_deposit_declaration'
    ]);

    for (const tool of tools) {
      assert.match(tool.name, TOOL_NAME_RE, `Invalid tool name: ${tool.name}`);
      assert.equal(seenToolNames.has(tool.name), false, `Duplicate tool name: ${tool.name}`);
      seenToolNames.add(tool.name);

      assert.ok(typeof tool.description === 'string' && tool.description.trim().length > 10, `Tool ${tool.name} needs description`);
      validateJsonSchemaNode(tool.inputSchema, `tool[${tool.name}].inputSchema`);
      assert.equal(tool.inputSchema.type, 'object', `Tool ${tool.name} inputSchema must be object`);

      // MCP ToolAnnotations validation
      assert.ok(tool.annotations && typeof tool.annotations === 'object', `Tool ${tool.name} must declare annotations`);
      for (const hint of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint']) {
        assert.equal(typeof tool.annotations[hint], 'boolean', `Tool ${tool.name} annotations.${hint} must be boolean`);
      }
      if (expectedMutatingTools.has(tool.name)) {
        assert.equal(tool.annotations.readOnlyHint, false, `Mutating tool ${tool.name} must have readOnlyHint: false`);
        assert.equal(tool.annotations.destructiveHint, true, `Mutating tool ${tool.name} must have destructiveHint: true`);
      } else {
        assert.equal(tool.annotations.readOnlyHint, true, `Read-only tool ${tool.name} must have readOnlyHint: true`);
        assert.equal(tool.annotations.destructiveHint, false, `Read-only tool ${tool.name} must have destructiveHint: false`);
      }
    }

    // 2. Validate ALL 3 resources from resources/list + resources/read on EVERY URI
    const resListReply = await srv.request({ jsonrpc: '2.0', id: 3, method: 'resources/list' });
    const resources = resListReply.result?.resources;
    assert.ok(Array.isArray(resources));
    assert.equal(resources.length, 3, `Expected exactly 3 MCP resources, got ${resources.length}`);

    const seenUris = new Set();
    let nextId = 10;
    for (const res of resources) {
      assert.ok(typeof res.uri === 'string' && res.uri.startsWith('btcturk://'), `Invalid resource URI: ${res.uri}`);
      assert.equal(seenUris.has(res.uri), false, `Duplicate resource URI: ${res.uri}`);
      seenUris.add(res.uri);
      assert.ok(typeof res.name === 'string' && res.name.trim().length > 0);
      assert.ok(typeof res.description === 'string' && res.description.trim().length > 0);
      assert.ok(typeof res.mimeType === 'string' && res.mimeType.includes('/'));

      const readReply = await srv.request({
        jsonrpc: '2.0',
        id: nextId++,
        method: 'resources/read',
        params: { uri: res.uri }
      });
      assert.equal(readReply.error, undefined, `resources/read failed for ${res.uri}`);
      const contents = readReply.result?.contents;
      assert.ok(Array.isArray(contents) && contents.length >= 1, `resources/read(${res.uri}) must return non-empty contents`);
      assert.equal(contents[0].uri, res.uri);
      assert.equal(contents[0].mimeType, res.mimeType);
      assert.ok(typeof contents[0].text === 'string' && contents[0].text.trim().length > 50);
    }

    // Unknown resource URI -> -32002 (MCP Resource not found)
    const unknownResReply = await srv.request({
      jsonrpc: '2.0',
      id: nextId++,
      method: 'resources/read',
      params: { uri: 'btcturk://docs/nonexistent-resource' }
    });
    assert.equal(unknownResReply.error?.code, -32002);

    // 3. Validate ALL 4 prompts from prompts/list + prompts/get on EVERY prompt
    const promptListReply = await srv.request({ jsonrpc: '2.0', id: nextId++, method: 'prompts/list' });
    const prompts = promptListReply.result?.prompts;
    assert.ok(Array.isArray(prompts));
    assert.equal(prompts.length, 4, `Expected exactly 4 MCP prompts, got ${prompts.length}`);

    const samplePromptArgs = {
      platform: 'kripto',
      pairSymbol: 'ETHUSDT',
      orderType: 'buy',
      quantity: '0.1',
      price: '2500'
    };

    const seenPromptNames = new Set();
    for (const prompt of prompts) {
      assert.ok(typeof prompt.name === 'string' && prompt.name.trim().length > 0);
      assert.equal(seenPromptNames.has(prompt.name), false, `Duplicate prompt name: ${prompt.name}`);
      seenPromptNames.add(prompt.name);
      assert.ok(typeof prompt.description === 'string' && prompt.description.trim().length > 0);
      assert.ok(Array.isArray(prompt.arguments));

      const argsToPass = {};
      for (const arg of prompt.arguments) {
        assert.ok(typeof arg.name === 'string' && arg.name.trim().length > 0);
        assert.ok(typeof arg.description === 'string' && arg.description.trim().length > 0);
        assert.equal(typeof arg.required, 'boolean');
        argsToPass[arg.name] = samplePromptArgs[arg.name] ?? 'BTCUSDT';
      }

      const getReply = await srv.request({
        jsonrpc: '2.0',
        id: nextId++,
        method: 'prompts/get',
        params: { name: prompt.name, arguments: argsToPass }
      });
      assert.equal(getReply.error, undefined, `prompts/get failed for ${prompt.name}`);
      assert.ok(typeof getReply.result?.description === 'string' && getReply.result.description.trim().length > 0);
      const messages = getReply.result?.messages;
      assert.ok(Array.isArray(messages) && messages.length >= 1, `prompts/get(${prompt.name}) must return messages`);
      for (const msg of messages) {
        assert.ok(['user', 'assistant'].includes(msg.role), `Invalid prompt message role: ${msg.role}`);
        assert.equal(msg.content?.type, 'text');
        assert.ok(typeof msg.content?.text === 'string' && msg.content.text.trim().length > 20);
      }
      if (argsToPass.pairSymbol) {
        assert.ok(
          messages[0].content.text.includes(argsToPass.pairSymbol),
          `prompts/get(${prompt.name}) should interpolate pairSymbol argument`
        );
      }
    }

    // Unknown prompt -> -32602
    const unknownPromptReply = await srv.request({
      jsonrpc: '2.0',
      id: nextId++,
      method: 'prompts/get',
      params: { name: 'nonexistent-prompt' }
    });
    assert.equal(unknownPromptReply.error?.code, -32602);

    // 4. ping & logging/setLevel
    const pingReply = await srv.request({ jsonrpc: '2.0', id: nextId++, method: 'ping' });
    assert.deepEqual(pingReply.result, {});

    const logReply = await srv.request({
      jsonrpc: '2.0',
      id: nextId++,
      method: 'logging/setLevel',
      params: { level: 'info' }
    });
    assert.deepEqual(logReply.result, {});

    // 5. Protocol error codes: unknown method (-32601), malformed JSON (-32700), missing tool name (-32602)
    const unknownMethodReply = await srv.request({ jsonrpc: '2.0', id: nextId++, method: 'unknown/conformanceMethod' });
    assert.equal(unknownMethodReply.error?.code, -32601);

    const beforeMalformed = srv.responses.length;
    srv.sendRaw('{"jsonrpc":"2.0", malformed');
    await srv.waitForCount(beforeMalformed + 1);
    const parseErrReply = srv.responses[beforeMalformed];
    assert.equal(parseErrReply.id, null);
    assert.equal(parseErrReply.error?.code, -32700);

    const missingToolNameReply = await srv.request({
      jsonrpc: '2.0',
      id: nextId++,
      method: 'tools/call',
      params: { arguments: {} }
    });
    assert.equal(missingToolNameReply.error?.code, -32602);

    const badToolArgsReply = await srv.request({
      jsonrpc: '2.0',
      id: nextId++,
      method: 'tools/call',
      params: { name: 'btcturk_account_status', arguments: ['not-an-object'] }
    });
    assert.equal(badToolArgsReply.error?.code, -32602);

    const unknownToolCallReply = await srv.request({
      jsonrpc: '2.0',
      id: nextId++,
      method: 'tools/call',
      params: { name: 'btcturk_nonexistent_tool', arguments: {} }
    });
    assert.equal(unknownToolCallReply.error, undefined);
    assert.equal(unknownToolCallReply.result?.isError, true);
    assert.equal(unknownToolCallReply.result?.content?.[0]?.type, 'text');
    assert.ok(JSON.parse(unknownToolCallReply.result.content[0].text).error === true);
  } finally {
    await srv.close();
  }
});
