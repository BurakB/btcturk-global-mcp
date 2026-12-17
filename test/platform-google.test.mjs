import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../server/config.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const KEBAB_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const ENV_VAR_RE = /^[A-Z][A-Z0-9_]*$/;
const SECRET_ENV_RE = /(?:SECRET|TOKEN|PASSWORD|PRIVATE_KEY)/i;
const VALID_LOGO_EXTS = new Set(['.png', '.svg', '.jpg', '.jpeg', '.webp']);
const MAX_RULE_BYTES = 24000;
const MAX_SKILL_DESCRIPTION_LEN = 1024;
const MAX_SKILL_COMPATIBILITY_LEN = 500;

const ALLOWED_PLUGIN_JSON_KEYS = new Set([
  '$schema',
  'name',
  'displayName',
  'version',
  'description',
  'author',
  'homepage',
  'repository',
  'license',
  'keywords',
  'logo',
  'suggestedPrompts',
  'disabled',
  'extensions'
]);

const ALLOWED_GEMINI_EXT_KEYS = new Set([
  '$schema',
  'name',
  'version',
  'description',
  'repository',
  'contextFileName',
  'settings',
  'mcpServers',
  'excludeTools',
  'migratedTo'
]);

const ALLOWED_SKILL_FRONTMATTER_KEYS = new Set([
  'name',
  'description',
  'license',
  'compatibility',
  'metadata',
  'allowed-tools'
]);

function readJson(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const parsed = JSON.parse(raw);
  assert.ok(parsed && typeof parsed === 'object' && !Array.isArray(parsed), `${filePath} must be a JSON object`);
  return parsed;
}

/**
 * Parses leading YAML frontmatter from a Markdown document (supports LF and CRLF,
 * inline scalars, quoted strings, and folded/literal block scalars).
 * Returns `{ fields, body }` or throws if frontmatter is missing, unclosed, or malformed.
 */
function parseYamlFrontmatter(markdown, fileLabel) {
  const normalized = markdown.replace(/^\uFEFF/, '');
  const lines = normalized.split(/\r?\n/);
  if (lines[0]?.trim() !== '---') {
    throw new Error(`${fileLabel}: missing opening YAML frontmatter delimiter "---"`);
  }

  let closingIdx = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].trim() === '---') {
      closingIdx = i;
      break;
    }
  }
  if (closingIdx === -1) {
    throw new Error(`${fileLabel}: unclosed YAML frontmatter (missing closing "---")`);
  }

  const fmLines = lines.slice(1, closingIdx);
  const fields = {};

  for (let i = 0; i < fmLines.length; i += 1) {
    const line = fmLines[i];
    if (!line.trim() || /^\s*#/.test(line)) {
      continue;
    }
    const kvMatch = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!kvMatch) {
      throw new Error(`${fileLabel}: malformed YAML frontmatter line ${i + 2}: ${line}`);
    }
    const key = kvMatch[1];
    let rawVal = kvMatch[2].trim();

    if (rawVal === '>' || rawVal === '>-' || rawVal === '|' || rawVal === '|-') {
      const blockLines = [];
      while (i + 1 < fmLines.length && (/^\s+/.test(fmLines[i + 1]) || fmLines[i + 1].trim() === '')) {
        i += 1;
        blockLines.push(fmLines[i].replace(/^\s+/, ''));
      }
      const joined = rawVal.startsWith('>') ? blockLines.join(' ').trim() : blockLines.join('\n').trim();
      fields[key] = joined;
    } else if (rawVal === '') {
      // Nested map (e.g. metadata:)
      const nested = {};
      while (i + 1 < fmLines.length && /^\s+/.test(fmLines[i + 1])) {
        i += 1;
        const subMatch = fmLines[i].trim().match(/^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/);
        if (!subMatch) {
          throw new Error(`${fileLabel}: malformed nested YAML line ${i + 2}: ${fmLines[i]}`);
        }
        nested[subMatch[1]] = unquoteYamlScalar(subMatch[2].trim());
      }
      fields[key] = nested;
    } else {
      fields[key] = unquoteYamlScalar(rawVal);
    }
  }

  const body = lines.slice(closingIdx + 1).join('\n');
  return { fields, body };
}

function unquoteYamlScalar(value) {
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    return value.slice(1, -1);
  }
  return value;
}

function stripFencedCodeBlocks(markdown) {
  const lines = markdown.split(/\r?\n/);
  const out = [];
  let inFence = false;
  for (const line of lines) {
    if (/^\s*(`{3,}|~{3,})/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence) {
      out.push(line);
    }
  }
  return out.join('\n');
}

function extractMarkdownRelativeLinks(markdown) {
  const withoutFences = stripFencedCodeBlocks(markdown);
  const withoutInlineCode = withoutFences.replace(/`[^`]*`/g, '');
  const links = [];
  const re = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  for (const match of withoutInlineCode.matchAll(re)) {
    const target = match[1].trim();
    if (
      !target ||
      target.startsWith('#') ||
      /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target)
    ) {
      continue;
    }
    links.push(target.split('#')[0].split('?')[0]);
  }
  return links.filter(Boolean);
}

function assertHttpsUrl(value, label) {
  assert.equal(typeof value, 'string', `${label} must be a string`);
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    assert.fail(`${label} must be a valid URL, got "${value}"`);
  }
  assert.equal(parsed.protocol, 'https:', `${label} must use https://, got "${value}"`);
  assert.ok(parsed.hostname.length > 0, `${label} must include a hostname`);
}

function validateSkillName(name, expectedDirName, label) {
  assert.equal(typeof name, 'string', `${label}: name must be a string`);
  assert.match(name, KEBAB_NAME_RE, `${label}: name "${name}" must match ${KEBAB_NAME_RE}`);
  assert.equal(name.endsWith('-'), false, `${label}: name "${name}" must not end with a hyphen`);
  assert.equal(name.includes('--'), false, `${label}: name "${name}" must not contain consecutive hyphens`);
  assert.equal(name, expectedDirName, `${label}: YAML name "${name}" must match directory name "${expectedDirName}"`);
}

function validateSkillDirectory(skillDir, skillDirName, rootBoundary) {
  const skillFile = path.join(skillDir, 'SKILL.md');
  assert.ok(fs.existsSync(skillFile), `Skill directory "${skillDirName}" must contain SKILL.md`);

  const raw = fs.readFileSync(skillFile, 'utf8');
  const { fields, body } = parseYamlFrontmatter(raw, `skills/${skillDirName}/SKILL.md`);

  for (const key of Object.keys(fields)) {
    assert.ok(
      ALLOWED_SKILL_FRONTMATTER_KEYS.has(key),
      `skills/${skillDirName}/SKILL.md: unexpected frontmatter key "${key}"`
    );
  }

  validateSkillName(fields.name, skillDirName, `skills/${skillDirName}/SKILL.md`);

  assert.equal(typeof fields.description, 'string', `skills/${skillDirName}/SKILL.md: description must be a string`);
  const desc = fields.description.trim();
  assert.ok(desc.length > 0, `skills/${skillDirName}/SKILL.md: description must be non-empty`);
  assert.ok(
    desc.length <= MAX_SKILL_DESCRIPTION_LEN,
    `skills/${skillDirName}/SKILL.md: description length ${desc.length} exceeds ${MAX_SKILL_DESCRIPTION_LEN}`
  );

  if (fields.compatibility !== undefined) {
    assert.equal(typeof fields.compatibility, 'string');
    assert.ok(fields.compatibility.length <= MAX_SKILL_COMPATIBILITY_LEN);
  }
  if (fields.license !== undefined) {
    assert.equal(typeof fields.license, 'string');
    assert.ok(fields.license.trim().length > 0);
  }
  if (fields.metadata !== undefined) {
    assert.ok(fields.metadata && typeof fields.metadata === 'object' && !Array.isArray(fields.metadata));
  }
  if (fields['allowed-tools'] !== undefined) {
    assert.equal(typeof fields['allowed-tools'], 'string');
  }

  assert.ok(body.trim().length > 0, `skills/${skillDirName}/SKILL.md: body must be non-empty`);
  assert.match(body, /^#\s+\S+/m, `skills/${skillDirName}/SKILL.md: body should start with a Markdown heading`);

  const relLinks = extractMarkdownRelativeLinks(body);
  const resolvedBoundary = fs.realpathSync(rootBoundary);
  const resolvedSkillDir = fs.realpathSync(skillDir);
  for (const rel of relLinks) {
    const targetPath = path.resolve(resolvedSkillDir, rel);
    assert.ok(
      targetPath === resolvedBoundary || targetPath.startsWith(`${resolvedBoundary}${path.sep}`),
      `skills/${skillDirName}/SKILL.md: relative link "${rel}" escapes plugin root`
    );
    assert.ok(
      fs.existsSync(targetPath),
      `skills/${skillDirName}/SKILL.md: broken relative link "${rel}" (expected ${targetPath})`
    );
  }

  return { fields, body };
}

function validateAntigravityBundle(bundleRoot, { expectSelfContainedAbsoluteEntry, expectedVersion }) {
  // 1. plugin.json schema & fields
  const pluginJsonPath = path.join(bundleRoot, 'plugin.json');
  assert.ok(fs.existsSync(pluginJsonPath), `Missing plugin.json in ${bundleRoot}`);
  const manifest = readJson(pluginJsonPath);

  for (const key of Object.keys(manifest)) {
    assert.ok(
      ALLOWED_PLUGIN_JSON_KEYS.has(key),
      `plugin.json contains unrecognized top-level field "${key}"`
    );
  }

  if (manifest.$schema !== undefined) {
    assert.equal(
      manifest.$schema,
      'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
      'plugin.json $schema must reference Agent Plugins 1.0.0 schema'
    );
  }

  assert.equal(typeof manifest.name, 'string');
  assert.match(manifest.name, KEBAB_NAME_RE, 'plugin.json name must be lowercase kebab-case (1-64 chars)');
  assert.equal(manifest.name.endsWith('-'), false);
  assert.equal(manifest.name.includes('--'), false);
  assert.equal(manifest.name, 'btcturk-global');

  assert.equal(typeof manifest.description, 'string');
  assert.ok(manifest.description.trim().length >= 20, 'plugin.json description must be meaningful');

  if (manifest.displayName !== undefined) {
    assert.equal(typeof manifest.displayName, 'string');
    assert.ok(manifest.displayName.trim().length > 0);
  }

  assert.equal(typeof manifest.version, 'string');
  assert.match(manifest.version, SEMVER_RE, 'plugin.json version must be valid semver');
  assert.equal(manifest.version, expectedVersion, 'plugin.json version must match package.json');

  if (manifest.author !== undefined) {
    if (typeof manifest.author === 'string') {
      assert.ok(manifest.author.trim().length > 0);
    } else {
      assert.ok(manifest.author && typeof manifest.author === 'object' && !Array.isArray(manifest.author));
      assert.equal(typeof manifest.author.name, 'string');
      assert.ok(manifest.author.name.trim().length > 0);
      if (manifest.author.url !== undefined) {
        assertHttpsUrl(manifest.author.url, 'plugin.json author.url');
      }
    }
  }

  if (manifest.homepage !== undefined) {
    assertHttpsUrl(manifest.homepage, 'plugin.json homepage');
  }

  if (manifest.repository !== undefined) {
    if (typeof manifest.repository === 'string') {
      assertHttpsUrl(manifest.repository, 'plugin.json repository');
    } else {
      assert.ok(manifest.repository && typeof manifest.repository === 'object' && !Array.isArray(manifest.repository));
      assert.equal(manifest.repository.type, 'git');
      assertHttpsUrl(manifest.repository.url, 'plugin.json repository.url');
    }
  }

  if (manifest.disabled !== undefined) {
    assert.equal(typeof manifest.disabled, 'boolean');
  }

  // Logo: relative path only (no URLs, no absolute paths, no ..), allowed image extension, exists on disk
  assert.equal(typeof manifest.logo, 'string', 'plugin.json logo must be a relative path string');
  assert.equal(/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(manifest.logo), false, 'plugin.json logo must not be a URL');
  assert.equal(path.isAbsolute(manifest.logo), false, 'plugin.json logo must not be an absolute path');
  assert.equal(manifest.logo.includes('..'), false, 'plugin.json logo must not traverse parent directories');
  const logoExt = path.extname(manifest.logo).toLowerCase();
  assert.ok(VALID_LOGO_EXTS.has(logoExt), `plugin.json logo extension "${logoExt}" must be one of ${[...VALID_LOGO_EXTS].join(', ')}`);
  const logoPath = path.join(bundleRoot, ...manifest.logo.split('/'));
  assert.ok(fs.existsSync(logoPath), `plugin.json logo file not found at ${logoPath}`);
  if (logoExt === '.svg') {
    const svg = fs.readFileSync(logoPath, 'utf8');
    assert.match(svg, /<svg\b[\s\S]*<\/svg>/i, 'SVG logo must contain valid <svg>...</svg> markup');
  }

  // suggestedPrompts: up to 3 non-empty unique strings (3 recommended for Antigravity UI cards)
  assert.ok(Array.isArray(manifest.suggestedPrompts), 'plugin.json suggestedPrompts must be an array');
  assert.ok(
    manifest.suggestedPrompts.length >= 1 && manifest.suggestedPrompts.length <= 3,
    `plugin.json suggestedPrompts must have 1..3 items, got ${manifest.suggestedPrompts.length}`
  );
  assert.equal(manifest.suggestedPrompts.length, 3, 'Antigravity recommends exactly 3 suggestedPrompts');
  const seenPrompts = new Set();
  for (const prompt of manifest.suggestedPrompts) {
    assert.equal(typeof prompt, 'string');
    const trimmed = prompt.trim();
    assert.ok(trimmed.length > 0, 'suggestedPrompts entries must be non-empty');
    assert.equal(seenPrompts.has(trimmed), false, `Duplicate suggestedPrompt: "${trimmed}"`);
    seenPrompts.add(trimmed);
  }

  // 2. mcp_config.json schema & entrypoint resolution
  const mcpConfigPath = path.join(bundleRoot, 'mcp_config.json');
  assert.ok(fs.existsSync(mcpConfigPath), `Missing mcp_config.json in ${bundleRoot}`);
  const mcpConfig = readJson(mcpConfigPath);
  assert.ok(
    mcpConfig.mcpServers && typeof mcpConfig.mcpServers === 'object' && !Array.isArray(mcpConfig.mcpServers),
    'mcp_config.json must have a top-level mcpServers object'
  );
  const serverNames = Object.keys(mcpConfig.mcpServers);
  assert.ok(serverNames.includes('spot'), 'mcp_config.json must declare spot server');

  const declaredVars = new Set(Object.keys(mcpConfig.variables || {}));
  for (const [serverName, cfg] of Object.entries(mcpConfig.mcpServers)) {
    assert.ok(cfg && typeof cfg === 'object' && !Array.isArray(cfg), `Server "${serverName}" must be an object`);
    assert.ok(serverName.length >= 4 && serverName !== 'search' && serverName !== 'db', `Server name "${serverName}" should be plugin-scoped or concise`);
    const hasStdio = typeof cfg.command === 'string' && cfg.command.trim().length > 0;
    const hasHttp = typeof (cfg.url ?? cfg.serverUrl) === 'string';
    assert.ok(hasStdio || hasHttp, `Server "${serverName}" must define stdio command or Streamable HTTP url`);

    if (hasStdio) {
      assert.ok(Array.isArray(cfg.args) && cfg.args.length > 0, `Stdio server "${serverName}" must define args`);
      for (const arg of cfg.args) {
        assert.equal(typeof arg, 'string', `Stdio server "${serverName}" args must all be strings`);
      }
      const entryArg = cfg.args[0];
      const resolvedEntry = path.isAbsolute(entryArg)
        ? entryArg
        : path.resolve(bundleRoot, ...entryArg.split('/'));
      assert.ok(fs.existsSync(resolvedEntry), `mcp_config.json entrypoint does not exist: ${resolvedEntry}`);
      assert.equal(path.basename(resolvedEntry), 'index.mjs');

      if (expectSelfContainedAbsoluteEntry) {
        assert.equal(path.isAbsolute(entryArg), true, 'Installed Antigravity mcp_config.json must use absolute entrypoint path');
        const expectedSelfContained = path.join(bundleRoot, 'server', 'index.mjs');
        assert.equal(
          fs.realpathSync(resolvedEntry),
          fs.realpathSync(expectedSelfContained),
          'Installed Antigravity mcp_config.json must point to its own self-contained server/index.mjs'
        );
      }

      if (cfg.env !== undefined) {
        assert.ok(cfg.env && typeof cfg.env === 'object' && !Array.isArray(cfg.env), 'mcp_config.json env must be an object');
        for (const [envKey, envVal] of Object.entries(cfg.env)) {
          assert.equal(typeof envVal, 'string', `mcp_config.json env.${envKey} must be a string`);
          // Antigravity passes undeclared ${VAR} placeholders literally, clobbering inherited host env vars.
          const placeholderMatch = envVal.match(/\$\{([^}]+)\}/);
          if (placeholderMatch) {
            assert.ok(
              declaredVars.has(placeholderMatch[1]),
              `mcp_config.json env.${envKey} uses undeclared placeholder "${envVal}" (not in "variables"); omit from env so the server inherits host environment`
            );
          }
        }
      }
    }
  }

  // 2b. mcp.json (Agent Plugins 1.0.0) schema, entrypoint, and Antigravity 64-char tool-name budget
  const mcpJsonPath = path.join(bundleRoot, 'mcp.json');
  assert.ok(fs.existsSync(mcpJsonPath), `Missing mcp.json in ${bundleRoot}`);
  const mcpJson = readJson(mcpJsonPath);
  assert.equal(
    mcpJson.$schema,
    'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
    'mcp.json $schema must reference Agent Plugins 1.0.0 mcp.schema.json'
  );
  assert.ok(
    mcpJson.mcpServers && typeof mcpJson.mcpServers === 'object' && !Array.isArray(mcpJson.mcpServers),
    'mcp.json must have a top-level mcpServers object'
  );
  const specServerNames = Object.keys(mcpJson.mcpServers);
  assert.ok(specServerNames.includes('spot'), 'mcp.json must declare spot server');

  for (const [serverName, cfg] of Object.entries(mcpJson.mcpServers)) {
    assert.ok(cfg && typeof cfg === 'object' && !Array.isArray(cfg), `mcp.json server "${serverName}" must be an object`);
    assert.equal(cfg.type, 'stdio', `mcp.json server "${serverName}" must use type: "stdio"`);
    assert.equal(typeof cfg.command, 'string');
    assert.ok(cfg.command.trim().length > 0, `mcp.json server "${serverName}" command must be non-empty`);
    assert.equal(
      path.isAbsolute(cfg.command),
      false,
      `mcp.json server "${serverName}" command must be a bare executable name or ./ path (got "${cfg.command}")`
    );
    assert.ok(Array.isArray(cfg.args) && cfg.args.length > 0, `mcp.json server "${serverName}" must define args`);
    for (const arg of cfg.args) {
      assert.equal(typeof arg, 'string', `mcp.json server "${serverName}" args must all be strings`);
    }

    const rawArg0 = cfg.args[0];
    if (expectSelfContainedAbsoluteEntry) {
      assert.equal(
        rawArg0,
        '${PLUGIN_ROOT}/server/index.mjs',
        'Installed Antigravity mcp.json must use ${PLUGIN_ROOT}/server/index.mjs'
      );
    }
    const expandedArg0 = rawArg0.replaceAll('${PLUGIN_ROOT}', bundleRoot);
    const resolvedSpecEntry = path.isAbsolute(expandedArg0)
      ? expandedArg0
      : path.resolve(bundleRoot, ...expandedArg0.split('/'));
    assert.ok(fs.existsSync(resolvedSpecEntry), `mcp.json entrypoint does not exist: ${resolvedSpecEntry}`);
    assert.equal(
      fs.realpathSync(resolvedSpecEntry),
      fs.realpathSync(path.join(bundleRoot, 'server', 'index.mjs')),
      'mcp.json entrypoint must resolve to bundle server/index.mjs'
    );

    if (cfg.env !== undefined) {
      assert.ok(cfg.env && typeof cfg.env === 'object' && !Array.isArray(cfg.env), 'mcp.json env must be an object');
      for (const [envKey, envVal] of Object.entries(cfg.env)) {
        assert.equal(typeof envVal, 'string', `mcp.json env.${envKey} must be a string`);
        for (const m of envVal.matchAll(/\$\{([^}]+)\}/g)) {
          assert.ok(
            m[1] === 'PLUGIN_ROOT' || m[1] === 'PLUGIN_DATA',
            `mcp.json env.${envKey} uses unsupported placeholder \${${m[1]}}`
          );
        }
      }
    }
  }

  // Antigravity tool prefix budget: mcp_<plugin>_<server>_<tool> <= 64 characters
  const toolsSrc = fs.readFileSync(path.join(bundleRoot, 'server', 'tools.mjs'), 'utf8');
  const toolNames = [...toolsSrc.matchAll(/name:\s*'(btcturk_[a-z0-9_]+)'/g)].map((m) => m[1]);
  assert.ok(toolNames.length >= 29, `Expected at least 29 tools in server/tools.mjs, found ${toolNames.length}`);
  for (const sName of new Set([...serverNames, ...specServerNames])) {
    for (const toolName of toolNames) {
      const qualified = `mcp_${manifest.name}_${sName}_${toolName}`;
      assert.ok(
        qualified.length <= 64,
        `Antigravity qualified tool name "${qualified}" (${qualified.length} chars) exceeds 64-char limit`
      );
    }
  }

  // 3. rules/AGENTS.md: must exist, plain Markdown with NO YAML frontmatter, <= 24,000 bytes
  const rulesPath = path.join(bundleRoot, 'rules', 'AGENTS.md');
  assert.ok(fs.existsSync(rulesPath), `Missing rules/AGENTS.md in ${bundleRoot}`);
  const rulesBuf = fs.readFileSync(rulesPath);
  assert.ok(rulesBuf.length > 0, 'rules/AGENTS.md must not be empty');
  assert.ok(
    rulesBuf.length <= MAX_RULE_BYTES,
    `rules/AGENTS.md (${rulesBuf.length} bytes) exceeds Antigravity ${MAX_RULE_BYTES}-byte per-file rule cap`
  );
  const rulesText = rulesBuf.toString('utf8').replace(/^\uFEFF/, '');
  assert.equal(
    /^\s*---\r?$/m.test(rulesText.split(/\r?\n/)[0] ?? ''),
    false,
    'Antigravity plugin rules/AGENTS.md must NOT contain YAML frontmatter'
  );
  assert.match(rulesText, /^#\s+\S+/m, 'rules/AGENTS.md must have a Markdown heading');

  // 4. agents/btcturk-trader.md: valid YAML frontmatter + instruction body
  const agentPath = path.join(bundleRoot, 'agents', 'btcturk-trader.md');
  assert.ok(fs.existsSync(agentPath), `Missing agents/btcturk-trader.md in ${bundleRoot}`);
  const agentRaw = fs.readFileSync(agentPath, 'utf8');
  const { fields: agentFields, body: agentBody } = parseYamlFrontmatter(agentRaw, 'agents/btcturk-trader.md');
  validateSkillName(agentFields.name, 'btcturk-trader', 'agents/btcturk-trader.md');
  assert.equal(typeof agentFields.description, 'string');
  assert.ok(agentFields.description.trim().length > 0, 'agents/btcturk-trader.md description must be non-empty');
  assert.ok(agentBody.trim().length > 0, 'agents/btcturk-trader.md body must be non-empty');

  // 5. skills/<name>/SKILL.md inside bundle
  const skillsRoot = path.join(bundleRoot, 'skills');
  assert.ok(fs.existsSync(skillsRoot), `Missing skills/ directory in ${bundleRoot}`);
  const skillEntries = fs.readdirSync(skillsRoot, { withFileTypes: true });
  const skillDirs = skillEntries.filter((e) => e.isDirectory()).map((e) => e.name);
  assert.ok(skillDirs.length >= 3, `Expected at least 3 skill directories in ${skillsRoot}`);
  for (const entry of skillEntries) {
    assert.equal(entry.isDirectory(), true, `Unexpected non-directory entry "${entry.name}" in ${skillsRoot}`);
  }
  for (const dirName of skillDirs) {
    validateSkillDirectory(path.join(skillsRoot, dirName), dirName, bundleRoot);
  }
}

test('Google Antigravity plugin schema & layout validation passes on repo root', () => {
  const pkgVersion = readJson(path.join(REPO_ROOT, 'package.json')).version;
  validateAntigravityBundle(REPO_ROOT, {
    expectSelfContainedAbsoluteEntry: false,
    expectedVersion: pkgVersion
  });
});

test('Google Antigravity self-contained bundle from bin/install.mjs --target antigravity passes full schema & layout validation', () => {
  const pkgVersion = readJson(path.join(REPO_ROOT, 'package.json')).version;
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'btcturk-ag-val-'));
  const installer = path.join(REPO_ROOT, 'bin', 'install.mjs');

  try {
    execFileSync(
      process.execPath,
      [installer, '--target', 'antigravity', '--home-dir', tmpHome],
      {
        encoding: 'utf8',
        env: { ...process.env, BTCTURK_DISABLE_KEYCHAIN: 'true' }
      }
    );

    const bundleDir = path.join(tmpHome, '.gemini', 'config', 'plugins', 'btcturk-global');
    assert.ok(fs.existsSync(bundleDir), 'Antigravity installer must create ~/.gemini/config/plugins/btcturk-global');
    assert.ok(fs.existsSync(path.join(bundleDir, 'package.json')), 'Installed bundle must include package.json for ESM');
    assert.equal(
      fs.existsSync(path.join(tmpHome, '.gemini', 'config', 'config.json')),
      false,
      'Antigravity installer must never touch ~/.gemini/config/config.json'
    );

    validateAntigravityBundle(bundleDir, {
      expectSelfContainedAbsoluteEntry: true,
      expectedVersion: pkgVersion
    });
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('Agent Skills (agentskills.io + Antigravity) validation passes for every directory in skills/', () => {
  const skillsDir = path.join(REPO_ROOT, 'skills');
  const entries = fs.readdirSync(skillsDir, { withFileTypes: true });
  assert.ok(entries.length > 0, 'skills/ must not be empty');

  const validatedNames = new Set();
  for (const entry of entries) {
    assert.equal(entry.isDirectory(), true, `skills/ should only contain skill directories, found "${entry.name}"`);
    const { fields } = validateSkillDirectory(path.join(skillsDir, entry.name), entry.name, REPO_ROOT);
    assert.equal(validatedNames.has(fields.name), false, `Duplicate skill name "${fields.name}"`);
    validatedNames.add(fields.name);
  }

  for (const requiredSkill of ['btcturk-global-trading', 'btcturk-global-market-analysis', 'btcturk-global-setup']) {
    assert.ok(validatedNames.has(requiredSkill), `Expected required skill "${requiredSkill}"`);
  }
});

test('Google Gemini CLI gemini-extension.json and GEMINI.md conform to official extension schema', () => {
  const pkgVersion = readJson(path.join(REPO_ROOT, 'package.json')).version;
  const extPath = path.join(REPO_ROOT, 'gemini-extension.json');
  const ext = readJson(extPath);

  for (const key of Object.keys(ext)) {
    assert.ok(
      ALLOWED_GEMINI_EXT_KEYS.has(key),
      `gemini-extension.json contains unrecognized top-level field "${key}"`
    );
  }

  assert.equal(
    ext.$schema,
    'https://raw.githubusercontent.com/google-gemini/gemini-cli/main/packages/cli/schemas/gemini-extension.json',
    'gemini-extension.json $schema must point to official Gemini CLI extension schema'
  );

  assert.equal(typeof ext.name, 'string');
  assert.match(ext.name, KEBAB_NAME_RE);
  assert.equal(ext.name.endsWith('-'), false);
  assert.equal(ext.name.includes('--'), false);
  assert.equal(ext.name, 'btcturk-global');

  assert.equal(typeof ext.version, 'string');
  assert.match(ext.version, SEMVER_RE);
  assert.equal(ext.version, pkgVersion, 'gemini-extension.json version must match package.json');

  assert.equal(typeof ext.description, 'string');
  assert.ok(ext.description.trim().length > 0, 'gemini-extension.json description must be non-empty');

  // contextFileName -> GEMINI.md
  assert.equal(ext.contextFileName, 'GEMINI.md');
  const geminiMdPath = path.join(REPO_ROOT, ext.contextFileName);
  assert.ok(fs.existsSync(geminiMdPath), `contextFileName "${ext.contextFileName}" does not exist`);
  const geminiMdBuf = fs.readFileSync(geminiMdPath);
  assert.ok(geminiMdBuf.length > 0, 'GEMINI.md must not be empty');
  assert.ok(geminiMdBuf.length <= MAX_RULE_BYTES, `GEMINI.md exceeds ${MAX_RULE_BYTES}-byte rule limit`);
  const geminiMdText = geminiMdBuf.toString('utf8');
  assert.match(geminiMdText, /btcturk-global/);
  assert.match(geminiMdText, /btcturk_validate_order/);

  // settings[] schema & sensitive flags
  assert.ok(Array.isArray(ext.settings) && ext.settings.length > 0, 'gemini-extension.json settings must be a non-empty array');
  const seenEnvVars = new Set();
  for (const setting of ext.settings) {
    assert.ok(setting && typeof setting === 'object' && !Array.isArray(setting), 'Each settings[] item must be an object');
    assert.equal(typeof setting.name, 'string');
    assert.ok(setting.name.trim().length > 0, 'settings[].name must be a non-empty string');
    assert.equal(typeof setting.description, 'string');
    assert.ok(setting.description.trim().length > 0, 'settings[].description must be a non-empty string');
    assert.equal(typeof setting.envVar, 'string');
    assert.match(setting.envVar, ENV_VAR_RE, `Invalid envVar "${setting.envVar}" in gemini-extension.json`);
    assert.equal(seenEnvVars.has(setting.envVar), false, `Duplicate envVar "${setting.envVar}" in gemini-extension.json`);
    seenEnvVars.add(setting.envVar);
    assert.equal(typeof setting.sensitive, 'boolean', `settings[].sensitive for "${setting.envVar}" must be a boolean`);

    if (SECRET_ENV_RE.test(setting.envVar)) {
      assert.equal(
        setting.sensitive,
        true,
        `Secret envVar "${setting.envVar}" MUST have sensitive: true in gemini-extension.json`
      );
    }
  }
  assert.ok(
    ext.settings.some((s) => s.envVar === 'BTCTURK_API_SECRET' && s.sensitive === true),
    'BTCTURK_API_SECRET must be declared with sensitive: true'
  );

  // mcpServers using ${extensionPath}/server/index.mjs
  assert.ok(
    ext.mcpServers && typeof ext.mcpServers === 'object' && !Array.isArray(ext.mcpServers),
    'gemini-extension.json must define mcpServers object'
  );
  const server = ext.mcpServers['btcturk-global'];
  assert.ok(server && typeof server === 'object', 'gemini-extension.json must define mcpServers["btcturk-global"]');
  assert.equal(server.command, 'node');
  assert.ok(Array.isArray(server.args) && server.args.length === 1);
  assert.equal(server.args[0], '${extensionPath}/server/index.mjs');

  const resolvedArg = server.args[0].replaceAll('${extensionPath}', REPO_ROOT);
  const normalizedResolved = path.resolve(resolvedArg);
  const expectedServer = path.join(REPO_ROOT, 'server', 'index.mjs');
  assert.equal(normalizedResolved, expectedServer, '${extensionPath}/server/index.mjs must resolve to repo server/index.mjs');
  assert.ok(fs.existsSync(normalizedResolved), `Resolved server entrypoint does not exist: ${normalizedResolved}`);
});

test('All documented env vars across gemini-extension.json, setup skill, and rules match server/config.mjs and load cleanly', () => {
  const configSrc = fs.readFileSync(path.join(REPO_ROOT, 'server', 'config.mjs'), 'utf8');
  const supportedEnvVars = new Set([...configSrc.matchAll(/\benv\.(BTCTURK_[A-Z0-9_]+)\b/g)].map((m) => m[1]));
  assert.ok(supportedEnvVars.size >= 8, 'Expected server/config.mjs to read BTCTURK_* environment variables');

  const geminiExt = readJson(path.join(REPO_ROOT, 'gemini-extension.json'));
  const geminiEnvVars = new Set(geminiExt.settings.map((s) => s.envVar));

  const setupSkillText = fs.readFileSync(
    path.join(REPO_ROOT, 'skills', 'btcturk-global-setup', 'SKILL.md'),
    'utf8'
  );
  const setupEnvVars = new Set([...setupSkillText.matchAll(/\b(BTCTURK_[A-Z0-9_]+)\b/g)].map((m) => m[1]));

  const rulesText = fs.readFileSync(path.join(REPO_ROOT, 'rules', 'AGENTS.md'), 'utf8');
  const rulesEnvVars = new Set([...rulesText.matchAll(/\b(BTCTURK_[A-Z0-9_]+)\b/g)].map((m) => m[1]));

  for (const envVar of geminiEnvVars) {
    assert.ok(
      supportedEnvVars.has(envVar),
      `gemini-extension.json declares "${envVar}", which is not read by server/config.mjs`
    );
  }
  for (const envVar of setupEnvVars) {
    assert.ok(
      supportedEnvVars.has(envVar),
      `skills/btcturk-global-setup/SKILL.md documents "${envVar}", which is not read by server/config.mjs`
    );
  }
  for (const envVar of rulesEnvVars) {
    assert.ok(
      supportedEnvVars.has(envVar),
      `rules/AGENTS.md references "${envVar}", which is not read by server/config.mjs`
    );
  }

  const requiredCoreVars = [
    'BTCTURK_API_KEY',
    'BTCTURK_API_SECRET',
    'BTCTURK_ALLOW_TRADING',
    'BTCTURK_ALLOW_WITHDRAWALS',
    'BTCTURK_MAX_ORDER_NOTIONAL'
  ];
  for (const envVar of requiredCoreVars) {
    assert.ok(supportedEnvVars.has(envVar), `server/config.mjs must support ${envVar}`);
    assert.ok(geminiEnvVars.has(envVar), `gemini-extension.json must expose ${envVar}`);
    assert.ok(setupEnvVars.has(envVar), `skills/btcturk-global-setup/SKILL.md must document ${envVar}`);
  }

  // Runtime check: verify loadConfig honors every envVar exposed in gemini-extension.json
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'btcturk-env-xcheck-'));
  try {
    const cfg = loadConfig({
      BTCTURK_CREDENTIALS_FILE: path.join(tmpDir, 'nonexistent-credentials.json'),
      BTCTURK_DISABLE_KEYCHAIN: 'true',
      BTCTURK_API_KEY: 'test-public-key',
      BTCTURK_API_SECRET: 'dGVzdC1zZWNyZXQ=',
      BTCTURK_ALLOW_TRADING: 'false',
      BTCTURK_ALLOW_WITHDRAWALS: 'true',
      BTCTURK_MAX_ORDER_NOTIONAL: 'USDT:100,TRY:3500',
      BTCTURK_NONCE_MS: '7500'
    });
    assert.equal(cfg.credentialSource, 'env');
    assert.equal(cfg.credentialError, null);
    assert.equal(cfg.configError, null);
    assert.equal(cfg.apiKey, 'test-public-key');
    assert.equal(cfg.apiSecret, 'dGVzdC1zZWNyZXQ=');
    assert.equal(cfg.allowTrading, false);
    assert.equal(cfg.allowWithdrawals, true);
    assert.equal(cfg.maxOrderNotional?.byQuote?.USDT, '100');
    assert.equal(cfg.maxOrderNotional?.byQuote?.TRY, '3500');
    assert.equal(cfg.nonceMs, 7500);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Frontmatter and skill validator helpers reject malformed inputs (non-tautological sanity checks)', () => {
  assert.throws(
    () => parseYamlFrontmatter('---\nname: unclosed\ndescription: missing closing fence\n', 'bad.md'),
    /unclosed YAML frontmatter/
  );
  assert.throws(
    () => parseYamlFrontmatter('# No frontmatter\nbody\n', 'no-fm.md'),
    /missing opening YAML frontmatter/
  );
  assert.throws(
    () => validateSkillName('Wrong_Case', 'Wrong_Case', 'bad-skill'),
    /must match/
  );
  assert.throws(
    () => validateSkillName('trailing-dash-', 'trailing-dash-', 'bad-skill'),
    /must not end with a hyphen/
  );
  assert.throws(
    () => validateSkillName('double--dash', 'double--dash', 'bad-skill'),
    /consecutive hyphens/
  );
  assert.throws(
    () => validateSkillName('valid-name', 'other-dir', 'bad-skill'),
    /must match directory name/
  );
  // CRLF frontmatter and folded descriptions must parse cleanly
  const parsedCrlf = parseYamlFrontmatter(
    '---\r\nname: sample-skill\r\ndescription: >-\r\n  Line one.\r\n  Line two.\r\n---\r\n\r\n# Heading\r\n',
    'crlf.md'
  );
  assert.equal(parsedCrlf.fields.name, 'sample-skill');
  assert.equal(parsedCrlf.fields.description, 'Line one. Line two.');
});
