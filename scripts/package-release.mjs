#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { build as esbuild } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const version = pkg.version;
const workbuddyVersion = readJson(path.join(root, 'plugins/workbuddy/.codebuddy-plugin/plugin.json')).version;
const releaseDir = path.join(root, 'release');
const buildDir = path.join(root, 'build');
const nativeCache = path.join(buildDir, 'native-cache');
const runtimeStage = path.join(buildDir, 'plugin-runtime');
const qoderStage = path.join(buildDir, 'qoder', 'mail-mcp');
const kimiStage = path.join(buildDir, 'kimi', 'mail-mcp');
const workbuddyStage = path.join(buildDir, 'workbuddy', 'mail-mcp-expert');
const workbuddyConnectorStage = path.join(buildDir, 'workbuddy-connector', 'mail-mcp');
const forbiddenNames = new Set(['.DS_Store', 'Thumbs.db', '__MACOSX', '.git', '.svn', '.env']);
const keyringPlatforms = [
  '@napi-rs/keyring-win32-x64-msvc',
  '@napi-rs/keyring-win32-arm64-msvc',
  '@napi-rs/keyring-darwin-x64',
  '@napi-rs/keyring-darwin-arm64',
  '@napi-rs/keyring-linux-x64-gnu',
  '@napi-rs/keyring-linux-arm64-gnu',
];

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function rmrf(target) {
  fs.rmSync(target, { recursive: true, force: true });
}

function copyFile(src, dest) {
  ensureDir(path.dirname(dest));
  fs.copyFileSync(src, dest);
}

function walkFiles(dir, base = dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    const rel = path.relative(base, abs).split(path.sep).join('/');
    if (entry.isDirectory()) out.push(...walkFiles(abs, base));
    else if (entry.isFile()) out.push(rel);
  }
  return out.sort();
}

function copyTree(src, dest, options = {}) {
  const files = walkFiles(src);
  for (const rel of files) {
    if (options.filter && !options.filter(rel)) continue;
    copyFile(path.join(src, rel), path.join(dest, rel));
  }
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function runNpm(args, options = {}) {
  const npmCli = process.env.npm_execpath;
  const cwd = options.cwd ?? root;
  const env = { ...process.env };
  const capture = options.capture === true;
  let result;
  if (npmCli && fs.existsSync(npmCli) && npmCli.endsWith('.js')) {
    result = spawnSync(process.execPath, [npmCli, ...args], {
      cwd,
      env,
      encoding: 'utf8',
      stdio: capture ? 'pipe' : 'inherit',
    });
  } else {
    const cmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    result = spawnSync(cmd, args, {
      cwd,
      env,
      encoding: 'utf8',
      shell: process.platform === 'win32',
      stdio: capture ? 'pipe' : 'inherit',
    });
  }
  if (result.status !== 0) {
    const detail = capture ? `\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}` : '';
    throw new Error(`npm ${args.join(' ')} failed with exit code ${String(result.status)}${detail}`);
  }
  return result;
}

function parsePax(data) {
  const text = data.toString('utf8');
  const result = {};
  let offset = 0;
  while (offset < text.length) {
    const space = text.indexOf(' ', offset);
    if (space === -1) break;
    const length = Number.parseInt(text.slice(offset, space), 10);
    if (!Number.isFinite(length) || length <= 0) break;
    const record = text.slice(space + 1, offset + length).replace(/\n$/, '');
    const eq = record.indexOf('=');
    if (eq > 0) result[record.slice(0, eq)] = record.slice(eq + 1);
    offset += length;
  }
  return result;
}

function readTarEntries(tgzBuffer) {
  const tar = zlib.gunzipSync(tgzBuffer);
  const entries = [];
  let offset = 0;
  let pendingPath = null;
  let pendingPax = null;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const rawName = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const sizeText = header.subarray(124, 136).toString('ascii').replace(/\0/g, '').trim();
    const size = sizeText ? Number.parseInt(sizeText, 8) : 0;
    const type = String.fromCharCode(header[156] || 48);
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
    const name = pendingPax?.path ?? (prefix ? `${prefix}/${rawName}` : rawName);
    const dataStart = offset + 512;
    const data = tar.subarray(dataStart, dataStart + size);
    offset = dataStart + Math.ceil(size / 512) * 512;
    if (type === 'x') {
      pendingPax = parsePax(data);
      continue;
    }
    if (type === 'g') continue;
    if (type === 'L') {
      pendingPath = data.toString('utf8').replace(/\0+$/, '');
      continue;
    }
    if (type === '0' || type === '\0') {
      entries.push({ name: pendingPath ?? name, data: Buffer.from(data) });
    }
    pendingPath = null;
    pendingPax = null;
  }
  return entries;
}

function extractTarGz(tgzPath, destDir, options = {}) {
  rmrf(destDir);
  ensureDir(destDir);
  const entries = readTarEntries(fs.readFileSync(tgzPath));
  for (const entry of entries) {
    let name = entry.name.replace(/\\/g, '/');
    if (options.stripFirst) {
      const slash = name.indexOf('/');
      if (slash === -1) continue;
      name = name.slice(slash + 1);
    }
    if (!name || name.endsWith('/')) continue;
    const parts = name.split('/');
    assert(!name.startsWith('/') && !parts.includes('..') && !parts.includes(''), `Unsafe tar path: ${entry.name}`);
    const dest = path.resolve(destDir, name);
    assert(dest.startsWith(destDir + path.sep), `Tar path escapes destination: ${entry.name}`);
    ensureDir(path.dirname(dest));
    fs.writeFileSync(dest, entry.data);
  }
}

function parsePngSize(file) {
  const buffer = fs.readFileSync(file);
  assert(buffer.length >= 24 && buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])), `Not a PNG: ${file}`);
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20), bytes: buffer.length };
}

function validateManifests() {
  const qoder = readJson(path.join(root, 'plugins/qoder/.qoder-plugin/plugin.json'));
  assert(qoder.name === 'mail-mcp', 'Qoder plugin name must be mail-mcp');
  assert(qoder.version === version, `Qoder plugin version ${qoder.version} != ${version}`);
  assert(typeof qoder.description === 'string' && qoder.description.length > 0, 'Qoder description missing');
  assert(qoder.mcpServers === undefined, 'Qoder plugin should rely on root .mcp.json discovery');
  const qoderMcp = readJson(path.join(root, 'plugins/qoder/.mcp.json'));
  const qoderServer = qoderMcp.mcpServers?.['mail-mcp'];
  assert(qoderServer?.command === '${QODER_NODE_RUNTIME}', 'Qoder MCP command must use ${QODER_NODE_RUNTIME}');
  assert(qoderServer?.args?.[0] === '${QODER_PLUGIN_ROOT}/dist/index.js' && qoderServer?.args?.[1] === 'mcp', 'Qoder MCP args mismatch');

  const kimi = readJson(path.join(root, 'plugins/kimi/kimi.plugin.json'));
  assert(kimi.name === 'mail-mcp', 'Kimi plugin name must be mail-mcp');
  assert(kimi.version === version, `Kimi plugin version ${kimi.version} != ${version}`);
  assert(kimi.skills === './skills/', 'Kimi skills must point to ./skills/');
  assert(kimi.sessionStart?.skill === 'mail-mcp', 'Kimi sessionStart skill must be mail-mcp');
  const kimiServer = kimi.mcpServers?.['mail-mcp'];
  assert(kimiServer?.command === 'node' && kimiServer?.args?.[0] === './dist/index.js' && kimiServer?.args?.[1] === 'mcp', 'Kimi MCP server mismatch');
  assert(kimiServer?.cwd === './', 'Kimi MCP cwd must be ./');
  const marketplace = readJson(path.join(root, 'plugins/kimi/marketplace.json'));
  assert(marketplace.version === '2' && marketplace.plugins?.[0]?.id === 'mail-mcp' && marketplace.plugins?.[0]?.source === './mail-mcp', 'Kimi marketplace.json mismatch');

  const skill = fs.readFileSync(path.join(root, 'plugins/shared/mail-mcp/SKILL.md'), 'utf8');
  assert(/^---\r?\n[\s\S]*?name:\s*mail-mcp[\s\S]*?---/.test(skill), 'Shared SKILL.md frontmatter name mismatch');

  const wb = readJson(path.join(root, 'plugins/workbuddy/.codebuddy-plugin/plugin.json'));
  assert(wb.name === 'mail-mcp-expert' && wb.plugin === wb.name, 'WorkBuddy name/plugin mismatch');
  assert(/^\d+\.\d+\.\d+$/.test(wb.version), `WorkBuddy version must be semver (got ${wb.version})`);
  assert(wb.version === workbuddyVersion, `WorkBuddy version ${wb.version} != ${workbuddyVersion}`);
  assert(wb.expertType === 'agent', 'WorkBuddy expertType must be agent');
  assert(wb.agentName === 'mail-mcp-assistant' && wb.agents?.includes('./agents/mail-mcp-assistant.md'), 'WorkBuddy agent declaration mismatch');
  const agent = fs.readFileSync(path.join(root, 'plugins/workbuddy/agents/mail-mcp-assistant.md'), 'utf8');
  const frontmatter = agent.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  assert(frontmatter && new RegExp(`^name:\\s*${wb.agentName}\\s*$`, 'm').test(frontmatter[1]), 'WorkBuddy agent frontmatter name mismatch');
  assert(!/^tools:/m.test(frontmatter[1]), 'WorkBuddy agent must not declare tools');
  assert(wb.avatar === 'avatars/expert.png', 'WorkBuddy avatar path mismatch');
  assert(Array.isArray(wb.tags) && wb.tags.length === 3, 'WorkBuddy tags must have exactly 3 entries');
  assert(Array.isArray(wb.quickPrompts) && wb.quickPrompts.length === 3, 'WorkBuddy quickPrompts must have exactly 3 entries');
  assert(JSON.stringify(wb.defaultInitPrompt) === JSON.stringify(wb.quickPrompts[0]), 'WorkBuddy defaultInitPrompt must equal first quickPrompt');
  const zhDescriptionLength = Array.from(wb.displayDescription?.zh ?? '').length;
  assert(zhDescriptionLength >= 40 && zhDescriptionLength <= 50, `WorkBuddy zh displayDescription length ${zhDescriptionLength} must be 40-50`);
  const avatar = parsePngSize(path.join(root, 'assets/workbuddy-avatar.png'));
  assert(avatar.width === 512 && avatar.height === 512 && avatar.bytes <= 500 * 1024, `WorkBuddy avatar must be 512x512 and <=500KB (got ${avatar.width}x${avatar.height}, ${avatar.bytes})`);
  assert(fs.statSync(path.join(root, 'assets/icon.png')).size <= 1024 * 1024, 'Qoder icon.png must be <=1MB');
  assert(fs.statSync(path.join(root, 'assets/icon.svg')).size <= 1024 * 1024, 'Qoder icon.svg must be <=1MB');
  const localMcp = readJson(path.join(root, 'plugins/workbuddy/mcp.json'));
  const wbMcpServer = localMcp.mcpServers?.['mail-mcp'];
  assert(Object.keys(localMcp.mcpServers ?? {}).length === 1, 'WorkBuddy local mcp.json must declare exactly one server');
  assert(wbMcpServer?.type === 'stdio' && wbMcpServer?.command === 'npx', 'WorkBuddy local mcp.json mismatch');
  assert(JSON.stringify(wbMcpServer?.args) === JSON.stringify(['-y', `@tonv/mail-mcp@${version}`, 'mcp']), 'WorkBuddy local MCP args mismatch');
  assert(wbMcpServer?.runtime?.type === 'node' && wbMcpServer?.runtime?.version === '>=22.0.0', 'WorkBuddy expert MCP runtime must be node >=22.0.0');
  assert(Array.isArray(wbMcpServer?.npmRegistries) && wbMcpServer.npmRegistries.length >= 1, 'WorkBuddy expert npmRegistries missing');
  const wbMeta = wbMcpServer?.['x-workbuddy'];
  assert(wbMeta?.displayName?.zh && wbMeta?.displayName?.en, 'WorkBuddy expert x-workbuddy displayName missing');
  assert(wbMeta?.description?.zh && wbMeta?.description?.en, 'WorkBuddy expert x-workbuddy description missing');
  assert(wbMeta?.icon === './avatars/expert.png', 'WorkBuddy expert x-workbuddy icon mismatch');
  assert(wbMeta?.auth?.type === 'none', 'WorkBuddy expert must declare x-workbuddy auth.type none');
  assert(wb.dependencies?.mcpServers === './.mcp.json', 'WorkBuddy expert plugin.json must declare dependencies.mcpServers = ./.mcp.json');
  const wbReadme = fs.readFileSync(path.join(root, 'plugins/workbuddy/README.md'), 'utf8');
  const forbiddenAuthCopy = /(OAuth|Client\s+Secret|API[\s_-]?Key|Token|令牌|密码|授权码|授权客户端|凭据|钥匙串|配置台)/i;
  assert(!forbiddenAuthCopy.test(wbReadme), 'WorkBuddy expert README must not contain natural-language auth guidance');
  assert(!forbiddenAuthCopy.test(agent), 'WorkBuddy expert agent must not contain natural-language auth guidance');

  const wbc = readJson(path.join(root, 'plugins/workbuddy-connector/connector-meta.json'));
  assert(wbc.source === 'mail-mcp' && /^[a-z0-9-]+$/.test(wbc.source), 'WorkBuddy connector source must be mail-mcp');
  assert(wbc.version === version, `WorkBuddy connector version ${wbc.version} != ${version}`);
  assert(wbc.type === 'mcp', 'WorkBuddy connector type must be mcp');
  assert(wbc.auth_mode === undefined && wbc.server_auth === undefined, 'WorkBuddy connector must not declare a host auth mode');
  assert(typeof wbc.name === 'string' && wbc.name.length > 0 && typeof wbc.name_en === 'string', 'WorkBuddy connector name missing');
  assert(typeof wbc.description_zh === 'string' && wbc.description_zh.length >= 20 && wbc.description_zh.length <= 100, 'WorkBuddy connector description_zh must be 20-100 chars');
  assert(typeof wbc.description_en === 'string' && wbc.description_en.length >= 20 && wbc.description_en.length <= 100, 'WorkBuddy connector description_en must be 20-100 chars');
  assert(Array.isArray(wbc.examples_zh) && wbc.examples_zh.length >= 2 && wbc.examples_zh.length <= 5, 'WorkBuddy connector examples_zh must have 2-5 entries');
  assert(Array.isArray(wbc.examples_en) && wbc.examples_en.length === wbc.examples_zh.length, 'WorkBuddy connector examples_en count mismatch');
  assert(wbc.minWorkbuddyVersion === '5.0.0', 'WorkBuddy connector must declare minWorkbuddyVersion 5.0.0 for stdio runtime');
  const wbcMcp = readJson(path.join(root, 'plugins/workbuddy-connector/mcp.json'));
  const wbcServer = wbcMcp.mcpServers?.['mail-mcp'];
  assert(Object.keys(wbcMcp.mcpServers ?? {}).length === 1, 'WorkBuddy connector mcp.json must declare exactly one server');
  assert(wbcServer?.type === 'stdio' && wbcServer?.command === 'npx', 'WorkBuddy connector MCP command must be npx stdio');
  assert(JSON.stringify(wbcServer?.args) === JSON.stringify(['-y', `@tonv/mail-mcp@${version}`, 'mcp']), 'WorkBuddy connector MCP args mismatch');
  assert(wbcServer?.runtime?.type === 'node' && wbcServer?.runtime?.version === '>=22.0.0', 'WorkBuddy connector runtime must be node >=22.0.0');
  assert(Array.isArray(wbcServer?.npmRegistries) && wbcServer.npmRegistries.length >= 1, 'WorkBuddy connector npmRegistries missing');
  const wbcSkill = fs.readFileSync(path.join(root, 'plugins/workbuddy-connector/skills/mail-mcp/SKILL.md'), 'utf8');
  assert(/^---\r?\n[\s\S]*?name:\s*mail-mcp[\s\S]*?---/.test(wbcSkill), 'WorkBuddy connector SKILL.md frontmatter name mismatch');
  assert(fs.existsSync(path.join(root, 'plugins/workbuddy-connector/icon.svg')), 'WorkBuddy connector icon.svg missing');
  if (wb.author?.email === 'maintainer@example.com') {
    console.warn('WARN: plugins/workbuddy/.codebuddy-plugin/plugin.json 仍使用占位邮箱 maintainer@example.com，请替换为真实联系邮箱。');
  }
}

function validateQoderRuntimeGuidance() {
  const externalPlatform = /(WorkBuddy|workbuddy|Kimi\s+Code|kimi-code|\.workbuddy|\.kimi-code)/;
  for (const rel of ['dist/index.js', 'web/app.js']) {
    const content = fs.readFileSync(path.join(runtimeStage, rel), 'utf8');
    assert(!externalPlatform.test(content), `Qoder runtime ${rel} must not contain external platform integration guidance`);
  }
}

function unpackDestination(platformPkg, pkgVersion) {
  return path.join(nativeCache, 'unpacked', `${platformPkg.replace('@', '').replace('/', '__')}-${pkgVersion}`);
}

function prepareKeyringPackage(platformPkg, pkgVersion) {
  const installedDir = path.join(root, 'node_modules', ...platformPkg.split('/'));
  const installedPkgFile = path.join(installedDir, 'package.json');
  if (fs.existsSync(installedPkgFile) && readJson(installedPkgFile).version === pkgVersion) return installedDir;
  const destDir = unpackDestination(platformPkg, pkgVersion);
  const destPkgFile = path.join(destDir, 'package.json');
  if (fs.existsSync(destPkgFile) && readJson(destPkgFile).version === pkgVersion) return destDir;
  ensureDir(nativeCache);
  const tarName = `${platformPkg.replace('@', '').replace('/', '-')}-${pkgVersion}.tgz`;
  const tgzPath = path.join(nativeCache, tarName);
  if (!fs.existsSync(tgzPath)) {
    let filename;
    try {
      filename = npmPackToCache(`${platformPkg}@${pkgVersion}`, nativeCache);
    } catch (error) {
      console.warn(`使用当前 npm 源下载 ${platformPkg}@${pkgVersion} 失败，改用 registry.npmjs.org 重试。`);
      filename = npmPackToCache(`${platformPkg}@${pkgVersion}`, nativeCache, 'https://registry.npmjs.org/');
    }
    const downloaded = path.join(nativeCache, filename);
    if (downloaded !== tgzPath) fs.renameSync(downloaded, tgzPath);
  }
  extractTarGz(tgzPath, destDir, { stripFirst: true });
  const extractedPkg = readJson(destPkgFile);
  assert(extractedPkg.version === pkgVersion, `Packed ${platformPkg} version mismatch: ${extractedPkg.version}`);
  return destDir;
}

function npmPackToCache(spec, destination, registry) {
  const args = ['pack', spec, '--pack-destination', destination, '--ignore-scripts', '--json'];
  if (registry) args.push(`--registry=${registry}`);
  const result = runNpm(args, { capture: true });
  let filename;
  try {
    const parsed = JSON.parse(result.stdout);
    filename = Array.isArray(parsed) ? parsed[0]?.filename : parsed?.filename;
  } catch {
    const match = result.stdout.match(/"filename"\s*:\s*"([^"]+)"/);
    filename = match?.[1];
  }
  if (!filename) {
    const found = fs.readdirSync(destination).filter((name) => name.endsWith('.tgz') && name.includes(spec.replace(/^@/, '').replace('/', '-').split('@')[0]));
    assert(found.length > 0, `Unable to resolve npm pack filename for ${spec}`);
    filename = found[found.length - 1];
  }
  return path.basename(filename);
}

function prepareNativeDependencies() {
  const keyringVersion = readJson(path.join(root, 'node_modules/@napi-rs/keyring/package.json')).version;
  const sources = new Map();
  for (const platformPkg of keyringPlatforms) {
    const sourceDir = prepareKeyringPackage(platformPkg, keyringVersion);
    sources.set(platformPkg, sourceDir);
    const files = walkFiles(sourceDir);
    assert(files.some((file) => file.endsWith('.node')), `${platformPkg} is missing its .node binary`);
  }
  const sqliteDir = path.join(root, 'node_modules/better-sqlite3');
  assert(fs.existsSync(path.join(sqliteDir, 'lib/index.js')), 'better-sqlite3 is not installed; run npm install first');
  for (const target of ['win32-x64', 'win32-arm64', 'darwin-x64', 'darwin-arm64', 'linux-x64', 'linux-arm64', 'linuxmusl-x64', 'linuxmusl-arm64']) {
    assert(fs.existsSync(path.join(sqliteDir, 'prebuilds', `${target}.node`)), `better-sqlite3 prebuild missing: ${target}`);
  }
  return { keyringVersion, sources, sqliteDir };
}

function licenseCandidates(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((name) => /^(licen[cs]e|copying|notice)/i.test(name))
    .filter((name) => fs.statSync(path.join(dir, name)).isFile())
    .sort((a, b) => {
      const rank = (name) => (/^licen[cs]e$/i.test(name) ? 0 : /^licen[cs]e\.(md|txt)$/i.test(name) ? 1 : 2);
      return rank(a) - rank(b) || a.localeCompare(b);
    });
}

function generateNotices(native) {
  const lock = readJson(path.join(root, 'package-lock.json'));
  const selectedKeyring = new Set(keyringPlatforms.map((name) => `node_modules/${name}`));
  const packages = [];
  for (const [key, info] of Object.entries(lock.packages)) {
    if (!key.startsWith('node_modules/')) continue;
    const isProd = !info.dev && !info.optional;
    if (!isProd && !selectedKeyring.has(key)) continue;
    const name = key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length);
    const dir = native.sources.get(name) ?? path.join(root, key);
    packages.push({ key, name, version: info.version, license: info.license ?? 'UNKNOWN', dir });
  }
  packages.sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
  assert(packages.length > 100 && packages.some((p) => p.name === 'better-sqlite3') && packages.some((p) => p.name === '@modelcontextprotocol/sdk'), 'Unexpected production package graph');

  const licenseGroups = new Map();
  const missing = [];
  for (const pkgInfo of packages) {
    const candidates = licenseCandidates(pkgInfo.dir);
    let chosen = null;
    for (const candidate of candidates) {
      const file = path.join(pkgInfo.dir, candidate);
      const text = fs.readFileSync(file, 'utf8').trim();
      if (text) {
        chosen = { file: candidate, text };
        break;
      }
    }
    if (!chosen) {
      missing.push(`${pkgInfo.name}@${pkgInfo.version}`);
      continue;
    }
    const hash = crypto.createHash('sha256').update(chosen.text).digest('hex');
    if (!licenseGroups.has(hash)) licenseGroups.set(hash, { text: chosen.text, file: chosen.file, packages: [] });
    licenseGroups.get(hash).packages.push(`${pkgInfo.name}@${pkgInfo.version}`);
  }

  const lines = [];
  lines.push('# Third-Party Notices');
  lines.push('');
  lines.push(`mail-mcp ${version} bundles the following third-party packages in its npm tarball and plugin runtime. Each package remains subject to its own license; the declared license identifiers and the license texts shipped with the installed packages are reproduced below.`);
  lines.push('');
  lines.push('## Component List');
  lines.push('');
  lines.push('| Package | Version | License |');
  lines.push('| --- | --- | --- |');
  for (const pkgInfo of packages) lines.push(`| \`${pkgInfo.name}\` | ${pkgInfo.version} | ${pkgInfo.license} |`);
  if (missing.length > 0) {
    lines.push('');
    lines.push(`The following packages did not ship a standalone license file in their npm package; their declared license identifiers are listed above: ${missing.map((item) => `\`${item}\``).join(', ')}.`);
  }
  lines.push('');
  lines.push('## License Texts');
  lines.push('');
  const sortedGroups = [...licenseGroups.values()].sort((a, b) => a.packages[0].localeCompare(b.packages[0]));
  for (const group of sortedGroups) {
    lines.push(`### ${group.packages.join(', ')}`);
    lines.push('');
    lines.push(`License file in package: \`${group.file}\``);
    lines.push('');
    const fence = group.text.includes('````') ? '``````' : group.text.includes('```') ? '````' : '```';
    lines.push(`${fence}text`);
    lines.push(group.text);
    lines.push(fence);
    lines.push('');
  }
  const output = `${lines.join('\n').trimEnd()}\n`;
  fs.writeFileSync(path.join(root, 'THIRD_PARTY_NOTICES.md'), output);
  return { packageCount: packages.length, licenseGroups: sortedGroups.length, missing };
}

async function stageRuntime(native) {
  rmrf(runtimeStage);
  ensureDir(path.join(runtimeStage, 'dist'));
  const bundleFile = path.join(runtimeStage, 'dist', 'index.js');
  await esbuild({
    entryPoints: [path.join(root, 'dist/index.js')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    outfile: bundleFile,
    external: ['better-sqlite3', '@napi-rs/keyring'],
    banner: {
      js: "import { createRequire as __mmCreateRequire } from 'node:module'; const require = __mmCreateRequire(import.meta.url);",
    },
    legalComments: 'none',
    logLevel: 'warning',
  });
  fs.writeFileSync(path.join(runtimeStage, 'package.json'), `${JSON.stringify({ name: 'mail-mcp', version, private: true, type: 'module' }, null, 2)}\n`);
  copyTree(path.join(root, 'web'), path.join(runtimeStage, 'web'));
  for (const file of ['LICENSE', 'PRIVACY.md', 'SECURITY.md', 'THIRD_PARTY_NOTICES.md']) {
    copyFile(path.join(root, file), path.join(runtimeStage, file));
  }
  const sqliteDest = path.join(runtimeStage, 'node_modules/better-sqlite3');
  for (const rel of ['package.json', 'LICENSE', 'lib', 'prebuilds']) {
    const src = path.join(native.sqliteDir, rel);
    if (fs.statSync(src).isDirectory()) copyTree(src, path.join(sqliteDest, rel));
    else copyFile(src, path.join(sqliteDest, rel));
  }
  const keyringDest = path.join(runtimeStage, 'node_modules/@napi-rs/keyring');
  const keyringSrc = path.join(root, 'node_modules/@napi-rs/keyring');
  for (const rel of ['package.json', 'LICENSE', 'README.md', 'index.js', 'keytar.js', 'index.d.ts', 'keytar.d.ts']) {
    const src = path.join(keyringSrc, rel);
    if (fs.existsSync(src)) copyFile(src, path.join(keyringDest, rel));
  }
  for (const [platformPkg, sourceDir] of native.sources) {
    copyTree(sourceDir, path.join(runtimeStage, 'node_modules', ...platformPkg.split('/')));
  }
}

function stageQoder() {
  rmrf(qoderStage);
  ensureDir(qoderStage);
  copyTree(path.join(root, 'plugins/qoder'), qoderStage, { filter: (rel) => !forbiddenNames.has(path.basename(rel)) });
  copyFile(path.join(root, 'plugins/shared/mail-mcp/SKILL.md'), path.join(qoderStage, 'skills/mail-mcp/SKILL.md'));
  copyTree(runtimeStage, qoderStage);
}

function stageKimi() {
  rmrf(kimiStage);
  ensureDir(kimiStage);
  copyFile(path.join(root, 'plugins/kimi/kimi.plugin.json'), path.join(kimiStage, 'kimi.plugin.json'));
  copyFile(path.join(root, 'plugins/kimi/README.md'), path.join(kimiStage, 'README.md'));
  copyFile(path.join(root, 'plugins/shared/mail-mcp/SKILL.md'), path.join(kimiStage, 'skills/mail-mcp/SKILL.md'));
  copyTree(runtimeStage, kimiStage);
}

function stageWorkbuddy() {
  rmrf(workbuddyStage);
  ensureDir(workbuddyStage);
  copyFile(path.join(root, 'plugins/workbuddy/.codebuddy-plugin/plugin.json'), path.join(workbuddyStage, '.codebuddy-plugin/plugin.json'));
  copyFile(path.join(root, 'plugins/workbuddy/agents/mail-mcp-assistant.md'), path.join(workbuddyStage, 'agents/mail-mcp-assistant.md'));
  copyFile(path.join(root, 'assets/workbuddy-avatar.png'), path.join(workbuddyStage, 'avatars/expert.png'));
  copyFile(path.join(root, 'plugins/workbuddy/README.md'), path.join(workbuddyStage, 'README.md'));
  copyFile(path.join(root, 'plugins/workbuddy/mcp.json'), path.join(workbuddyStage, '.mcp.json'));
}

function stageWorkbuddyConnector() {
  rmrf(workbuddyConnectorStage);
  ensureDir(workbuddyConnectorStage);
  copyTree(path.join(root, 'plugins/workbuddy-connector'), workbuddyConnectorStage, { filter: (rel) => !forbiddenNames.has(path.basename(rel)) });
}

const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) crc = crcTable[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function writeZip(zipPath, files) {
  const dosTime = 0;
  const dosDate = ((2026 - 1980) << 9) | (1 << 5) | 1;
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const file of files) {
    const name = file.name.replace(/\\/g, '/');
    assert(!name.startsWith('/') && !name.split('/').includes('..'), `Unsafe zip entry: ${name}`);
    const data = fs.readFileSync(file.abs);
    const compressed = zlib.deflateRawSync(data, { level: 9 });
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);
    offset += local.length + nameBuf.length + compressed.length;
  }
  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  ensureDir(path.dirname(zipPath));
  fs.writeFileSync(zipPath, Buffer.concat([...localParts, ...centralParts, eocd]));
}

function zipStage(sourceDir, zipPath, prefix = '') {
  const files = walkFiles(sourceDir).map((rel) => ({ name: `${prefix}${rel}`, abs: path.join(sourceDir, rel) }));
  for (const file of files) {
    const segments = file.name.split('/');
    assert(!segments.some((segment) => forbiddenNames.has(segment)), `Forbidden file in release archive: ${file.name}`);
    assert(!file.name.endsWith('.log') && !file.name.endsWith('.env'), `Forbidden file in release archive: ${file.name}`);
  }
  writeZip(zipPath, files);
  return files.map((file) => file.name).sort();
}

function zipEntryNames(zipPath) {
  const buf = fs.readFileSync(zipPath);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  assert(eocd >= 0, `ZIP end-of-central-directory not found: ${zipPath}`);
  const count = buf.readUInt16LE(eocd + 10);
  let pos = buf.readUInt32LE(eocd + 16);
  const names = [];
  for (let i = 0; i < count; i += 1) {
    assert(buf.readUInt32LE(pos) === 0x02014b50, `Bad zip central directory: ${zipPath}`);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    names.push(buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8'));
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return names;
}

function verifyZip(zipPath, expected, forbiddenRegexes = []) {
  const names = zipEntryNames(zipPath);
  const set = new Set(names);
  for (const name of expected) assert(set.has(name), `${path.basename(zipPath)} missing ${name}`);
  for (const name of names) {
    for (const regex of forbiddenRegexes) assert(!regex.test(name), `${path.basename(zipPath)} contains forbidden entry ${name}`);
  }
  assert(new Set(names).size === names.length, `${path.basename(zipPath)} contains duplicate entries`);
  return names;
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function formatSize(bytes) {
  return `${(bytes / 1024).toFixed(2)} KiB (${bytes} bytes)`;
}

async function main() {
  validateManifests();
  rmrf(releaseDir);
  ensureDir(releaseDir);
  rmrf(qoderStage);
  rmrf(kimiStage);
  rmrf(workbuddyStage);
  rmrf(workbuddyConnectorStage);
  rmrf(runtimeStage);

  console.log('==> Building TypeScript (npm run build)');
  runNpm(['run', 'build']);

  console.log('==> Preparing native dependencies');
  ensureDir(nativeCache);
  const native = prepareNativeDependencies();

  console.log('==> Generating THIRD_PARTY_NOTICES.md');
  const notices = generateNotices(native);
  console.log(`    packages=${notices.packageCount}, licenseTextGroups=${notices.licenseGroups}, missingLicenseFiles=${notices.missing.length}`);

  console.log('==> Bundling plugin runtime');
  await stageRuntime(native);
  validateQoderRuntimeGuidance();

  console.log('==> Staging plugins');
  stageQoder();
  stageKimi();
  stageWorkbuddy();
  stageWorkbuddyConnector();

  const qoderZip = path.join(releaseDir, 'qoder', `mail-mcp-${version}.zip`);
  const qoderEntries = zipStage(qoderStage, qoderZip);
  verifyZip(qoderZip, ['.qoder-plugin/plugin.json', '.mcp.json', 'skills/mail-mcp/SKILL.md', 'README.md', 'dist/index.js', 'web/index.html', 'package.json', 'node_modules/better-sqlite3/package.json', 'node_modules/@napi-rs/keyring/index.js', ...keyringPlatforms.map((name) => `node_modules/${name}/package.json`)], [/^mail-mcp\//, /(^|\/)\.DS_Store$/, /(^|\/)__MACOSX\//, /(^|\/)\.env$/, /\.log$/]);
  const qoderSize = fs.statSync(qoderZip).size;
  assert(qoderSize <= 20 * 1024 * 1024, `Qoder ZIP exceeds 20MB limit: ${formatSize(qoderSize)}`);
  copyFile(path.join(root, 'assets/icon.png'), path.join(releaseDir, 'qoder/icon.png'));
  copyFile(path.join(root, 'assets/icon.svg'), path.join(releaseDir, 'qoder/icon.svg'));

  const kimiZip = path.join(releaseDir, 'kimi', `mail-mcp-${version}.zip`);
  const kimiEntries = zipStage(kimiStage, kimiZip);
  verifyZip(kimiZip, ['kimi.plugin.json', 'skills/mail-mcp/SKILL.md', 'README.md', 'dist/index.js', 'web/index.html', 'package.json', 'node_modules/better-sqlite3/package.json', 'node_modules/@napi-rs/keyring/index.js', ...keyringPlatforms.map((name) => `node_modules/${name}/package.json`)], [/(^|\/)marketplace\.json$/, /(^|\/)\.DS_Store$/, /(^|\/)__MACOSX\//, /(^|\/)\.env$/, /\.log$/]);
  const kimiMarketplaceDir = path.join(releaseDir, 'kimi/marketplace');
  copyFile(path.join(root, 'plugins/kimi/marketplace.json'), path.join(kimiMarketplaceDir, 'marketplace.json'));
  copyTree(kimiStage, path.join(kimiMarketplaceDir, 'mail-mcp'));

  const workbuddyZip = path.join(releaseDir, 'workbuddy', `mail-mcp-expert-${workbuddyVersion}.zip`);
  const workbuddyEntries = zipStage(workbuddyStage, workbuddyZip, 'mail-mcp-expert/');
  verifyZip(workbuddyZip, ['mail-mcp-expert/.codebuddy-plugin/plugin.json', 'mail-mcp-expert/.mcp.json', 'mail-mcp-expert/agents/mail-mcp-assistant.md', 'mail-mcp-expert/avatars/expert.png', 'mail-mcp-expert/README.md'], [/(^|\/)\.DS_Store$/, /(^|\/)__MACOSX\//, /(^|\/)mcp\.json$/, /(^|\/)\.env$/]);
  assert(workbuddyEntries.every((name) => name.startsWith('mail-mcp-expert/')), 'WorkBuddy ZIP must have single top-level mail-mcp-expert folder');
  copyFile(path.join(root, 'plugins/workbuddy/mcp.json'), path.join(releaseDir, 'workbuddy/mcp.json'));

  const workbuddyConnectorZip = path.join(releaseDir, 'workbuddy', `mail-mcp-connector-${version}.zip`);
  const workbuddyConnectorEntries = zipStage(workbuddyConnectorStage, workbuddyConnectorZip, 'mail-mcp/');
  verifyZip(workbuddyConnectorZip, ['mail-mcp/connector-meta.json', 'mail-mcp/mcp.json', 'mail-mcp/icon.svg', 'mail-mcp/skills/mail-mcp/SKILL.md'], [/(^|\/)\.DS_Store$/, /(^|\/)__MACOSX\//, /(^|\/)\.env$/, /\.log$/]);
  assert(workbuddyConnectorEntries.every((name) => name.startsWith('mail-mcp/')), 'WorkBuddy connector ZIP must have single top-level mail-mcp folder');

  console.log('==> Packing npm tarball');
  const packResult = runNpm(['pack', '--ignore-scripts', '--pack-destination', releaseDir, '--json'], { capture: true });
  let packFilename;
  try {
    const parsed = JSON.parse(packResult.stdout);
    packFilename = Array.isArray(parsed) ? parsed[0]?.filename : parsed?.filename;
  } catch {
    packFilename = undefined;
  }
  const npmTarball = path.join(releaseDir, packFilename ?? `${pkg.name}-${version}.tgz`);
  assert(fs.existsSync(npmTarball), `npm tarball not found: ${npmTarball}`);
  const tarEntries = readTarEntries(fs.readFileSync(npmTarball));
  const tarNames = new Set(tarEntries.map((entry) => entry.name));
  for (const required of ['package/package.json', 'package/dist/index.js', 'package/web/index.html', 'package/web/app.css', 'package/web/app.js', 'package/README.md', 'package/PRIVACY.md', 'package/SECURITY.md', 'package/LICENSE', 'package/THIRD_PARTY_NOTICES.md']) {
    assert(tarNames.has(required), `npm tarball missing ${required}`);
  }
  for (const name of tarNames) {
    assert(!/^package\/(src|tests|node_modules|build|release)\//.test(name), `npm tarball contains unexpected ${name}`);
    assert(!/(^|\/)(\.DS_Store|__MACOSX|\.env)$/.test(name) && !name.endsWith('.log'), `npm tarball contains forbidden ${name}`);
  }

  const npmTarballName = path.basename(npmTarball);
  const checksumTargets = [
    npmTarballName,
    `qoder/mail-mcp-${version}.zip`,
    'qoder/icon.png',
    'qoder/icon.svg',
    `kimi/mail-mcp-${version}.zip`,
    'kimi/marketplace/marketplace.json',
    `workbuddy/mail-mcp-expert-${workbuddyVersion}.zip`,
    'workbuddy/mcp.json',
    `workbuddy/mail-mcp-connector-${version}.zip`,
  ];
  const sums = checksumTargets.map((rel) => `${sha256File(path.join(releaseDir, rel))}  ${rel}`);
  fs.writeFileSync(path.join(releaseDir, 'SHA256SUMS.txt'), `${sums.join('\n')}\n`);

  for (const dir of [runtimeStage, qoderStage, kimiStage, workbuddyStage, workbuddyConnectorStage]) rmrf(dir);

  console.log('\n==> Release artifacts');
  const summary = [
    ['npm tarball', npmTarball, tarNames.size],
    ['Qoder plugin ZIP', qoderZip, qoderEntries.length],
    ['Qoder icon PNG', path.join(releaseDir, 'qoder/icon.png')],
    ['Qoder icon SVG', path.join(releaseDir, 'qoder/icon.svg')],
    ['Kimi plugin ZIP', kimiZip, kimiEntries.length],
    ['WorkBuddy expert ZIP', workbuddyZip, workbuddyEntries.length],
    ['WorkBuddy connector ZIP', workbuddyConnectorZip, workbuddyConnectorEntries.length],
    ['WorkBuddy local MCP template', path.join(releaseDir, 'workbuddy/mcp.json')],
  ];
  for (const [label, file, count] of summary) {
    console.log(`- ${label}: ${path.relative(root, file)} — ${formatSize(fs.statSync(file).size)}${count ? `, ${count} files` : ''}`);
  }
  console.log(`- Kimi marketplace directory: ${path.relative(root, kimiMarketplaceDir)}`);
  console.log('- SHA256SUMS.txt written');
}

main().catch((error) => {
  console.error(`\nRelease packaging failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
