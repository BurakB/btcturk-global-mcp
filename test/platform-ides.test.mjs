import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { getPlatformConfigPath } from '../bin/install.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const INSTALLER_PATH = path.join(REPO_ROOT, 'bin', 'install.mjs');
const SERVER_ENTRY = path.join(REPO_ROOT, 'server', 'index.mjs');

const AGENT_PLUGINS_SCHEMA_1_0 = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json';
const AGENT_PLUGINS_MCP_SCHEMA_1_0 = 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json';
const CURSOR_NAME_RE = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/;
const AGENT_PLUGIN_NAME_RE = /^(?!.*(?:--|\.\.))[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
const STRICT_SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?$/;

const AGENT_PLUGIN_ALLOWED_TOP_KEYS = new Set([
  '$schema',
  'name',
  'version',
  'description',
  'author',
  'homepage',
  'repository',
  'license',
  'keywords',
  'extensions'
]);
const AGENT_PLUGIN_ALLOWED_AUTHOR_KEYS = new Set(['name', 'email', 'url']);

const CURSOR_PLUGIN_ALLOWED_TOP_KEYS = new Set([
  'name',
  'displayName',
  'description',
  'version',
  'minClientVersions',
  'author',
  'publisher',
  'homepage',
  'repository',
  'license',
  'logo',
  'keywords',
  'category',
  'tags',
  'commands',
  'agents',
  'skills',
  'rules',
  'hooks',
  'variables',
  'mcpServers'
]);
const CURSOR_PLUGIN_ALLOWED_AUTHOR_KEYS = new Set(['name', 'email']);
const CURSOR_MARKETPLACE_ALLOWED_TOP_KEYS = new Set(['name', 'owner', 'metadata', 'plugins']);
const CURSOR_MARKETPLACE_ALLOWED_OWNER_KEYS = new Set(['name', 'email']);
const CURSOR_MARKETPLACE_ALLOWED_ENTRY_KEYS = new Set(['name', 'source', 'description', 'minClientVersions']);

function readJson(relPath) {
  return JSON.parse(fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8'));
}

function assertAllowedKeys(obj, allowed, label) {
  assert.ok(obj && typeof obj === 'object' && !Array.isArray(obj), `${label} must be a JSON object`);
  for (const key of Object.keys(obj)) {
    assert.ok(allowed.has(key), `${label} contains disallowed property "${key}"`);
  }
}

function assertValidHttpsUrl(value, label) {
  assert.equal(typeof value, 'string', `${label} must be a string`);
  let parsed;
  try {
    parsed = new URL(value);
  } catch (err) {
    assert.fail(`${label} is not a valid URI ("${value}"): ${err.message}`);
  }
  assert.ok(parsed.protocol === 'https:' || parsed.protocol === 'http:', `${label} must use http/https URI`);
}

function assertAgentPluginManifest(manifest, expectedVersion, label) {
  assertAllowedKeys(manifest, AGENT_PLUGIN_ALLOWED_TOP_KEYS, label);
  assert.equal(manifest.$schema, AGENT_PLUGINS_SCHEMA_1_0, `${label}.$schema must match Agent Plugins 1.0.0`);
  assert.equal(typeof manifest.name, 'string', `${label}.name must be a string`);
  assert.ok(manifest.name.length >= 1 && manifest.name.length <= 64, `${label}.name must be 1..64 chars`);
  assert.match(manifest.name, AGENT_PLUGIN_NAME_RE, `${label}.name violates Agent Plugins naming pattern`);
  assert.equal(manifest.version, expectedVersion, `${label}.version must match package.json (${expectedVersion})`);
  assert.match(manifest.version, STRICT_SEMVER_RE, `${label}.version must be valid semver`);
  assert.equal(typeof manifest.description, 'string', `${label}.description must be a string`);
  assert.ok(manifest.description.trim().length > 0, `${label}.description must be non-empty`);

  if (manifest.author !== undefined) {
    assertAllowedKeys(manifest.author, AGENT_PLUGIN_ALLOWED_AUTHOR_KEYS, `${label}.author`);
    if (manifest.author.name !== undefined) {
      assert.equal(typeof manifest.author.name, 'string');
      assert.ok(manifest.author.name.trim().length > 0);
    }
    if (manifest.author.url !== undefined) {
      assertValidHttpsUrl(manifest.author.url, `${label}.author.url`);
    }
  }
  if (manifest.homepage !== undefined) {
    assertValidHttpsUrl(manifest.homepage, `${label}.homepage`);
  }
  if (manifest.license !== undefined) {
    assert.equal(typeof manifest.license, 'string');
    assert.ok(manifest.license.trim().length > 0);
  }
  if (manifest.keywords !== undefined) {
    assert.ok(Array.isArray(manifest.keywords), `${label}.keywords must be an array`);
    for (const kw of manifest.keywords) {
      assert.equal(typeof kw, 'string');
      assert.ok(kw.trim().length > 0);
    }
  }
}

/**
 * Parses YAML frontmatter from a Cursor `.mdc` rule file.
 * Supports scalar strings, booleans, empty values, and YAML list values.
 * @param {string} raw
 */
function parseMdcRule(raw) {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  assert.ok(match, 'MDC file must start with YAML frontmatter delimited by ---');
  const [, fmRaw, body] = match;
  const frontmatter = {};
  const lines = fmRaw.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const kv = line.match(/^([A-Za-z_][A-Za-z0-9_-]*):(.*)$/);
    assert.ok(kv, `Invalid YAML frontmatter line: "${line}"`);
    const key = kv[1];
    const rest = kv[2].trim();

    assert.equal(Object.prototype.hasOwnProperty.call(frontmatter, key), false, `Duplicate frontmatter key: ${key}`);

    if (rest === '') {
      // Could be an empty value or a multi-line YAML sequence (`  - item`)
      const listItems = [];
      while (i + 1 < lines.length && /^\s+-\s+/.test(lines[i + 1])) {
        i += 1;
        listItems.push(lines[i].replace(/^\s+-\s+/, '').trim());
      }
      frontmatter[key] = listItems.length > 0 ? listItems : '';
    } else if (rest === 'true' || rest === 'false') {
      frontmatter[key] = rest === 'true';
    } else if (
      (rest.startsWith('"') && rest.endsWith('"')) ||
      (rest.startsWith("'") && rest.endsWith("'"))
    ) {
      frontmatter[key] = rest.slice(1, -1);
    } else if (rest.startsWith('[') && rest.endsWith(']')) {
      frontmatter[key] = JSON.parse(rest);
    } else {
      frontmatter[key] = rest;
    }
  }

  return { frontmatter, body };
}

/**
 * Strict TOML parser for Codex `config.toml` tables containing basic strings,
 * string arrays, numbers, and booleans (zero external dependencies).
 * @param {string} raw
 */
function parseCodexToml(raw) {
  const root = {};
  let currentTable = root;
  const seenHeaders = new Set();

  const parseKeySegment = (seg) => {
    const trimmed = seg.trim();
    if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
      return JSON.parse(trimmed);
    }
    assert.match(trimmed, /^[A-Za-z0-9_-]+$/, `Invalid TOML bare key segment: "${trimmed}"`);
    return trimmed;
  };

  const splitHeaderPath = (headerBody) => {
    const parts = [];
    let buf = '';
    let inQuotes = false;
    let escaped = false;
    for (let i = 0; i < headerBody.length; i += 1) {
      const ch = headerBody[i];
      if (inQuotes) {
        buf += ch;
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inQuotes = false;
      } else if (ch === '"') {
        inQuotes = true;
        buf += ch;
      } else if (ch === '.') {
        parts.push(parseKeySegment(buf));
        buf = '';
      } else {
        buf += ch;
      }
    }
    assert.equal(inQuotes, false, `Unclosed quote in TOML header: [${headerBody}]`);
    parts.push(parseKeySegment(buf));
    return parts;
  };

  const parseValue = (valRaw, lineNum) => {
    const v = valRaw.trim();
    assert.ok(v.length > 0, `Empty TOML value on line ${lineNum}`);
    if (v.startsWith('"')) {
      // Basic string — must be valid JSON string
      const parsed = JSON.parse(v);
      assert.equal(typeof parsed, 'string');
      return parsed;
    }
    if (v.startsWith('[')) {
      // Array of JSON-compatible TOML primitives (strings/booleans/numbers)
      const parsed = JSON.parse(v);
      assert.ok(Array.isArray(parsed), `Expected TOML array on line ${lineNum}`);
      return parsed;
    }
    if (v === 'true' || v === 'false') {
      return v === 'true';
    }
    if (/^-?\d+(?:\.\d+)?$/.test(v)) {
      return Number(v);
    }
    assert.fail(`Unsupported or malformed TOML value on line ${lineNum}: ${v}`);
  };

  const lines = raw.split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineNum = idx + 1;
    const trimmed = lines[idx].trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    if (trimmed.startsWith('[')) {
      const headerMatch = trimmed.match(/^\[([^\]]+)\]\s*(?:#.*)?$/);
      assert.ok(headerMatch, `Malformed TOML table header on line ${lineNum}: ${trimmed}`);
      const segments = splitHeaderPath(headerMatch[1]);
      const canonicalHeader = segments.join('.');
      assert.equal(seenHeaders.has(canonicalHeader), false, `Duplicate TOML table header [${canonicalHeader}]`);
      seenHeaders.add(canonicalHeader);

      let cursor = root;
      for (const seg of segments) {
        if (!Object.prototype.hasOwnProperty.call(cursor, seg)) {
          cursor[seg] = {};
        }
        assert.ok(cursor[seg] && typeof cursor[seg] === 'object' && !Array.isArray(cursor[seg]));
        cursor = cursor[seg];
      }
      currentTable = cursor;
      continue;
    }

    const eqIdx = trimmed.indexOf('=');
    assert.ok(eqIdx > 0, `Malformed TOML key/value assignment on line ${lineNum}: ${trimmed}`);
    const key = parseKeySegment(trimmed.slice(0, eqIdx));
    const valuePart = trimmed.slice(eqIdx + 1);
    assert.equal(
      Object.prototype.hasOwnProperty.call(currentTable, key),
      false,
      `Duplicate TOML key "${key}" on line ${lineNum}`
    );
    currentTable[key] = parseValue(valuePart, lineNum);
  }

  return root;
}

function runInstaller(args) {
  return execFileSync(process.execPath, [INSTALLER_PATH, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      BTCTURK_DISABLE_KEYCHAIN: 'true'
    }
  });
}

test('Cursor plugin.json & marketplace.json strictly satisfy official cursor/plugins schemas', () => {
  const pkg = readJson('package.json');
  const plugin = readJson('.cursor-plugin/plugin.json');
  const marketplace = readJson('.cursor-plugin/marketplace.json');

  // Official cursor/plugins/schemas/plugin.schema.json enforces additionalProperties: false
  // at root (no $schema) and on author (only name, optional email — no url).
  assertAllowedKeys(plugin, CURSOR_PLUGIN_ALLOWED_TOP_KEYS, '.cursor-plugin/plugin.json');
  assert.equal(typeof plugin.name, 'string');
  assert.match(plugin.name, CURSOR_NAME_RE, '.cursor-plugin/plugin.json name must be valid kebab-case');
  assert.equal(plugin.version, pkg.version, '.cursor-plugin/plugin.json version must match package.json');
  assert.match(plugin.version, STRICT_SEMVER_RE, '.cursor-plugin/plugin.json version must be strict semver');
  assert.equal(typeof plugin.description, 'string');
  assert.ok(plugin.description.trim().length > 0);
  assertValidHttpsUrl(plugin.homepage, '.cursor-plugin/plugin.json homepage');
  assert.equal(typeof plugin.license, 'string');
  assert.ok(plugin.license.trim().length > 0);
  assert.ok(Array.isArray(plugin.keywords) && plugin.keywords.length > 0);
  for (const kw of plugin.keywords) {
    assert.equal(typeof kw, 'string');
    assert.ok(kw.trim().length > 0);
  }

  assert.ok(plugin.author, '.cursor-plugin/plugin.json should declare author');
  assertAllowedKeys(plugin.author, CURSOR_PLUGIN_ALLOWED_AUTHOR_KEYS, '.cursor-plugin/plugin.json author');
  assert.equal(typeof plugin.author.name, 'string');
  assert.ok(plugin.author.name.trim().length > 0);

  // Official cursor/plugins/schemas/marketplace.schema.json enforces additionalProperties: false
  assertAllowedKeys(marketplace, CURSOR_MARKETPLACE_ALLOWED_TOP_KEYS, '.cursor-plugin/marketplace.json');
  assert.equal(typeof marketplace.name, 'string');
  assert.ok(marketplace.name.trim().length > 0);

  if (marketplace.owner !== undefined) {
    assertAllowedKeys(marketplace.owner, CURSOR_MARKETPLACE_ALLOWED_OWNER_KEYS, '.cursor-plugin/marketplace.json owner');
    assert.equal(typeof marketplace.owner.name, 'string');
    assert.ok(marketplace.owner.name.trim().length > 0);
  }

  assert.ok(Array.isArray(marketplace.plugins) && marketplace.plugins.length > 0);
  for (const entry of marketplace.plugins) {
    assertAllowedKeys(entry, CURSOR_MARKETPLACE_ALLOWED_ENTRY_KEYS, '.cursor-plugin/marketplace.json pluginEntry');
    assert.match(entry.name, CURSOR_NAME_RE);
    assert.equal(typeof entry.source, 'string');
    assert.ok(entry.source.length > 0);

    const resolvedDir = path.resolve(REPO_ROOT, entry.source);
    assert.ok(fs.existsSync(resolvedDir) && fs.statSync(resolvedDir).isDirectory(), `Marketplace source "${entry.source}" must exist`);
    const targetManifestPath = path.join(resolvedDir, '.cursor-plugin', 'plugin.json');
    assert.ok(fs.existsSync(targetManifestPath), `Marketplace source "${entry.source}" must contain .cursor-plugin/plugin.json`);
    const targetManifest = JSON.parse(fs.readFileSync(targetManifestPath, 'utf8'));
    assert.equal(entry.name, targetManifest.name, 'Marketplace plugin name must match .cursor-plugin/plugin.json name');
  }

  // Cross-manifest version parity checked by cursor/plugins/scripts/validate-plugins.mjs
  for (const rel of ['.cursor-plugin/plugin.json', '.claude-plugin/plugin.json', 'plugin.json']) {
    assert.equal(readJson(rel).version, pkg.version, `${rel} version must match across plugin manifests`);
  }
});

test('Cursor .cursor/mcp.json and .cursor/rules/btcturk-global.mdc satisfy official Cursor formats', () => {
  const cursorMcp = readJson('.cursor/mcp.json');
  assert.ok(cursorMcp.mcpServers && typeof cursorMcp.mcpServers === 'object', '.cursor/mcp.json must declare mcpServers');
  const server = cursorMcp.mcpServers['btcturk-global'];
  assert.ok(server, '.cursor/mcp.json must configure btcturk-global');
  assert.equal(server.command, 'node');
  assert.ok(Array.isArray(server.args) && server.args.length === 1);
  const resolvedEntry = path.resolve(REPO_ROOT, server.args[0]);
  assert.equal(resolvedEntry, SERVER_ENTRY);
  assert.ok(fs.existsSync(resolvedEntry), '.cursor/mcp.json server entrypoint must exist');

  assert.ok(server.env && typeof server.env === 'object');
  for (const [key, value] of Object.entries(server.env)) {
    assert.equal(typeof value, 'string', `.cursor/mcp.json env.${key} must be a string`);
    assert.match(
      value,
      /^\$\{env:[A-Z0-9_]+\}$/,
      `.cursor/mcp.json env.${key} must use Cursor \${env:VAR} interpolation instead of literal secrets`
    );
  }

  const ruleRaw = fs.readFileSync(path.join(REPO_ROOT, '.cursor', 'rules', 'btcturk-global.mdc'), 'utf8');
  const { frontmatter, body } = parseMdcRule(ruleRaw);
  const allowedMdcKeys = new Set(['description', 'globs', 'alwaysApply']);
  assertAllowedKeys(frontmatter, allowedMdcKeys, '.cursor/rules/btcturk-global.mdc frontmatter');
  assert.equal(typeof frontmatter.description, 'string');
  assert.ok(frontmatter.description.trim().length > 0, 'MDC frontmatter description must be non-empty');
  assert.equal(typeof frontmatter.alwaysApply, 'boolean', 'MDC frontmatter alwaysApply must be boolean');

  if (frontmatter.globs !== undefined && frontmatter.globs !== '') {
    const validGlobs =
      typeof frontmatter.globs === 'string' ||
      (Array.isArray(frontmatter.globs) && frontmatter.globs.every((g) => typeof g === 'string' && g.trim().length > 0));
    assert.ok(validGlobs, 'MDC frontmatter globs must be a string or array of non-empty glob strings');
  }
  if (!frontmatter.alwaysApply) {
    const hasGlob =
      (typeof frontmatter.globs === 'string' && frontmatter.globs.trim().length > 0) ||
      (Array.isArray(frontmatter.globs) && frontmatter.globs.length > 0);
    assert.ok(hasGlob || frontmatter.description.trim().length > 0, 'Conditional MDC rule needs globs or description');
  }

  assert.ok(body.trim().length > 50, 'MDC rule body must be substantive and non-empty');
  assert.match(body, /btcturk_validate_order/);
  assert.match(body, /denominatorScale/);
  assert.match(body, /numeratorScale/);
  assert.match(body, /1134/);
  assert.match(body, /BTCTURK_API_SECRET/);
});

test('VS Code .vscode/mcp.json and GitHub Copilot plugin/marketplace/instructions strictly satisfy official schemas', () => {
  const pkg = readJson('package.json');

  // 1. .vscode/mcp.json
  const vscodeMcp = readJson('.vscode/mcp.json');
  assert.equal(vscodeMcp.mcpServers, undefined, '.vscode/mcp.json must use top-level "servers", not "mcpServers"');
  assert.ok(vscodeMcp.servers && typeof vscodeMcp.servers === 'object', '.vscode/mcp.json must declare top-level servers');

  const server = vscodeMcp.servers['btcturk-global'];
  assert.ok(server, '.vscode/mcp.json must declare servers["btcturk-global"]');
  assert.equal(server.type, 'stdio', 'VS Code local MCP server must specify type: "stdio"');
  assert.equal(server.command, 'node');
  assert.ok(Array.isArray(server.args) && server.args.length === 1);
  assert.ok(
    server.args[0].includes('${workspaceFolder}'),
    'Workspace .vscode/mcp.json should reference ${workspaceFolder}'
  );

  const expandedEntry = path.resolve(server.args[0].replace('${workspaceFolder}', REPO_ROOT));
  assert.equal(expandedEntry, SERVER_ENTRY);
  assert.ok(fs.existsSync(expandedEntry), '${workspaceFolder}/server/index.mjs must resolve to an existing file');

  assert.ok(Array.isArray(vscodeMcp.inputs) && vscodeMcp.inputs.length > 0, '.vscode/mcp.json must declare inputs[]');
  const inputsById = new Map();
  for (const input of vscodeMcp.inputs) {
    assert.equal(typeof input.id, 'string');
    assert.ok(input.id.trim().length > 0);
    assert.equal(inputsById.has(input.id), false, `Duplicate VS Code input id: ${input.id}`);
    assert.equal(input.type, 'promptString', `Input "${input.id}" must use type: "promptString"`);
    assert.equal(typeof input.description, 'string');
    assert.ok(input.description.trim().length > 0);
    assert.equal(typeof input.password, 'boolean', `Input "${input.id}" must specify boolean password flag`);
    inputsById.set(input.id, input);
  }

  // Every ${input:<id>} referenced in servers.*.env must exist in inputs[], and secrets must set password: true
  const referencedInputIds = new Set();
  for (const [serverName, cfg] of Object.entries(vscodeMcp.servers)) {
    for (const [envKey, envVal] of Object.entries(cfg.env || {})) {
      assert.equal(typeof envVal, 'string');
      const matches = [...envVal.matchAll(/\$\{input:([^}]+)\}/g)];
      assert.ok(
        matches.length > 0,
        `.vscode/mcp.json servers.${serverName}.env.${envKey} must use \${input:<id>} instead of hardcoded values`
      );
      for (const m of matches) {
        const refId = m[1];
        const declared = inputsById.get(refId);
        assert.ok(declared, `Referenced \${input:${refId}} in ${serverName}.env.${envKey} is missing from top-level inputs[]`);
        referencedInputIds.add(refId);

        if (/secret|password|token/i.test(envKey) || /secret|password|token/i.test(refId)) {
          assert.equal(
            declared.password,
            true,
            `Secret input "${refId}" (referenced by ${envKey}) must set password: true`
          );
        }
      }
    }
  }
  for (const inputId of inputsById.keys()) {
    assert.ok(referencedInputIds.has(inputId), `Declared VS Code input "${inputId}" is never referenced`);
  }

  // 2. .github/plugin/plugin.json
  const ghPlugin = readJson('.github/plugin/plugin.json');
  assertAgentPluginManifest(ghPlugin, pkg.version, '.github/plugin/plugin.json');

  // 3. .github/plugin/marketplace.json
  const ghMarket = readJson('.github/plugin/marketplace.json');
  assert.equal(typeof ghMarket.name, 'string');
  assert.ok(ghMarket.name.trim().length > 0);
  assert.equal(typeof ghMarket.owner?.name, 'string');
  assert.ok(ghMarket.owner.name.trim().length > 0);
  assert.equal(typeof ghMarket.metadata?.description, 'string');
  assert.ok(ghMarket.metadata.description.trim().length > 0);
  assert.ok(Array.isArray(ghMarket.plugins) && ghMarket.plugins.length > 0);
  for (const entry of ghMarket.plugins) {
    assert.equal(entry.name, ghPlugin.name, '.github/plugin/marketplace.json entry name must match plugin.json');
    assert.equal(typeof entry.description, 'string');
    assert.ok(entry.description.trim().length > 0);
    const sourcePath = typeof entry.source === 'string' ? entry.source : entry.source?.path;
    assert.equal(typeof sourcePath, 'string');
    const resolvedDir = path.resolve(REPO_ROOT, sourcePath);
    assert.ok(fs.existsSync(path.join(resolvedDir, '.github', 'plugin', 'plugin.json')));
  }

  // 4. .github/copilot-instructions.md
  const copilotMd = fs.readFileSync(path.join(REPO_ROOT, '.github', 'copilot-instructions.md'), 'utf8');
  assert.ok(copilotMd.trim().length > 50, '.github/copilot-instructions.md must be non-empty');
  assert.match(copilotMd, /btcturk-global/);
  assert.match(copilotMd, /btcturk_validate_order/);
  assert.match(copilotMd, /global\.btcturk\.com\/apidoc\/llms-full\.txt/);
  assert.match(copilotMd, /denominatorScale/);
  assert.match(copilotMd, /numeratorScale/);
  assert.match(copilotMd, /Stop orders are not supported/i);
});

test('OpenAI Codex .codex-plugin/plugin.json, AGENTS.md, and generated config.toml strictly satisfy Codex specs', () => {
  const pkg = readJson('package.json');

  // 1. .codex-plugin/plugin.json
  const codexPlugin = readJson('.codex-plugin/plugin.json');
  assertAgentPluginManifest(codexPlugin, pkg.version, '.codex-plugin/plugin.json');

  // 2. AGENTS.md
  const agentsMd = fs.readFileSync(path.join(REPO_ROOT, 'AGENTS.md'), 'utf8');
  assert.ok(agentsMd.trim().length > 100, 'AGENTS.md must be substantive');
  assert.match(agentsMd, /https:\/\/global\.btcturk\.com\/apidoc\/llms-full\.txt/);
  assert.match(agentsMd, /btcturk_validate_order/);
  assert.match(agentsMd, /dryRun:\s*true/);
  assert.match(agentsMd, /denominatorScale/);
  assert.match(agentsMd, /numeratorScale/);
  assert.match(agentsMd, /1134 ORDER_METHOD_NOT_SUPPORTED/);
  assert.match(agentsMd, /BTCTURK_API_SECRET/);
  assert.match(agentsMd, /confirmation/i);

  // 3. Generated ~/.codex/config.toml from bin/install.mjs --target codex --home-dir <tmp>
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'btcturk-codex-'));
  try {
    const customCreds = path.join(tmpHome, 'dir with spaces', 'creds.json');
    runInstaller(['--target', 'codex', '--home-dir', tmpHome, '--credentials-file', customCreds]);

    const codexTomlPath = getPlatformConfigPath('codex', tmpHome, process.platform, true);
    assert.ok(fs.existsSync(codexTomlPath), 'Codex installer must write .codex/config.toml');
    const rawToml = fs.readFileSync(codexTomlPath, 'utf8');
    const parsed = parseCodexToml(rawToml);

    const server = parsed.mcp_servers?.['btcturk-global'];
    assert.ok(server, 'Parsed TOML must contain [mcp_servers.btcturk-global]');
    assert.equal(server.command, process.execPath, 'Codex TOML command must be executable node path');
    assert.ok(fs.existsSync(server.command), 'Codex TOML command path must exist');
    assert.deepEqual(server.args, [SERVER_ENTRY], 'Codex TOML args must point to server/index.mjs');
    assert.ok(fs.existsSync(server.args[0]), 'Codex TOML server entrypoint must exist');
    assert.equal(
      server.env?.BTCTURK_CREDENTIALS_FILE,
      customCreds,
      'Codex TOML [mcp_servers.btcturk-global.env] must quote/preserve credentials path with spaces'
    );
    assert.equal(server.env?.BTCTURK_API_SECRET, undefined, 'Codex TOML must never embed BTCTURK_API_SECRET');

    // Re-running installer with a pre-existing sibling server must stay valid TOML and preserve sibling table
    const withSibling = `${rawToml}\n[mcp_servers.other_tool]\ncommand = "python3"\nargs = ["-m", "other"]\n`;
    fs.writeFileSync(codexTomlPath, withSibling, 'utf8');
    runInstaller(['--target', 'codex', '--home-dir', tmpHome]);

    const reparsed = parseCodexToml(fs.readFileSync(codexTomlPath, 'utf8'));
    assert.equal(reparsed.mcp_servers?.['btcturk-global']?.command, process.execPath);
    assert.deepEqual(reparsed.mcp_servers?.['btcturk-global']?.args, [SERVER_ENTRY]);
    assert.equal(reparsed.mcp_servers?.other_tool?.command, 'python3');
    assert.deepEqual(reparsed.mcp_servers?.other_tool?.args, ['-m', 'other']);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('Root mcp.json strictly satisfies Agent Plugins 1.0.0 mcp.schema.json', () => {
  const mcp = readJson('mcp.json');
  assertAllowedKeys(mcp, new Set(['$schema', 'mcpServers']), 'mcp.json');
  assert.equal(mcp.$schema, AGENT_PLUGINS_MCP_SCHEMA_1_0, 'mcp.json $schema must match Agent Plugins 1.0.0');
  assert.ok(mcp.mcpServers && typeof mcp.mcpServers === 'object' && !Array.isArray(mcp.mcpServers));

  const allowedStdioKeys = new Set(['type', 'command', 'args', 'env', 'cwd']);
  const forbiddenEnvNames = new Set(['PLUGIN_ROOT', 'PLUGIN_DATA']);

  const server = mcp.mcpServers.spot;
  assert.ok(server, 'mcp.json must declare mcpServers["spot"]');
  assertAllowedKeys(server, allowedStdioKeys, 'mcp.json mcpServers["spot"]');
  assert.equal(server.type, 'stdio');
  assert.equal(typeof server.command, 'string');
  assert.ok(server.command.length > 0);
  assert.equal(path.isAbsolute(server.command), false, 'mcp.json command must be a bare executable name or ./ path');
  assert.ok(Array.isArray(server.args) && server.args.length === 1);

  const resolvedEntry = path.resolve(REPO_ROOT, server.args[0]);
  assert.equal(resolvedEntry, SERVER_ENTRY);
  assert.ok(fs.existsSync(resolvedEntry), 'mcp.json server entrypoint must exist');

  if (server.cwd !== undefined) {
    assert.match(server.cwd, /^(?:\.\/|\$\{PLUGIN_ROOT\}(?:\/|$)|\$\{PLUGIN_DATA\}(?:\/|$))/);
  }

  if (server.env !== undefined) {
    assert.ok(server.env && typeof server.env === 'object' && !Array.isArray(server.env));
    for (const [k, v] of Object.entries(server.env)) {
      assert.equal(forbiddenEnvNames.has(k), false, `mcp.json env must not define reserved key "${k}"`);
      assert.equal(typeof v, 'string', `mcp.json env.${k} must be a string`);
      // Agent Plugins 1.0.0 §9.2 expands ONLY ${PLUGIN_ROOT} and ${PLUGIN_DATA}; arbitrary ${VAR} placeholders
      // are passed literally and clobber inherited host environment variables.
      for (const m of v.matchAll(/\$\{([^}]+)\}/g)) {
        assert.ok(
          m[1] === 'PLUGIN_ROOT' || m[1] === 'PLUGIN_DATA',
          `mcp.json env.${k} uses unsupported Agent Plugins placeholder \${${m[1]}} (only PLUGIN_ROOT/PLUGIN_DATA expand)`
        );
      }
    }
  }
});

test('Installer generates schema-compliant configs for Windsurf, Cline, Zed, Cursor, VS Code, Claude Desktop, and Gemini', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'btcturk-ides-'));
  const targets = [
    { name: 'windsurf', containerKey: 'mcpServers', requireType: false, forbiddenKeys: ['servers', 'context_servers'] },
    { name: 'cline', containerKey: 'mcpServers', requireType: false, forbiddenKeys: ['servers', 'context_servers'] },
    { name: 'zed', containerKey: 'context_servers', requireType: false, forbiddenKeys: ['mcpServers', 'servers'] },
    { name: 'cursor', containerKey: 'mcpServers', requireType: false, forbiddenKeys: ['servers', 'context_servers'] },
    { name: 'vscode', containerKey: 'servers', requireType: true, forbiddenKeys: ['mcpServers', 'context_servers'] },
    { name: 'claude-desktop', containerKey: 'mcpServers', requireType: false, forbiddenKeys: ['servers', 'context_servers'] },
    { name: 'gemini', containerKey: 'mcpServers', requireType: false, forbiddenKeys: ['servers', 'context_servers'] }
  ];

  try {
    const customCreds = path.join(tmpHome, 'btcturk-creds.json');

    for (const target of targets) {
      const cfgPath = getPlatformConfigPath(target.name, tmpHome, process.platform, true);
      assert.ok(cfgPath, `getPlatformConfigPath must return path for ${target.name}`);

      // Seed a sibling server to verify non-destructive merge across every target
      fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
      fs.writeFileSync(
        cfgPath,
        `${JSON.stringify({ [target.containerKey]: { 'existing-sibling': { command: 'echo', args: ['ok'] } } }, null, 2)}\n`,
        'utf8'
      );

      runInstaller(['--target', target.name, '--home-dir', tmpHome, '--credentials-file', customCreds]);

      assert.ok(fs.existsSync(cfgPath), `Target ${target.name} config must be written at ${cfgPath}`);
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));

      for (const badKey of target.forbiddenKeys) {
        assert.equal(parsed[badKey], undefined, `${target.name} config must not contain wrong container key "${badKey}"`);
      }

      const container = parsed[target.containerKey];
      assert.ok(container && typeof container === 'object', `${target.name} config must contain "${target.containerKey}"`);
      assert.deepEqual(
        container['existing-sibling'],
        { command: 'echo', args: ['ok'] },
        `${target.name} installer must preserve existing sibling servers`
      );

      const entry = container['btcturk-global'];
      assert.ok(entry && typeof entry === 'object', `${target.name} must define ${target.containerKey}["btcturk-global"]`);
      assert.equal(typeof entry.command, 'string', `${target.name} command must be a flat string`);
      assert.equal(entry.command, process.execPath);
      assert.ok(fs.existsSync(entry.command), `${target.name} command binary must exist`);
      assert.ok(Array.isArray(entry.args) && entry.args.length === 1);
      assert.equal(entry.args[0], SERVER_ENTRY);
      assert.ok(fs.existsSync(entry.args[0]), `${target.name} server entrypoint must exist`);

      if (target.requireType) {
        assert.equal(entry.type, 'stdio', `${target.name} server entry must set type: "stdio"`);
      } else {
        assert.equal(entry.type, undefined, `${target.name} server entry should not emit unnecessary type field`);
      }

      assert.equal(entry.env?.BTCTURK_CREDENTIALS_FILE, customCreds);
      assert.equal(entry.env?.BTCTURK_API_SECRET, undefined, `${target.name} config must never embed API secret`);
    }

    // Verify cross-platform config path conventions (darwin, linux, win32) with isolated homeDirOverridden=true
    const fakeHome = path.join(tmpHome, 'portable-home');
    assert.equal(
      getPlatformConfigPath('windsurf', fakeHome, 'darwin', true),
      path.join(fakeHome, '.codeium', 'windsurf', 'mcp_config.json')
    );
    assert.equal(
      getPlatformConfigPath('windsurf', fakeHome, 'win32', true),
      path.join(fakeHome, '.codeium', 'windsurf', 'mcp_config.json')
    );
    assert.equal(
      getPlatformConfigPath('zed', fakeHome, 'linux', true),
      path.join(fakeHome, '.config', 'zed', 'settings.json')
    );
    assert.equal(
      getPlatformConfigPath('codex', fakeHome, 'linux', true),
      path.join(fakeHome, '.codex', 'config.toml')
    );
    assert.equal(
      getPlatformConfigPath('cline', fakeHome, 'darwin', true),
      path.join(
        fakeHome,
        'Library',
        'Application Support',
        'Code',
        'User',
        'globalStorage',
        'saoudrizwan.claude-dev',
        'settings',
        'cline_mcp_settings.json'
      )
    );
    assert.equal(
      getPlatformConfigPath('cline', fakeHome, 'linux', true),
      path.join(
        fakeHome,
        '.config',
        'Code',
        'User',
        'globalStorage',
        'saoudrizwan.claude-dev',
        'settings',
        'cline_mcp_settings.json'
      )
    );
    assert.equal(
      getPlatformConfigPath('cline', fakeHome, 'win32', true),
      path.join(
        fakeHome,
        'AppData',
        'Roaming',
        'Code',
        'User',
        'globalStorage',
        'saoudrizwan.claude-dev',
        'settings',
        'cline_mcp_settings.json'
      )
    );
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('Validator helpers reject malformed MDC frontmatter, invalid Codex TOML, and disallowed Cursor manifest keys', () => {
  assert.throws(() => parseMdcRule('# No frontmatter here\nBody'), /YAML frontmatter/);
  assert.throws(() => parseMdcRule('---\nnot a key value line\n---\nBody\n'), /Invalid YAML frontmatter/);
  assert.throws(() => parseMdcRule('---\ndescription: a\ndescription: b\n---\nBody\n'), /Duplicate frontmatter key/);

  const parsedMdc = parseMdcRule('---\r\ndescription: "Test rule"\r\nglobs:\r\n  - "**/*.mjs"\r\nalwaysApply: false\r\n---\r\nRule body\r\n');
  assert.equal(parsedMdc.frontmatter.description, 'Test rule');
  assert.deepEqual(parsedMdc.frontmatter.globs, ['"**/*.mjs"']);
  assert.equal(parsedMdc.frontmatter.alwaysApply, false);

  assert.throws(() => parseCodexToml('[mcp_servers."unclosed]\ncommand = "node"\n'), /Unclosed quote/);
  assert.throws(
    () => parseCodexToml('[mcp_servers.a]\ncommand = "node"\n[mcp_servers.a]\ncommand = "node"\n'),
    /Duplicate TOML table/
  );
  assert.throws(
    () => parseCodexToml('[mcp_servers.a]\ncommand = "node"\ncommand = "python"\n'),
    /Duplicate TOML key/
  );
  assert.throws(() => parseCodexToml('[mcp_servers.a]\ncommand = unquoted_bad\n'), /Unsupported or malformed TOML/);

  assert.throws(
    () => assertAllowedKeys({ name: 'x', $schema: 'https://example.com' }, CURSOR_PLUGIN_ALLOWED_TOP_KEYS, 'cursor'),
    /disallowed property "\$schema"/
  );
  assert.throws(
    () => assertAllowedKeys({ name: 'BurakB', url: 'https://github.com/BurakB' }, CURSOR_PLUGIN_ALLOWED_AUTHOR_KEYS, 'author'),
    /disallowed property "url"/
  );
});

