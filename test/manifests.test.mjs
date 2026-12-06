import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { packMcpb } from '../scripts/pack-mcpb.mjs';

function readZipEntries(buf) {
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  assert.notEqual(eocdOffset, -1, 'ZIP EOCD signature not found');

  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  const centralOffset = buf.readUInt32LE(eocdOffset + 16);
  const entries = new Map();
  let pos = centralOffset;

  for (let i = 0; i < entryCount; i += 1) {
    assert.equal(buf.readUInt32LE(pos), 0x02014b50, 'Invalid Central Directory header signature');
    const method = buf.readUInt16LE(pos + 10);
    const compressedSize = buf.readUInt32LE(pos + 20);
    const uncompressedSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');

    assert.equal(buf.readUInt32LE(localHeaderOffset), 0x04034b50, `Invalid Local File header for ${name}`);
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const compressedData = buf.subarray(dataStart, dataStart + compressedSize);

    const content = method === 0
      ? compressedData
      : method === 8
        ? zlib.inflateRawSync(compressedData)
        : (() => { throw new Error(`Unsupported ZIP compression method ${method} for ${name}`); })();
    assert.equal(content.length, uncompressedSize, `Uncompressed size mismatch for ${name}`);
    entries.set(name, content);

    pos += 46 + nameLen + extraLen + commentLen;
  }

  return entries;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

test('All cross-platform JSON manifests parse cleanly and agree on server entrypoints', () => {
  const jsonPaths = [
    'package.json',
    'plugin.json',
    'mcp.json',
    'mcp_config.json',
    '.mcp.json',
    'gemini-extension.json',
    'manifest.json',
    '.claude-plugin/plugin.json',
    '.claude-plugin/marketplace.json',
    '.cursor-plugin/plugin.json',
    '.cursor-plugin/marketplace.json',
    '.cursor/mcp.json',
    '.github/plugin/plugin.json',
    '.github/plugin/marketplace.json',
    '.vscode/mcp.json',
    '.codex-plugin/plugin.json'
  ];

  for (const rel of jsonPaths) {
    const parsed = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8'));
    assert.ok(parsed && typeof parsed === 'object', `${rel} must parse as JSON object`);
  }

  const rootPlugin = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'plugin.json'), 'utf8'));
  assert.equal(rootPlugin.name, 'btcturk-global');
  assert.equal(rootPlugin.suggestedPrompts.length, 3);
  assert.ok(fs.existsSync(path.join(REPO_ROOT, rootPlugin.logo)));

  const claudeMcp = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.mcp.json'), 'utf8'));
  assert.equal(claudeMcp.mcpServers['btcturk-global'].args[0], '${CLAUDE_PLUGIN_ROOT:-.}/server/index.mjs');
  assert.equal(claudeMcp.mcpServers['btcturk-global'].env.BTCTURK_API_KEY, '${BTCTURK_API_KEY:-}');

  const mcpbManifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'manifest.json'), 'utf8'));
  assert.equal(mcpbManifest.icon, 'assets/logo.png');
  const pngBytes = fs.readFileSync(path.join(REPO_ROOT, 'assets/logo.png'));
  assert.equal(pngBytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');

  const vscodeMcp = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.vscode/mcp.json'), 'utf8'));
  assert.ok(vscodeMcp.servers['btcturk-global'], 'VS Code mcp.json must use top-level servers');

  const geminiExt = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'gemini-extension.json'), 'utf8'));
  assert.equal(geminiExt.contextFileName, 'GEMINI.md');
  assert.ok(geminiExt.settings.some((s) => s.envVar === 'BTCTURK_API_SECRET' && s.sensitive === true));
});

test('Repository hygiene: no broken npx refs, personal paths, workspace names, test secrets, or .DS_Store files', () => {
  const dirsToCheck = [REPO_ROOT];
  while (dirsToCheck.length > 0) {
    const dir = dirsToCheck.pop();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      assert.notEqual(entry.name, '.DS_Store', `Found stray .DS_Store in ${dir}`);
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        dirsToCheck.push(full);
      } else if (entry.isFile() && entry.name !== 'manifests.test.mjs' && !entry.name.endsWith('.png')) {
        const text = fs.readFileSync(full, 'utf8');
        assert.equal(text.includes('npx btcturk-global-install'), false, `Found broken npx ref in ${full}`);
        assert.equal(text.includes('/Users/'), false, `Found personal macOS home path in ${full}`);
        assert.equal(text.includes('C:\\Users\\'), false, `Found personal Windows home path in ${full}`);
        assert.equal(text.includes('btcturkapi'), false, `Found parent workspace name in ${full}`);
        assert.equal(text.includes('dfb0a8cd-'), false, `Found leaked test API key in ${full}`);
        assert.equal(text.includes('jf4OGhAB'), false, `Found leaked test API secret in ${full}`);
      }
    }
  }
});

test('Antigravity rules/AGENTS.md has no frontmatter and all skills have YAML frontmatter', () => {
  const rulesText = fs.readFileSync(path.join(REPO_ROOT, 'rules/AGENTS.md'), 'utf8');
  assert.equal(rulesText.startsWith('---'), false, 'Antigravity plugin rules/AGENTS.md must not have frontmatter');

  for (const skillName of ['btcturk-global-trading', 'btcturk-global-market-analysis', 'btcturk-global-setup']) {
    const skillText = fs.readFileSync(path.join(REPO_ROOT, 'skills', skillName, 'SKILL.md'), 'utf8');
    assert.match(skillText, /^---\nname:\s+\S+\ndescription:\s+.+\n---/s);
  }
});

test('packMcpb creates a valid ZIP archive containing manifest.json, assets/logo.png, and server/index.mjs', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'btcturk-mcpb-'));
  try {
    const outFile = path.join(tmpDir, 'btcturk-global.mcpb');
    const res = packMcpb(outFile);
    assert.ok(res.fileCount >= 11);
    assert.ok(fs.existsSync(outFile));

    const zipEntries = readZipEntries(fs.readFileSync(outFile));
    assert.equal(zipEntries.size, res.fileCount);
    assert.ok(zipEntries.has('manifest.json'));
    assert.ok(zipEntries.has('assets/logo.png'));
    assert.ok(zipEntries.has('server/index.mjs'));

    const packedManifest = JSON.parse(zipEntries.get('manifest.json').toString('utf8'));
    assert.equal(packedManifest.name, 'btcturk-global');
    assert.equal(zipEntries.get('assets/logo.png').subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.ok(zipEntries.get('server/index.mjs').toString('utf8').length > 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Universal installer writes self-contained Antigravity copy, user-level VS Code config, and safe Claude Code command', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'btcturk-home-'));
  const installer = path.join(REPO_ROOT, 'bin', 'install.mjs');
  const repoVscodeBefore = fs.readFileSync(path.join(REPO_ROOT, '.vscode/mcp.json'), 'utf8');

  try {
    // claude-code default does NOT mutate .claude.json; prints claude mcp add
    const ccOut = execFileSync(process.execPath, [installer, '--target', 'claude-code', '--home-dir', tmpHome], {
      encoding: 'utf8'
    });
    assert.match(ccOut, /claude mcp add btcturk-global/);
    assert.equal(fs.existsSync(path.join(tmpHome, '.claude.json')), false);

    // Explicit --write-claude-json writes to tmpHome/.claude.json using process.execPath
    execFileSync(process.execPath, [installer, '--target', 'claude-code', '--write-claude-json', '--home-dir', tmpHome], {
      encoding: 'utf8'
    });
    const claudeCode = JSON.parse(fs.readFileSync(path.join(tmpHome, '.claude.json'), 'utf8'));
    assert.ok(claudeCode.mcpServers['btcturk-global']);
    assert.equal(claudeCode.mcpServers['btcturk-global'].command, process.execPath);

    for (const target of ['antigravity', 'claude-desktop', 'cursor', 'gemini', 'codex', 'vscode', 'zed']) {
      execFileSync(process.execPath, [installer, '--target', target, '--home-dir', tmpHome], { encoding: 'utf8' });
    }

    // Antigravity plugin is self-contained with its own server/index.mjs and never touches config.json
    const agDir = path.join(tmpHome, '.gemini/config/plugins/btcturk-global');
    const agMcp = JSON.parse(fs.readFileSync(path.join(agDir, 'mcp_config.json'), 'utf8'));
    assert.equal(agMcp.mcpServers['btcturk-global'].args[0], path.join(agDir, 'server', 'index.mjs'));
    assert.ok(fs.existsSync(path.join(agDir, 'server', 'index.mjs')));
    assert.ok(fs.existsSync(path.join(agDir, 'package.json')));
    assert.equal(fs.existsSync(path.join(tmpHome, '.gemini/config/config.json')), false);

    // VS Code writes to user config under tmpHome and NEVER touches repo .vscode/mcp.json
    const repoVscodeAfter = fs.readFileSync(path.join(REPO_ROOT, '.vscode/mcp.json'), 'utf8');
    assert.equal(repoVscodeAfter, repoVscodeBefore);
    const vscodeUserPath = process.platform === 'darwin'
      ? path.join(tmpHome, 'Library', 'Application Support', 'Code', 'User', 'mcp.json')
      : path.join(tmpHome, '.config', 'Code', 'User', 'mcp.json');
    assert.ok(fs.existsSync(vscodeUserPath));
    const vscodeUserCfg = JSON.parse(fs.readFileSync(vscodeUserPath, 'utf8'));
    assert.ok(vscodeUserCfg.servers['btcturk-global']);

    const codexToml = fs.readFileSync(path.join(tmpHome, '.codex/config.toml'), 'utf8');
    assert.match(codexToml, /\[mcp_servers\.btcturk-global\]/);

    const zedSettings = JSON.parse(fs.readFileSync(path.join(tmpHome, '.config/zed/settings.json'), 'utf8'));
    assert.ok(zedSettings.context_servers['btcturk-global']);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('Installer handles JSONC with .bak backup, quoted Codex TOML sections, and unified version across manifests', () => {
  const pkgVersion = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).version;
  for (const rel of [
    'plugin.json',
    'manifest.json',
    'gemini-extension.json',
    '.claude-plugin/plugin.json',
    '.cursor-plugin/plugin.json',
    '.github/plugin/plugin.json',
    '.codex-plugin/plugin.json'
  ]) {
    const parsed = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8'));
    assert.equal(parsed.version, pkgVersion, `${rel} version must match package.json (${pkgVersion})`);
  }

  const cliVersion = execFileSync(process.execPath, [path.join(REPO_ROOT, 'bin', 'btcturk-global-mcp.mjs'), '--version'], {
    encoding: 'utf8'
  }).trim();
  assert.equal(cliVersion, `btcturk-global-mcp ${pkgVersion}`);

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'btcturk-upg-'));
  const installer = path.join(REPO_ROOT, 'bin', 'install.mjs');
  try {
    // M18: JSONC comments + URL inside string + trailing comma + .bak backup
    const zedPath = path.join(tmpHome, '.config/zed/settings.json');
    fs.mkdirSync(path.dirname(zedPath), { recursive: true });
    fs.writeFileSync(
      zedPath,
      '// Zed config comment\n{\n  /* block comment */\n  "homepage": "https://example.com//keep",\n  "theme": "One Dark",\n}\n',
      'utf8'
    );
    execFileSync(process.execPath, [installer, '--target', 'zed', '--home-dir', tmpHome], { encoding: 'utf8' });
    assert.ok(fs.existsSync(`${zedPath}.bak`));
    const updatedZed = JSON.parse(fs.readFileSync(zedPath, 'utf8'));
    assert.equal(updatedZed.homepage, 'https://example.com//keep');
    assert.ok(updatedZed.context_servers['btcturk-global']);

    // M17: Quoted Codex TOML sections + orphan .env + preserved comments on subsequent sections
    const codexPath = path.join(tmpHome, '.codex/config.toml');
    fs.mkdirSync(path.dirname(codexPath), { recursive: true });
    fs.writeFileSync(
      codexPath,
      [
        '[mcp_servers."btcturk-global"]',
        'command = "node"',
        'args = ["/old/path"]',
        '',
        '[mcp_servers."btcturk-global".env]',
        'OLD_VAR = "1"',
        '',
        '# Keep this comment for another server',
        '[mcp_servers.other]',
        'command = "python3"',
        ''
      ].join('\n'),
      'utf8'
    );
    execFileSync(process.execPath, [installer, '--target', 'codex', '--home-dir', tmpHome], { encoding: 'utf8' });
    assert.ok(fs.existsSync(`${codexPath}.bak`));
    const updatedToml = fs.readFileSync(codexPath, 'utf8');
    assert.equal(updatedToml.includes('"btcturk-global"'), false);
    assert.equal(updatedToml.includes('OLD_VAR'), false);
    assert.match(updatedToml, /# Keep this comment for another server\n\[mcp_servers\.other\]/);
    assert.match(updatedToml, /\[mcp_servers\.btcturk-global\]/);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
