#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { getDefaultCredentialsPath, maskApiKey, parseMaxOrderNotional, saveCredentials } from '../server/config.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const SERVER_ENTRY = path.join(REPO_ROOT, 'server', 'index.mjs');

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

function parseArgs(argv) {
  const opts = {
    target: 'print-config',
    dryRun: false,
    configure: false,
    writeClaudeJson: false,
    useKeychain: true,
    help: false,
    homeDir: os.homedir(),
    credentialsFile: '',
    apiKey: '',
    apiSecret: '',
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
    else if (arg === '--target' && argv[i + 1]) opts.target = argv[++i];
    else if (arg.startsWith('--target=')) opts.target = arg.slice('--target='.length);
    else if (arg === '--home-dir' && argv[i + 1]) opts.homeDir = path.resolve(argv[++i]);
    else if (arg === '--config-dir' && argv[i + 1]) opts.homeDir = path.resolve(argv[++i]);
    else if (arg === '--credentials-file' && argv[i + 1]) opts.credentialsFile = path.resolve(argv[++i]);
    else if (arg === '--api-key' && argv[i + 1]) opts.apiKey = argv[++i];
    else if (arg === '--api-secret' && argv[i + 1]) opts.apiSecret = argv[++i];
    else if (arg === '--allow-trading' && argv[i + 1]) opts.allowTrading = argv[++i] !== 'false' && argv[i] !== '0';
    else if (arg === '--allow-withdrawals' && argv[i + 1]) opts.allowWithdrawals = argv[++i] === 'true' || argv[i] === '1';
    else if (arg === '--max-order-notional' && argv[i + 1]) opts.maxOrderNotional = argv[++i];
  }
  return opts;
}

function getPlatformConfigPath(target, homeDir, platform = process.platform) {
  switch (target) {
    case 'claude-desktop':
      if (platform === 'darwin') return path.join(homeDir, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
      if (platform === 'win32') return path.join(process.env.APPDATA || path.join(homeDir, 'AppData', 'Roaming'), 'Claude', 'claude_desktop_config.json');
      return path.join(homeDir, '.config', 'Claude', 'claude_desktop_config.json');
    case 'claude-code':
      return path.join(homeDir, '.claude.json');
    case 'cursor':
      return path.join(homeDir, '.cursor', 'mcp.json');
    case 'vscode':
      if (platform === 'darwin') return path.join(homeDir, 'Library', 'Application Support', 'Code', 'User', 'mcp.json');
      if (platform === 'win32') return path.join(process.env.APPDATA || path.join(homeDir, 'AppData', 'Roaming'), 'Code', 'User', 'mcp.json');
      return path.join(homeDir, '.config', 'Code', 'User', 'mcp.json');
    case 'gemini':
      return path.join(homeDir, '.gemini', 'settings.json');
    case 'antigravity':
      return path.join(homeDir, '.gemini', 'config', 'plugins', 'btcturk-global');
    case 'codex':
      return path.join(homeDir, '.codex', 'config.toml');
    case 'windsurf':
      return path.join(homeDir, '.codeium', 'windsurf', 'mcp_config.json');
    case 'cline':
      if (platform === 'darwin') {
        return path.join(homeDir, 'Library', 'Application Support', 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev', 'settings', 'cline_mcp_settings.json');
      }
      if (platform === 'win32') {
        return path.join(process.env.APPDATA || path.join(homeDir, 'AppData', 'Roaming'), 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev', 'settings', 'cline_mcp_settings.json');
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

function atomicWriteWithBackup(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  if (fs.existsSync(filePath)) {
    fs.copyFileSync(filePath, `${filePath}.bak`);
  }
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.tmp-${process.pid}-${Date.now()}`);
  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

function mergeJsonFile(filePath, mutator, dryRun) {
  let existing = {};
  try {
    if (fs.existsSync(filePath)) {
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
  return /^mcp_servers\.(?:"btcturk-global"|btcturk-global)(?:\.env)?$/.test(normalized);
}

function upsertCodexToml(filePath, entry, dryRun) {
  let raw = '';
  try {
    raw = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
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
    '[mcp_servers.btcturk-global]',
    `command = ${JSON.stringify(entry.command)}`,
    `args = [${entry.args.map((a) => JSON.stringify(a)).join(', ')}]`
  ];
  if (entry.env && Object.keys(entry.env).length > 0) {
    blockLines.push('[mcp_servers.btcturk-global.env]');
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
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function installAntigravityPlugin(pluginDir, credentialsFile, dryRun) {
  const localServerEntry = path.join(pluginDir, 'server', 'index.mjs');
  const entry = buildStdioServerEntry(credentialsFile, localServerEntry);
  const mcpConfig = `${JSON.stringify({ mcpServers: { 'btcturk-global': entry } }, null, 2)}\n`;
  if (!dryRun) {
    fs.mkdirSync(pluginDir, { recursive: true });
    for (const fileName of ['plugin.json', 'package.json', 'README.md']) {
      const src = path.join(REPO_ROOT, fileName);
      if (fs.existsSync(src)) {
        fs.copyFileSync(src, path.join(pluginDir, fileName));
      }
    }
    for (const dirName of ['server', 'skills', 'rules', 'agents', 'assets']) {
      const srcDir = path.join(REPO_ROOT, dirName);
      if (fs.existsSync(srcDir)) {
        copyDirRecursive(srcDir, path.join(pluginDir, dirName));
      }
    }
    fs.writeFileSync(path.join(pluginDir, 'mcp_config.json'), mcpConfig, 'utf8');
  }
  return { filePath: path.join(pluginDir, 'mcp_config.json'), content: mcpConfig };
}

async function promptForCredentials(opts) {
  let apiKey = opts.apiKey;
  let apiSecret = opts.apiSecret;
  let allowTrading = opts.allowTrading ?? true;
  let allowWithdrawals = opts.allowWithdrawals ?? false;
  let maxOrderNotional = opts.maxOrderNotional;

  if (!apiKey || !apiSecret) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      process.stdout.write('\nCreate an API key at: https://global.btcturk.com/account/api-access\n');
      if (!apiKey) {
        apiKey = (await rl.question('BtcTurk Global API Public Key (X-PCK): ')).trim();
      }
      if (!apiSecret) {
        apiSecret = (await rl.question('BtcTurk Global API Secret (Base64): ')).trim();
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

  return { apiKey, apiSecret, allowTrading, allowWithdrawals, maxOrderNotional };
}

function printHelp() {
  process.stdout.write(
    [
      'BtcTurk Global Universal Installer',
      '',
      'Usage:',
      '  node ./bin/install.mjs --target <platform> [options]',
      '',
      `Supported targets:\n  ${SUPPORTED_TARGETS.join(', ')}`,
      '',
      'Options:',
      '  --configure                    Save API key/secret (OS keychain preferred, 0600 JSON fallback)',
      '  --no-keychain                  Store API secret in 0600 credentials JSON instead of OS keychain',
      '  --api-key <key>                Provide public API key non-interactively',
      '  --api-secret <secret>          Provide Base64 API secret non-interactively',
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

  if (!SUPPORTED_TARGETS.includes(opts.target)) {
    process.stderr.write(`Unknown target "${opts.target}". Supported: ${SUPPORTED_TARGETS.join(', ')}\n`);
    process.exitCode = 1;
    return;
  }

  const credentialsFile = opts.credentialsFile || getDefaultCredentialsPath(opts.homeDir);

  if (opts.configure || opts.apiKey || opts.apiSecret) {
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
        'btcturk-global': entry
      }
    };
    process.stdout.write('# Standard MCP Config (Claude Desktop, Claude Code, Cursor, Windsurf, Gemini CLI, Cline)\n');
    process.stdout.write(`${JSON.stringify(snippet, null, 2)}\n\n`);
    process.stdout.write('# VS Code / GitHub Copilot User mcp.json\n');
    process.stdout.write(`${JSON.stringify({ servers: { 'btcturk-global': { type: 'stdio', ...entry } } }, null, 2)}\n\n`);
    process.stdout.write('# Claude Code / Cowork plugin install\n');
    process.stdout.write(`claude --plugin-dir ${REPO_ROOT}\n`);
    return;
  }

  if (opts.target === 'claude-code' && !opts.writeClaudeJson) {
    const envFlags = entry.env
      ? Object.entries(entry.env).map(([k, v]) => `-e ${k}=${v}`).join(' ')
      : '';
    process.stdout.write('# Recommended non-destructive setup for Claude Code / Cowork:\n');
    process.stdout.write(`claude mcp add btcturk-global ${envFlags ? `${envFlags} ` : ''}-- node ${SERVER_ENTRY}\n`);
    process.stdout.write(`# Or load the full plugin directly:\nclaude --plugin-dir ${REPO_ROOT}\n`);
    process.stdout.write('# (Pass --write-claude-json if you explicitly want this script to edit ~/.claude.json directly.)\n');
    return;
  }

  const configPath = getPlatformConfigPath(opts.target, opts.homeDir);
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
          'btcturk-global': { type: 'stdio', ...entry }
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
          'btcturk-global': entry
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
          'btcturk-global': entry
        }
      }),
      opts.dryRun
    );
  }

  if (opts.dryRun) {
    process.stdout.write(`[dry-run] Target "${opts.target}" -> ${result.filePath}\n`);
    process.stdout.write(result.content);
  } else {
    process.stdout.write(`Installed "btcturk-global" for "${opts.target}" at ${result.filePath}\n`);
  }
}

main().catch((err) => {
  process.stderr.write(`Installer error: ${err?.message || err}\n`);
  process.exitCode = 1;
});
