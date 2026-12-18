import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { atomicWriteWithBackup, getPlatformConfigPath, parseArgs, shellQuote } from '../bin/install.mjs';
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
  assert.equal(rootPlugin.name, 'btcturk-mcp');
  assert.equal(rootPlugin.suggestedPrompts.length, 3);
  assert.ok(fs.existsSync(path.join(REPO_ROOT, rootPlugin.logo)));

  const claudeMcp = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.mcp.json'), 'utf8'));
  assert.equal(claudeMcp.mcpServers['btcturk-mcp'].args[0], '${CLAUDE_PLUGIN_ROOT:-.}/server/index.mjs');
  assert.equal(claudeMcp.mcpServers['btcturk-mcp'].env.BTCTURK_API_KEY, '${BTCTURK_API_KEY:-}');
  assert.equal(claudeMcp.mcpServers['btcturk-mcp'].env.BTCTURK_KRIPTO_API_KEY, '${BTCTURK_KRIPTO_API_KEY:-}');

  const mcpbManifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'manifest.json'), 'utf8'));
  assert.equal(mcpbManifest.icon, 'assets/logo.png');
  const pngBytes = fs.readFileSync(path.join(REPO_ROOT, 'assets/logo.png'));
  assert.equal(pngBytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');

  const vscodeMcp = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.vscode/mcp.json'), 'utf8'));
  assert.ok(vscodeMcp.servers['btcturk-mcp'], 'VS Code mcp.json must use top-level servers');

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
        assert.equal(/[\u0590-\u05FF]/.test(text), false, `Found disallowed script characters in ${full}`);
      }
    }
  }
});

test('Antigravity rules/AGENTS.md has no frontmatter and all skills have YAML frontmatter', () => {
  const rulesText = fs.readFileSync(path.join(REPO_ROOT, 'rules/AGENTS.md'), 'utf8');
  assert.equal(rulesText.startsWith('---'), false, 'Antigravity plugin rules/AGENTS.md must not have frontmatter');

  for (const skillName of ['btcturk-trading', 'btcturk-market-analysis', 'btcturk-setup']) {
    const skillText = fs.readFileSync(path.join(REPO_ROOT, 'skills', skillName, 'SKILL.md'), 'utf8');
    assert.match(skillText, /^---\r?\nname:\s+\S+\r?\ndescription:\s+.+\r?\n---/s);
  }
});

test('packMcpb creates a valid ZIP archive containing manifest.json, assets/logo.png, and server/index.mjs', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'btcturk-mcpb-'));
  try {
    const outFile = path.join(tmpDir, 'btcturk-mcp.mcpb');
    const res = packMcpb(outFile);
    assert.ok(res.fileCount >= 11);
    assert.ok(fs.existsSync(outFile));

    const zipEntries = readZipEntries(fs.readFileSync(outFile));
    assert.equal(zipEntries.size, res.fileCount);
    assert.ok(zipEntries.has('manifest.json'));
    assert.ok(zipEntries.has('assets/logo.png'));
    assert.ok(zipEntries.has('server/index.mjs'));

    const packedManifest = JSON.parse(zipEntries.get('manifest.json').toString('utf8'));
    assert.equal(packedManifest.name, 'btcturk-mcp');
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
    assert.match(ccOut, /claude mcp add btcturk-mcp/);
    assert.equal(fs.existsSync(path.join(tmpHome, '.claude.json')), false);

    // Explicit --write-claude-json writes to tmpHome/.claude.json using process.execPath
    execFileSync(process.execPath, [installer, '--target', 'claude-code', '--write-claude-json', '--home-dir', tmpHome], {
      encoding: 'utf8'
    });
    const claudeCode = JSON.parse(fs.readFileSync(path.join(tmpHome, '.claude.json'), 'utf8'));
    assert.ok(claudeCode.mcpServers['btcturk-mcp']);
    assert.equal(claudeCode.mcpServers['btcturk-mcp'].command, process.execPath);

    for (const target of ['antigravity', 'claude-desktop', 'cursor', 'gemini', 'codex', 'vscode', 'zed']) {
      execFileSync(process.execPath, [installer, '--target', target, '--home-dir', tmpHome], { encoding: 'utf8' });
    }

    // Antigravity plugin is self-contained with its own server/index.mjs and never touches config.json
    const agDir = path.join(tmpHome, '.gemini/config/plugins/btcturk-mcp');
    const agMcpSpec = JSON.parse(fs.readFileSync(path.join(agDir, 'mcp.json'), 'utf8'));
    assert.equal(agMcpSpec.$schema, 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json');
    assert.equal(agMcpSpec.mcpServers.spot.type, 'stdio');
    assert.equal(agMcpSpec.mcpServers.spot.command, 'node');
    assert.equal(agMcpSpec.mcpServers.spot.args[0], '${PLUGIN_ROOT}/server/index.mjs');
    const agMcp = JSON.parse(fs.readFileSync(path.join(agDir, 'mcp_config.json'), 'utf8'));
    assert.equal(agMcp.mcpServers.spot.args[0], path.join(agDir, 'server', 'index.mjs'));
    assert.ok(fs.existsSync(path.join(agDir, 'server', 'index.mjs')));
    assert.ok(fs.existsSync(path.join(agDir, 'package.json')));
    assert.equal(fs.existsSync(path.join(tmpHome, '.gemini/config/config.json')), false);

    // VS Code writes to user config under tmpHome and NEVER touches repo .vscode/mcp.json
    const repoVscodeAfter = fs.readFileSync(path.join(REPO_ROOT, '.vscode/mcp.json'), 'utf8');
    assert.equal(repoVscodeAfter, repoVscodeBefore);
    const vscodeUserPath = process.platform === 'darwin'
      ? path.join(tmpHome, 'Library', 'Application Support', 'Code', 'User', 'mcp.json')
      : process.platform === 'win32'
        ? path.join(tmpHome, 'AppData', 'Roaming', 'Code', 'User', 'mcp.json')
        : path.join(tmpHome, '.config', 'Code', 'User', 'mcp.json');
    assert.ok(fs.existsSync(vscodeUserPath));
    assert.equal(parseArgs([]).homeDirOverridden, false);
    assert.equal(parseArgs(['--home-dir', tmpHome]).homeDirOverridden, true);
    assert.equal(parseArgs([`--config-dir=${tmpHome}`]).homeDirOverridden, true);
    const prevAppData = process.env.APPDATA;
    try {
      process.env.APPDATA = path.join(tmpHome, 'HostRealAppData');
      assert.equal(
        getPlatformConfigPath('vscode', tmpHome, 'win32', true),
        path.join(tmpHome, 'AppData', 'Roaming', 'Code', 'User', 'mcp.json')
      );
      assert.equal(
        getPlatformConfigPath('vscode', tmpHome, 'win32', false),
        path.join(tmpHome, 'HostRealAppData', 'Code', 'User', 'mcp.json')
      );
    } finally {
      if (prevAppData === undefined) delete process.env.APPDATA;
      else process.env.APPDATA = prevAppData;
    }
    const vscodeUserCfg = JSON.parse(fs.readFileSync(vscodeUserPath, 'utf8'));
    assert.ok(vscodeUserCfg.servers['btcturk-mcp']);

    const codexToml = fs.readFileSync(path.join(tmpHome, '.codex/config.toml'), 'utf8');
    assert.match(codexToml, /\[mcp_servers\.btcturk-mcp\]/);

    const zedSettings = JSON.parse(fs.readFileSync(path.join(tmpHome, '.config/zed/settings.json'), 'utf8'));
    assert.ok(zedSettings.context_servers['btcturk-mcp']);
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

  const cliVersion = execFileSync(process.execPath, [path.join(REPO_ROOT, 'bin', 'btcturk-mcp.mjs'), '--version'], {
    encoding: 'utf8'
  }).trim();
  assert.equal(cliVersion, `btcturk-mcp ${pkgVersion}`);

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
    assert.ok(updatedZed.context_servers['btcturk-mcp']);

    // M17: Quoted Codex TOML sections + orphan .env + preserved comments on subsequent sections
    const codexPath = path.join(tmpHome, '.codex/config.toml');
    fs.mkdirSync(path.dirname(codexPath), { recursive: true });
    fs.writeFileSync(
      codexPath,
      [
        '[mcp_servers."btcturk-mcp"]',
        'command = "node"',
        'args = ["/old/path"]',
        '',
        '[mcp_servers."btcturk-mcp".env]',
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
    assert.equal(updatedToml.includes('"btcturk-mcp"'), false);
    assert.equal(updatedToml.includes('OLD_VAR'), false);
    assert.match(updatedToml, /# Keep this comment for another server\r?\n\[mcp_servers\.other\]/);
    assert.match(updatedToml, /\[mcp_servers\.btcturk-mcp\]/);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('Installer supports --api-secret-stdin and BTCTURK_API_SECRET env, warns on deprecated --api-secret, quotes paths with spaces, and guards symlinks/modes', () => {
  assert.equal(shellQuote('/opt/btcturk-global/server/index.mjs'), '/opt/btcturk-global/server/index.mjs');
  assert.equal(shellQuote('/tmp/folder with spaces/index.mjs'), "'/tmp/folder with spaces/index.mjs'");
  assert.equal(shellQuote("/tmp/it's a dir/index.mjs"), "'/tmp/it'\\''s a dir/index.mjs'");
  assert.equal(shellQuote('/tmp/$(whoami);evil/index.mjs'), "'/tmp/$(whoami);evil/index.mjs'");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'btcturk-inst-sec-'));
  const installer = path.join(REPO_ROOT, 'bin', 'install.mjs');

  try {
    // 1. --api-secret-stdin reads secret from piped non-TTY stdin with no ps/argv warning
    const stdinCredsPath = path.join(tmpDir, 'dir with spaces', 'stdin-creds.json');
    const stdinRun = spawnSync(
      process.execPath,
      [
        installer,
        '--target',
        'claude-code',
        '--configure',
        '--no-keychain',
        '--api-key',
        'pk_from_stdin_1234',
        '--api-secret-stdin',
        '--credentials-file',
        stdinCredsPath
      ],
      {
        input: 'c3RkaW5fc2VjcmV0X3ZhbHVl\n',
        encoding: 'utf8',
        env: { ...process.env, BTCTURK_DISABLE_KEYCHAIN: 'true', BTCTURK_API_SECRET: '' }
      }
    );
    assert.equal(stdinRun.status, 0, stdinRun.stderr);
    assert.equal(stdinRun.stderr.includes('Security warning'), false);
    const savedStdin = JSON.parse(fs.readFileSync(stdinCredsPath, 'utf8'));
    assert.equal(savedStdin.platforms?.global?.apiKey, 'pk_from_stdin_1234');
    assert.equal(savedStdin.platforms?.global?.apiSecret, 'c3RkaW5fc2VjcmV0X3ZhbHVl');

    // Configuring --platform kripto onto the same credentials file preserves platforms.global
    const kriptoRun = spawnSync(
      process.execPath,
      [
        installer,
        '--target',
        'print-config',
        '--configure',
        '--platform',
        'kripto',
        '--no-keychain',
        '--api-key',
        'pk_kripto_1234',
        '--api-secret-stdin',
        '--credentials-file',
        stdinCredsPath
      ],
      {
        input: 'a3JpcHRvX3NlY3JldF92YWx1ZQ==\n',
        encoding: 'utf8',
        env: { ...process.env, BTCTURK_DISABLE_KEYCHAIN: 'true', BTCTURK_KRIPTO_API_SECRET: '' }
      }
    );
    assert.equal(kriptoRun.status, 0, kriptoRun.stderr);
    const savedDual = JSON.parse(fs.readFileSync(stdinCredsPath, 'utf8'));
    assert.equal(savedDual.platforms?.global?.apiKey, 'pk_from_stdin_1234');
    assert.equal(savedDual.platforms?.kripto?.apiKey, 'pk_kripto_1234');
    assert.equal(savedDual.platforms?.kripto?.apiSecret, 'a3JpcHRvX3NlY3JldF92YWx1ZQ==');

    // Printed claude-code snippet shell-quotes the credentials path containing spaces
    assert.ok(
      stdinRun.stdout.includes(`-e BTCTURK_CREDENTIALS_FILE=${shellQuote(stdinCredsPath)}`),
      `Expected quoted credentials path in stdout:\n${stdinRun.stdout}`
    );

    // 2. Copy minimal repo tree into a directory with spaces to verify --plugin-dir and SERVER_ENTRY quoting
    const spacedRepoRaw = path.join(tmpDir, 'plugin dir with spaces');
    fs.mkdirSync(path.join(spacedRepoRaw, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(spacedRepoRaw, 'server'), { recursive: true });
    const spacedRepo = fs.realpathSync(spacedRepoRaw);
    fs.copyFileSync(path.join(REPO_ROOT, 'package.json'), path.join(spacedRepo, 'package.json'));
    fs.copyFileSync(path.join(REPO_ROOT, 'bin', 'install.mjs'), path.join(spacedRepo, 'bin', 'install.mjs'));
    fs.copyFileSync(path.join(REPO_ROOT, 'server', 'config.mjs'), path.join(spacedRepo, 'server', 'config.mjs'));
    fs.copyFileSync(path.join(REPO_ROOT, 'server', 'keychain.mjs'), path.join(spacedRepo, 'server', 'keychain.mjs'));

    const printSpaced = execFileSync(process.execPath, [path.join(spacedRepo, 'bin', 'install.mjs'), '--target', 'print-config'], {
      encoding: 'utf8'
    });
    assert.ok(printSpaced.includes(`claude --plugin-dir ${shellQuote(spacedRepo)}`));

    const ccSpaced = execFileSync(process.execPath, [path.join(spacedRepo, 'bin', 'install.mjs'), '--target', 'claude-code'], {
      encoding: 'utf8'
    });
    assert.ok(ccSpaced.includes(`-- node ${shellQuote(path.join(spacedRepo, 'server', 'index.mjs'))}`));
    assert.ok(ccSpaced.includes(`claude --plugin-dir ${shellQuote(spacedRepo)}`));

    // 3. BTCTURK_API_SECRET env support during --configure (non-interactive, no argv secret)
    const envCredsPath = path.join(tmpDir, 'env-creds.json');
    const envRun = spawnSync(
      process.execPath,
      [installer, '--target', 'print-config', '--configure', '--no-keychain', '--api-key', 'pk_from_env_5678', '--credentials-file', envCredsPath],
      {
        encoding: 'utf8',
        env: { ...process.env, BTCTURK_DISABLE_KEYCHAIN: 'true', BTCTURK_API_SECRET: 'ZW52X3NlY3JldF92YWx1ZQ==' }
      }
    );
    assert.equal(envRun.status, 0, envRun.stderr);
    assert.equal(envRun.stderr.includes('Security warning'), false);
    const savedEnv = JSON.parse(fs.readFileSync(envCredsPath, 'utf8'));
    assert.equal(savedEnv.platforms?.global?.apiSecret, 'ZW52X3NlY3JldF92YWx1ZQ==');

    // 4. Deprecated --api-secret CLI flag prints a stderr security warning
    const argvCredsPath = path.join(tmpDir, 'argv-creds.json');
    const argvRun = spawnSync(
      process.execPath,
      [
        installer,
        '--target',
        'print-config',
        '--no-keychain',
        '--api-key',
        'pk_argv_9999',
        '--api-secret',
        'YXJndl9zZWNyZXRfdmFsdWU=',
        '--credentials-file',
        argvCredsPath
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, BTCTURK_DISABLE_KEYCHAIN: 'true' }
      }
    );
    assert.equal(argvRun.status, 0);
    assert.match(argvRun.stderr, /Security warning:.*--api-secret/i);

    // 5. Symlink refusal and mode preservation in atomicWriteWithBackup / installer targets
    const victim = path.join(tmpDir, 'victim-config.json');
    fs.writeFileSync(victim, '{"keep":true}\n', { mode: 0o600 });
    const symlinkClaude = path.join(tmpDir, '.claude.json');
    fs.symlinkSync(victim, symlinkClaude);

    const symRun = spawnSync(
      process.execPath,
      [installer, '--target', 'claude-code', '--write-claude-json', '--home-dir', tmpDir],
      { encoding: 'utf8' }
    );
    assert.notEqual(symRun.status, 0);
    assert.match(symRun.stderr, /symbolic link/i);
    assert.equal(fs.readFileSync(victim, 'utf8'), '{"keep":true}\n');

    fs.unlinkSync(symlinkClaude);
    execFileSync(process.execPath, [installer, '--target', 'claude-code', '--write-claude-json', '--home-dir', tmpDir], {
      encoding: 'utf8'
    });
    if (process.platform === 'darwin' || process.platform === 'linux') {
      assert.equal(fs.statSync(symlinkClaude).mode & 0o777, 0o600, 'New .claude.json must default to 0600');

      const customModeFile = path.join(tmpDir, 'custom-mode.json');
      fs.writeFileSync(customModeFile, '{"a":1}\n', { mode: 0o640 });
      fs.chmodSync(customModeFile, 0o640);
      atomicWriteWithBackup(customModeFile, '{"a":2}\n');
      assert.equal(fs.statSync(customModeFile).mode & 0o777, 0o640, 'Existing file mode 0640 must be preserved');
      assert.equal(fs.statSync(`${customModeFile}.bak`).mode & 0o777, 0o640, 'Backup file mode 0640 must match');
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('GitHub Actions workflows, compose.yaml, Dockerfile, and SECURITY.md enforce supply-chain and container hardening', () => {
  const workflowsDir = path.join(REPO_ROOT, '.github', 'workflows');
  if (fs.existsSync(path.join(REPO_ROOT, '.git'))) {
    assert.ok(fs.existsSync(workflowsDir), '.github/workflows must exist in git checkouts');
  }
  if (fs.existsSync(workflowsDir)) {
    for (const wfRel of ['.github/workflows/ci.yml', '.github/workflows/release.yml']) {
      const wf = fs.readFileSync(path.join(REPO_ROOT, wfRel), 'utf8');
      assert.match(wf, /^permissions:\r?\n\s+contents:\s*read/m, `${wfRel} must set top-level permissions: contents: read`);

      // Every uses: reference must be pinned to a full 40-char commit SHA
      const usesMatches = [...wf.matchAll(/^\s*-\s*uses:\s*([^\s#]+)/gm)];
      assert.ok(usesMatches.length > 0, `${wfRel} must contain actions`);
      for (const m of usesMatches) {
        assert.match(m[1], /^[^@]+@[0-9a-f]{40}$/, `Unpinned GitHub Action in ${wfRel}: ${m[1]}`);
      }

      // Every actions/checkout step must set persist-credentials: false
      const checkoutBlocks = wf.split(/^\s*-\s*uses:\s*actions\/checkout@/m).slice(1);
      assert.ok(checkoutBlocks.length > 0, `${wfRel} must contain actions/checkout`);
      for (const block of checkoutBlocks) {
        const nextStepBoundary = block.split(/^\s*-\s+(?:uses|run|name):/m)[0];
        assert.match(
          nextStepBoundary,
          /with:\s*\r?\n\s+persist-credentials:\s*false/,
          `actions/checkout in ${wfRel} must set persist-credentials: false`
        );
      }
    }
  }

  const gitattributes = fs.readFileSync(path.join(REPO_ROOT, '.gitattributes'), 'utf8');
  assert.match(gitattributes, /^\*\s+text=auto\s+eol=lf\r?$/m);
  assert.match(gitattributes, /^\*\.png\s+binary\r?$/m);
  assert.match(gitattributes, /^\*\.mcpb\s+binary\r?$/m);

  const compose = fs.readFileSync(path.join(REPO_ROOT, 'compose.yaml'), 'utf8');
  assert.match(compose, /read_only:\s*true/);
  assert.match(compose, /cap_drop:\s*\r?\n\s*-\s*ALL/);
  assert.match(compose, /no-new-privileges:true/);
  assert.match(compose, /pids_limit:\s*64/);
  assert.match(compose, /mem_limit:\s*256m/);
  assert.match(compose, /\/tmp:rw,noexec,nosuid/);

  const dockerfile = fs.readFileSync(path.join(REPO_ROOT, 'Dockerfile'), 'utf8');
  assert.equal(dockerfile.includes('--chown=node:node'), false, 'Dockerfile should keep /app root-owned and immutable');
  assert.match(dockerfile, /^USER node\r?$/m);

  const secPolicy = fs.readFileSync(path.join(REPO_ROOT, 'SECURITY.md'), 'utf8');
  assert.match(secPolicy, /redirect:\s*'error'/);
  assert.match(secPolicy, /persist-credentials:\s*false/);
  assert.match(secPolicy, /BTCTURK_ALLOW_INSECURE_URLS/);
  assert.match(secPolicy, /inputSchema/);
});
