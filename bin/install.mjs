#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  cleanEnvValue,
  getDefaultCredentialsPath,
  maskApiKey,
  normalizePlatform,
  parseMaxOrderNotional,
  saveCredentials
} from '../server/config.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const SERVER_ENTRY = path.join(REPO_ROOT, 'server', 'index.mjs');
const MAX_SECRET_STDIN_BYTES = 8192;

const SUPPORTED_TARGETS = [
  'claude-desktop',
  'claude-code',
  'cursor',
  'vscode',
  'gemini',
  'antigravity',
  'codex',
  'windsurf',
  'cline',
  'zed',
  'print-config'
];

/**
 * Quotes a CLI token for safe copy-paste into POSIX shells when it contains spaces or metacharacters.
 * @param {string} value
 * @returns {string}
 */
export function shellQuote(value) {
  const str = String(value ?? '');
  if (str.length > 0 && /^[A-Za-z0-9_./:@=-]+$/.test(str)) {
    return str;
  }
  return `'${str.replace(/'/g, "'\\''")}'`;
}

function parseBoolFlag(raw, defaultValue) {
  const lower = String(raw ?? '').trim().toLowerCase();
  if (lower === 'true' || lower === '1' || lower === 'yes') return true;
  if (lower === 'false' || lower === '0' || lower === 'no') return false;
  return defaultValue;
}

export function parseArgs(argv) {
  const opts = {
    target: 'print-config',
    platform: 'global',
    platformExplicit: false,
    defaultPlatform: undefined,
    dryRun: false,
    configure: false,
    writeClaudeJson: false,
    useKeychain: true,
    help: false,
    homeDir: os.homedir(),
    homeDirOverridden: false,
    credentialsFile: '',
    apiKey: '',
    apiSecret: '',
    apiSecretStdin: false,
    usedDeprecatedApiSecretArg: false,
    allowTrading: undefined,
    allowWithdrawals: undefined,
    maxOrderNotional: ''
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--configure') opts.configure = true;
    else if (arg === '--write-claude-json') opts.writeClaudeJson = true;
    else if (arg === '--no-keychain') opts.useKeychain = false;
    else if (arg === '--api-secret-stdin') opts.apiSecretStdin = true;
    else if (arg === '--target' && argv[i + 1]) opts.target = argv[++i];
    else if (arg.startsWith('--target=')) opts.target = arg.slice('--target='.length);
    else if (arg === '--platform' && argv[i + 1]) {
      opts.platform = argv[++i];
      opts.platformExplicit = true;
    } else if (arg.startsWith('--platform=')) {
      opts.platform = arg.slice('--platform='.length);
      opts.platformExplicit = true;
    } else if (arg === '--default-platform' && argv[i + 1]) {
      opts.defaultPlatform = argv[++i];
    } else if (arg.startsWith('--default-platform=')) {
      opts.defaultPlatform = arg.slice('--default-platform='.length);
    }
    else if (arg === '--home-dir' && argv[i + 1]) {
      opts.homeDir = path.resolve(argv[++i]);
      opts.homeDirOverridden = true;
    } else if (arg.startsWith('--home-dir=')) {
      opts.homeDir = path.resolve(arg.slice('--home-dir='.length));
      opts.homeDirOverridden = true;
    } else if (arg === '--config-dir' && argv[i + 1]) {
      opts.homeDir = path.resolve(argv[++i]);
      opts.homeDirOverridden = true;
    } else if (arg.startsWith('--config-dir=')) {
      opts.homeDir = path.resolve(arg.slice('--config-dir='.length));
      opts.homeDirOverridden = true;
    }
    else if (arg === '--credentials-file' && argv[i + 1]) opts.credentialsFile = path.resolve(argv[++i]);
    else if (arg.startsWith('--credentials-file=')) opts.credentialsFile = path.resolve(arg.slice('--credentials-file='.length));
    else if (arg === '--api-key' && argv[i + 1]) opts.apiKey = argv[++i];
    else if (arg.startsWith('--api-key=')) opts.apiKey = arg.slice('--api-key='.length);
    else if (arg === '--api-secret' && argv[i + 1]) {
      opts.apiSecret = argv[++i];
      opts.usedDeprecatedApiSecretArg = true;
    } else if (arg.startsWith('--api-secret=')) {
      opts.apiSecret = arg.slice('--api-secret='.length);
      opts.usedDeprecatedApiSecretArg = true;
    } else if (arg === '--allow-trading' && argv[i + 1]) {
      opts.allowTrading = parseBoolFlag(argv[++i], false);
    } else if (arg.startsWith('--allow-trading=')) {
      opts.allowTrading = parseBoolFlag(arg.slice('--allow-trading='.length), false);
    } else if (arg === '--allow-withdrawals' && argv[i + 1]) {
      opts.allowWithdrawals = parseBoolFlag(argv[++i], false);
    } else if (arg.startsWith('--allow-withdrawals=')) {
      opts.allowWithdrawals = parseBoolFlag(arg.slice('--allow-withdrawals='.length), false);
    } else if (arg === '--max-order-notional' && argv[i + 1]) {
      opts.maxOrderNotional = argv[++i];
    } else if (arg.startsWith('--max-order-notional=')) {
      opts.maxOrderNotional = arg.slice('--max-order-notional='.length);
    }
  }
  return opts;
}

export function getPlatformConfigPath(target, homeDir, platform = process.platform, homeDirOverridden = false) {
  const winAppData = (homeDirOverridden ? '' : process.env.APPDATA) || path.join(homeDir, 'AppData', 'Roaming');
  switch (target) {
    case 'claude-desktop':
      if (platform === 'darwin') return path.join(homeDir, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
      if (platform === 'win32') return path.join(winAppData, 'Claude', 'claude_desktop_config.json');
      return path.join(homeDir, '.config', 'Claude', 'claude_desktop_config.json');
    case 'claude-code':
      return path.join(homeDir, '.claude.json');
    case 'cursor':
      return path.join(homeDir, '.cursor', 'mcp.json');
    case 'vscode':
      if (platform === 'darwin') return path.join(homeDir, 'Library', 'Application Support', 'Code', 'User', 'mcp.json');
      if (platform === 'win32') return path.join(winAppData, 'Code', 'User', 'mcp.json');
      return path.join(homeDir, '.config', 'Code', 'User', 'mcp.json');
    case 'gemini':
      return path.join(homeDir, '.gemini', 'settings.json');
    case 'antigravity':
      return path.join(homeDir, '.gemini', 'config', 'plugins', 'btcturk-mcp');
    case 'codex':
      return path.join(homeDir, '.codex', 'config.toml');
    case 'windsurf':
      return path.join(homeDir, '.codeium', 'windsurf', 'mcp_config.json');
    case 'cline':
      if (platform === 'darwin') {
        return path.join(homeDir, 'Library', 'Application Support', 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev', 'settings', 'cline_mcp_settings.json');
      }
      if (platform === 'win32') {
        return path.join(winAppData, 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev', 'settings', 'cline_mcp_settings.json');
      }
      return path.join(homeDir, '.config', 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev', 'settings', 'cline_mcp_settings.json');
    case 'zed':
      return path.join(homeDir, '.config', 'zed', 'settings.json');
    default:
      return null;
  }
}

function buildStdioServerEntry(credentialsFile, serverEntryPath = SERVER_ENTRY, commandPath = process.execPath) {
  const env = {};
  if (credentialsFile && credentialsFile !== getDefaultCredentialsPath()) {
    env.BTCTURK_CREDENTIALS_FILE = credentialsFile;
  }
  return {
    command: commandPath,
    args: [serverEntryPath],
    ...(Object.keys(env).length > 0 ? { env } : {})
  };
}

/**
 * Strips `//` line comments, `/* ... *\/` block comments, and trailing commas outside
 * JSON strings so user JSONC configs (Zed, VS Code) can be safely parsed and merged.
 * @param {string} text
 * @returns {string}
 */
export function stripJsonComments(text) {
  let out = '';
  let inString = false;
  let escaped = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];

    if (inLineComment) {
      if (ch === '\n' || ch === '\r') {
        inLineComment = false;
        out += ch;
      }
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 1;
      continue;
    }
    out += ch;
  }

  // Remove trailing commas before closing `}` or `]` outside strings.
  let cleaned = '';
  inString = false;
  escaped = false;
  for (let i = 0; i < out.length; i += 1) {
    const ch = out[i];
    if (inString) {
      cleaned += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j])) j += 1;
      if (out[j] === '}' || out[j] === ']') {
        continue;
      }
    }
    cleaned += ch;
  }
  return cleaned;
}

function assertNotSymlink(targetPath) {
  try {
    const st = fs.lstatSync(targetPath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to read or overwrite symbolic link: ${targetPath}`);
    }
    return st;
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

export function atomicWriteWithBackup(filePath, content, defaultMode = 0o600) {
  const existingStat = assertNotSymlink(filePath);
  if (existingStat && !existingStat.isFile()) {
    throw new Error(`Refusing to overwrite non-regular file: ${filePath}`);
  }
  const targetMode = existingStat ? (existingStat.mode & 0o777) || defaultMode : defaultMode;

  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });

  if (existingStat) {
    const bakPath = `${filePath}.bak`;
    const bakStat = assertNotSymlink(bakPath);
    if (bakStat && !bakStat.isFile()) {
      throw new Error(`Refusing to overwrite non-regular backup file: ${bakPath}`);
    }
    const bakTmpPath = path.join(
      dir,
      `.${path.basename(bakPath)}.tmp-${process.pid}-${randomBytes(8).toString('hex')}`
    );
    try {
      const existingData = fs.readFileSync(filePath);
      fs.writeFileSync(bakTmpPath, existingData, { mode: targetMode, flag: 'wx' });
      try {
        fs.chmodSync(bakTmpPath, targetMode);
      } catch {}
      assertNotSymlink(bakPath);
      fs.renameSync(bakTmpPath, bakPath);
    } catch (err) {
      try {
        if (fs.existsSync(bakTmpPath)) fs.unlinkSync(bakTmpPath);
      } catch {}
      throw err;
    }
  }

  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.tmp-${process.pid}-${randomBytes(8).toString('hex')}`
  );
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: targetMode, flag: 'wx' });
    try {
      fs.chmodSync(tmpPath, targetMode);
    } catch {}
    assertNotSymlink(filePath);
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

function mergeJsonFile(filePath, mutator, dryRun) {
  const existingStat = assertNotSymlink(filePath);
  let existing = {};
  try {
    if (existingStat) {
      const raw = stripJsonComments(fs.readFileSync(filePath, 'utf8')).trim();
      if (raw) {
        existing = JSON.parse(raw);
      }
    }
  } catch (err) {
    if (!dryRun) {
      throw new Error(
        `Failed to parse existing config at ${filePath} (${err?.message || err}). Edit it manually or fix syntax before retrying.`
      );
    }
  }
  const updated = mutator(existing);
  const formatted = `${JSON.stringify(updated, null, 2)}\n`;
  if (!dryRun) {
    atomicWriteWithBackup(filePath, formatted);
  }
  return { filePath, content: formatted };
}

function isBtcTurkTomlSection(headerBody) {
  const normalized = headerBody.trim();
  return /^mcp_servers\.(?:"btcturk-mcp"|btcturk-mcp|"btcturk-global"|btcturk-global)(?:\.env)?$/.test(normalized);
}

function upsertCodexToml(filePath, entry, dryRun) {
  const existingStat = assertNotSymlink(filePath);
  let raw = '';
  try {
    raw = existingStat ? fs.readFileSync(filePath, 'utf8') : '';
  } catch (err) {
    if (!dryRun) {
      throw err;
    }
  }

  const lines = raw.split(/\r?\n/);
  const kept = [];
  let inTargetSection = false;
  let pendingLeading = [];

  for (const line of lines) {
    const headerMatch = line.match(/^\s*\[([^\]]+)\]\s*(?:#.*)?$/);
    if (headerMatch) {
      if (isBtcTurkTomlSection(headerMatch[1])) {
        inTargetSection = true;
        pendingLeading = [];
        continue;
      }
      if (inTargetSection) {
        kept.push(...pendingLeading);
        pendingLeading = [];
        inTargetSection = false;
      }
      kept.push(line);
      continue;
    }

    if (inTargetSection) {
      if (/^\s*(?:#.*)?$/.test(line)) {
        pendingLeading.push(line);
      } else {
        pendingLeading = [];
      }
      continue;
    }

    kept.push(line);
  }

  const cleanedRaw = kept.join('\n').trimEnd();
  const blockLines = [
    '[mcp_servers.btcturk-mcp]',
    `command = ${JSON.stringify(entry.command)}`,
    `args = [${entry.args.map((a) => JSON.stringify(a)).join(', ')}]`
  ];
  if (entry.env && Object.keys(entry.env).length > 0) {
    blockLines.push('[mcp_servers.btcturk-mcp.env]');
    for (const [k, v] of Object.entries(entry.env)) {
      blockLines.push(`${k} = ${JSON.stringify(v)}`);
    }
  }
  const newBlock = blockLines.join('\n');
  const updated = `${cleanedRaw ? `${cleanedRaw}\n\n` : ''}${newBlock}\n`;
  if (!dryRun) {
    atomicWriteWithBackup(filePath, updated);
  }
  return { filePath, content: updated };
}

function copyDirRecursive(src, dest) {
  assertNotSymlink(dest);
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) {
      continue;
    }
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    assertNotSymlink(destPath);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function installAntigravityPlugin(pluginDir, credentialsFile, dryRun) {
  const localServerEntry = path.join(pluginDir, 'server', 'index.mjs');
  const entry = buildStdioServerEntry(credentialsFile, localServerEntry);
  const mcpConfig = `${JSON.stringify({ mcpServers: { spot: entry } }, null, 2)}\n`;
  const specEntry = {
    type: 'stdio',
    command: 'node',
    args: ['${PLUGIN_ROOT}/server/index.mjs'],
    ...(entry.env ? { env: entry.env } : {})
  };
  const mcpJson = `${JSON.stringify(
    {
      $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
      mcpServers: { spot: specEntry }
    },
    null,
    2
  )}\n`;
  if (!dryRun) {
    assertNotSymlink(pluginDir);
    fs.mkdirSync(pluginDir, { recursive: true });
    for (const fileName of ['plugin.json', 'package.json', 'README.md']) {
      const src = path.join(REPO_ROOT, fileName);
      const dest = path.join(pluginDir, fileName);
      if (fs.existsSync(src)) {
        assertNotSymlink(dest);
        fs.copyFileSync(src, dest);
      }
    }
    for (const dirName of ['server', 'skills', 'rules', 'agents', 'assets']) {
      const srcDir = path.join(REPO_ROOT, dirName);
      if (fs.existsSync(srcDir)) {
        copyDirRecursive(srcDir, path.join(pluginDir, dirName));
      }
    }
    atomicWriteWithBackup(path.join(pluginDir, 'mcp.json'), mcpJson);
    atomicWriteWithBackup(path.join(pluginDir, 'mcp_config.json'), mcpConfig);
  }
  return { filePath: path.join(pluginDir, 'mcp.json'), content: mcpJson };
}

async function readSecretFromStdin(stdin = process.stdin) {
  if (stdin.isTTY) {
    throw new Error(
      '--api-secret-stdin requires piped or redirected non-TTY stdin (or set BTCTURK_API_SECRET in environment).'
    );
  }
  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    totalBytes += buf.length;
    if (totalBytes > MAX_SECRET_STDIN_BYTES) {
      throw new Error(`API secret on stdin exceeds maximum length (${MAX_SECRET_STDIN_BYTES} bytes).`);
    }
    chunks.push(buf);
  }
  const secret = Buffer.concat(chunks).toString('utf8').trim();
  if (!secret) {
    throw new Error('--api-secret-stdin received an empty secret on stdin.');
  }
  return secret;
}

async function promptForCredentials(opts, env = process.env) {
  const targetPlatform = normalizePlatform(opts.platform);
  if (!targetPlatform) {
    throw new Error(`Invalid --platform "${opts.platform}": expected "global" or "kripto".`);
  }
  const normalizedDefaultPlatform = opts.defaultPlatform !== undefined
    ? normalizePlatform(opts.defaultPlatform)
    : undefined;
  if (opts.defaultPlatform !== undefined && !normalizedDefaultPlatform) {
    throw new Error(`Invalid --default-platform "${opts.defaultPlatform}": expected "global" or "kripto".`);
  }

  const isKripto = targetPlatform === 'kripto';
  const envKeyVar = isKripto ? 'BTCTURK_KRIPTO_API_KEY' : 'BTCTURK_API_KEY';
  const envSecretVar = isKripto ? 'BTCTURK_KRIPTO_API_SECRET' : 'BTCTURK_API_SECRET';
  const portalUrl = isKripto
    ? 'https://kripto.btcturk.com/hesap/api-erisimi'
    : 'https://global.btcturk.com/account/api-access';
  const platformTitle = isKripto ? 'BtcTurk Kripto' : 'BtcTurk Global';

  let apiKey = opts.apiKey || cleanEnvValue(env[envKeyVar]);
  let apiSecret = opts.apiSecret;
  if (opts.apiSecretStdin) {
    if (opts.apiSecret) {
      throw new Error('Cannot combine --api-secret and --api-secret-stdin.');
    }
    apiSecret = await readSecretFromStdin();
    if (!apiKey) {
      throw new Error(`--api-key (or ${envKeyVar}) is required when using --api-secret-stdin.`);
    }
  } else if (!apiSecret) {
    apiSecret = cleanEnvValue(env[envSecretVar]);
  }

  let allowTrading = opts.allowTrading ?? true;
  let allowWithdrawals = opts.allowWithdrawals ?? false;
  let maxOrderNotional = opts.maxOrderNotional || cleanEnvValue(env.BTCTURK_MAX_ORDER_NOTIONAL);

  if (!apiKey || !apiSecret) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      process.stdout.write(`\nCreate a ${platformTitle} API key at: ${portalUrl}\n`);
      if (!apiKey) {
        apiKey = (await rl.question(`${platformTitle} API Public Key (X-PCK): `)).trim();
      }
      if (!apiSecret) {
        apiSecret = (await rl.question(`${platformTitle} API Secret (Base64): `)).trim();
      }
      if (opts.allowTrading === undefined) {
        const ans = (await rl.question('Enable live order placement/cancellation? [Y/n]: ')).trim().toLowerCase();
        allowTrading = ans !== 'n' && ans !== 'no';
      }
      if (opts.allowWithdrawals === undefined) {
        const ans = (await rl.question('Enable crypto withdrawals (requires 1h e-mail confirmation)? [y/N]: ')).trim().toLowerCase();
        allowWithdrawals = ans === 'y' || ans === 'yes';
      }
      if (!maxOrderNotional) {
        maxOrderNotional = (await rl.question('Max order notional cap (optional, e.g. 100 or USDT:100,TRY:3500; Enter for none): ')).trim();
      }
    } finally {
      rl.close();
    }
  }

  if (maxOrderNotional) {
    parseMaxOrderNotional(maxOrderNotional);
  }

  return {
    platform: targetPlatform,
    ...(normalizedDefaultPlatform ? { defaultPlatform: normalizedDefaultPlatform } : {}),
    apiKey,
    apiSecret,
    allowTrading,
    allowWithdrawals,
    maxOrderNotional
  };
}

function printHelp() {
  process.stdout.write(
    [
      'BtcTurk MCP Universal Installer (Global & Kripto)',
      '',
      'Usage:',
      '  node ./bin/install.mjs --target <platform> [options]',
      '',
      `Supported targets:\n  ${SUPPORTED_TARGETS.join(', ')}`,
      '',
      'Options:',
      '  --configure                    Save API key/secret (OS keychain preferred, 0600 JSON fallback)',
      '  --platform <global|kripto>     Platform for --configure (default: global)',
      '  --default-platform <plat>      Set defaultPlatform in credentials.json (global or kripto)',
      '  --no-keychain                  Store API secret in 0600 credentials JSON instead of OS keychain',
      '  --api-key <key>                Provide public API key non-interactively',
      '  --api-secret-stdin             Read Base64 API secret from piped non-TTY stdin (recommended over --api-secret)',
      '  --api-secret <secret>          [Deprecated] Provide Base64 API secret via argv (warns: visible in ps/history)',
      '  --allow-trading <true|false>   Enable/disable order mutations (default: true)',
      '  --allow-withdrawals <bool>     Enable/disable withdrawals (default: false)',
      '  --max-order-notional <cap>     Optional per-order notional cap (e.g. 100 or USDT:100,TRY:3500)',
      '  --write-claude-json            Allow --target claude-code to directly merge ~/.claude.json',
      '  --credentials-file <path>      Custom credentials JSON path',
      '  --home-dir <dir>               Override home directory for target configs',
      '  --dry-run                      Show changes without modifying files',
      '  --help                         Show this help message',
      ''
    ].join('\n')
  );
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  if (opts.usedDeprecatedApiSecretArg) {
    process.stderr.write(
      'Security warning: --api-secret exposes your API secret in process listings (ps) and shell history. Prefer --api-secret-stdin or BTCTURK_API_SECRET environment variable.\n'
    );
  }

  if (!SUPPORTED_TARGETS.includes(opts.target)) {
    process.stderr.write(`Unknown target "${opts.target}". Supported: ${SUPPORTED_TARGETS.join(', ')}\n`);
    process.exitCode = 1;
    return;
  }

  const credentialsFile = opts.credentialsFile || getDefaultCredentialsPath(opts.homeDir);

  if (opts.configure || opts.apiKey || opts.apiSecret || opts.apiSecretStdin) {
    const creds = await promptForCredentials(opts);
    if (creds.apiKey && creds.apiSecret) {
      if (opts.dryRun) {
        process.stdout.write(
          `[dry-run] Would save credentials (${opts.useKeychain ? 'OS keychain preferred' : '0600 JSON'}) to ${credentialsFile} for key ${maskApiKey(creds.apiKey)}\n`
        );
      } else {
        const saved = saveCredentials(creds, credentialsFile, { useKeychain: opts.useKeychain });
        process.stdout.write(
          `Saved credentials (secretStorage=${saved.secretStorage}) to ${saved.filePath} for key ${maskApiKey(creds.apiKey)}\n`
        );
        if (saved.warning) {
          process.stderr.write(`Warning: ${saved.warning}\n`);
        }
      }
    }
  }

  const entry = buildStdioServerEntry(credentialsFile);

  if (opts.target === 'print-config') {
    const snippet = {
      mcpServers: {
        'btcturk-mcp': entry
      }
    };
    process.stdout.write('# Standard MCP Config (Claude Desktop, Claude Code, Cursor, Windsurf, Gemini CLI, Cline)\n');
    process.stdout.write(`${JSON.stringify(snippet, null, 2)}\n\n`);
    process.stdout.write('# VS Code / GitHub Copilot User mcp.json\n');
    process.stdout.write(`${JSON.stringify({ servers: { 'btcturk-mcp': { type: 'stdio', ...entry } } }, null, 2)}\n\n`);
    process.stdout.write('# Claude Code / Cowork plugin install\n');
    process.stdout.write(`claude --plugin-dir ${shellQuote(REPO_ROOT)}\n`);
    return;
  }

  if (opts.target === 'claude-code' && !opts.writeClaudeJson) {
    const envFlags = entry.env
      ? Object.entries(entry.env).map(([k, v]) => `-e ${k}=${shellQuote(v)}`).join(' ')
      : '';
    process.stdout.write('# Recommended non-destructive setup for Claude Code / Cowork:\n');
    process.stdout.write(`claude mcp add btcturk-mcp ${envFlags ? `${envFlags} ` : ''}-- node ${shellQuote(SERVER_ENTRY)}\n`);
    process.stdout.write(`# Or load the full plugin directly:\nclaude --plugin-dir ${shellQuote(REPO_ROOT)}\n`);
    process.stdout.write('# (Pass --write-claude-json if you explicitly want this script to edit ~/.claude.json directly.)\n');
    return;
  }

  const configPath = getPlatformConfigPath(opts.target, opts.homeDir, process.platform, opts.homeDirOverridden);
  let result;

  if (opts.target === 'antigravity') {
    result = installAntigravityPlugin(configPath, credentialsFile, opts.dryRun);
  } else if (opts.target === 'codex') {
    result = upsertCodexToml(configPath, entry, opts.dryRun);
  } else if (opts.target === 'vscode') {
    result = mergeJsonFile(
      configPath,
      (curr) => ({
        ...curr,
        servers: {
          ...(curr.servers || {}),
          'btcturk-mcp': { type: 'stdio', ...entry }
        }
      }),
      opts.dryRun
    );
  } else if (opts.target === 'zed') {
    result = mergeJsonFile(
      configPath,
      (curr) => ({
        ...curr,
        context_servers: {
          ...(curr.context_servers || {}),
          'btcturk-mcp': entry
        }
      }),
      opts.dryRun
    );
  } else {
    result = mergeJsonFile(
      configPath,
      (curr) => ({
        ...curr,
        mcpServers: {
          ...(curr.mcpServers || {}),
          'btcturk-mcp': entry
        }
      }),
      opts.dryRun
    );
  }

  if (opts.dryRun) {
    process.stdout.write(`[dry-run] Target "${opts.target}" -> ${result.filePath}\n`);
    process.stdout.write(result.content);
  } else {
    process.stdout.write(`Installed "btcturk-mcp" for "${opts.target}" at ${result.filePath}\n`);
  }
}

let isDirectRun = false;
if (typeof process !== 'undefined' && Array.isArray(process.argv) && process.argv[1]) {
  try {
    const entryUrl = pathToFileURL(fs.realpathSync(process.argv[1])).href;
    isDirectRun = entryUrl === import.meta.url;
  } catch {
    isDirectRun = false;
  }
}

if (isDirectRun) {
  main().catch((err) => {
    let safe = String(err?.message || err || 'unknown error');
    for (const rawSecret of [process.env.BTCTURK_API_SECRET, process.env.BTCTURK_KRIPTO_API_SECRET]) {
      const secret = (rawSecret || '').trim();
      if (secret) {
        safe = safe.split(secret).join('[REDACTED]');
      }
    }
    process.stderr.write(`Installer error: ${safe}\n`);
    process.exitCode = 1;
  });
}
