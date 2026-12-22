/**
 * Patch channel-pack: pick ONE authoritative account-store backend (issue #336, #344).
 *
 * The old `createChannelPackStore` decided on a duck-typed host generation:
 *
 *   function hasLegacyNamespaceRegistration(settings) {
 *     return typeof settings?.register === "function";
 *   }
 *
 * and any truthy result meant "old host" → `new SettingsStore(scope)`. DSH 0.3
 * natively (and gen-n's shim on top of it) still exposes `register`, but
 * channel-pack is mounted by the vendored bundle and has no profile entry, so
 * its namespace never persists: `scope.get()` is always the schema default
 * `accounts: []`. The real index sits in `state.json`, which is then never read
 * → the pool reports 0 accounts while the UI still counts them (#336 / #344).
 *
 * This patch keeps exactly one backend authoritative — no migration, no
 * double-write, nothing copied into `settings-legacy.yaml`:
 *
 *   ① `DSH_CHANNEL_PACK_STATE_DIR` set → FileStore, without touching the
 *      settings namespace at all;
 *   ② SettingsStore reads accounts → keep it (if `state.json` also has accounts,
 *      warn about the duplicate; never merge);
 *   ③ `register` present but SettingsStore empty while `state.json` has accounts
 *      → lock FileStore and warn (the shim mis-detection);
 *   ④ `state.json` corrupt/unreadable → warn and run from memory, leaving the
 *      file untouched (never silently overwritten);
 *   ⑤ both empty → SettingsStore (a genuinely old host);
 *   ⑥ no `register` → FileStore / MemoryStore (native new host, unchanged).
 *
 * No host-generation guessing: every branch is decided from something observable
 * (env var, a loaded account count, a parsed file) — never a version or a name.
 * Diagnostics carry backend type, path and account count only — never tokens,
 * account ids, nicknames or emails.
 *
 * Idempotent: re-running finds the marker and stops. `--check` only reports.
 */
import { readFileSync, writeFileSync } from 'node:fs'

const PATH = 'vendor/channel-pack/pack.js'
const MARKER = '// [xdpool-local] #336：settings 兼容层误判 → 单一权威后端选择。'
const START = 'function createChannelPackStore(ctx) {'
const TAIL = 'return new FileStore(home, join(home, "channel-pack", "state.json"), ctx.logger);'

/**
 * The probe as B-02 requires it.
 *
 * It no longer calls `existsSync` first: that is a TOCTOU window, and it also
 * answers before the file has a chance to say it is unreadable. Reading directly
 * separates "absent" (ENOENT → missing) from "present but inaccessible"
 * (EACCES/EPERM/anything else → invalid), and a document whose `accounts` is not
 * an array is invalid rather than a valid empty pool.
 */
const PROBE_LINES = [
  'function probeChannelPackStateFile(path2) {',
  '  if (path2 === void 0) return { kind: "unknown", accounts: 0 };',
  '  let text2;',
  '  try {',
  '    text2 = readFileSync(path2, "utf-8");',
  '  } catch (error) {',
  '    if (String(error?.code ?? "") === "ENOENT") return { kind: "missing", accounts: 0 };',
  '    return { kind: "invalid", accounts: 0, reason: String(error?.code ?? error) };',
  '  }',
  '  try {',
  '    const parsed = JSON.parse(text2);',
  '    if (typeof parsed !== "object" || parsed === null) return { kind: "invalid", accounts: 0, reason: "not-an-object" };',
  '    if (!Array.isArray(parsed.accounts)) return { kind: "invalid", accounts: 0, reason: "accounts-not-an-array" };',
  '    return { kind: "ok", accounts: parsed.accounts.length };',
  '  } catch (error) {',
  '    return { kind: "invalid", accounts: 0, reason: "unparsable" };',
  '  }',
  '}',
]

const LEGACY_PROBE = [
  'function probeChannelPackStateFile(path2) {',
  '  if (path2 === void 0) return { kind: "unknown", accounts: 0 };',
  '  try {',
  '    if (!existsSync(path2)) return { kind: "missing", accounts: 0 };',
  '    const parsed = JSON.parse(readFileSync(path2, "utf-8"));',
  '    if (typeof parsed !== "object" || parsed === null) return { kind: "invalid", accounts: 0 };',
  '    const accounts = Array.isArray(parsed.accounts) ? parsed.accounts.length : 0;',
  '    return { kind: "ok", accounts };',
  '  } catch (error) {',
  '    return { kind: "invalid", accounts: 0, reason: String(error) };',
  '  }',
  '}',
].join('\n')

const CURRENT_PROBE = PROBE_LINES.join('\n')

const LEGACY_DECIDE_HEAD = [
  '  if (input.explicit) return { backend: corrupted ? "memory" : "file", warnings: corrupted ? [corruptWarning] : [] };',
  '  if (!input.hasRegister) return { backend: corrupted ? "memory" : "file", warnings: corrupted ? [corruptWarning] : [] };',
].join('\n')

const CURRENT_DECIDE_HEAD = [
  '  if (input.explicit) return { backend: corrupted ? "memory" : "file", warnings: corrupted ? [corruptWarning] : [] };',
  '  // 结构非法或不可读：一律隔离到内存，绝不静默落到 SettingsStore（那会把损坏掩盖成空池）。',
  '  if (corrupted) return { backend: "memory", warnings: [corruptWarning] };',
  '  if (!input.hasRegister) return { backend: "file", warnings: [] };',
].join('\n')

/**
 * Whether `text` really carries the current implementation, not just the marker.
 *
 * `--check` used to trust the marker alone, so a bundle that still had the old
 * `existsSync` probe (or a half-upgraded one) reported success. Each required
 * fragment must occur exactly once, and the legacy fragment must be gone.
 */
function verifyCurrent(text) {
  const countBlock = (block) => {
    const crlf = block.replaceAll('\n', '\r\n')
    const lf = text.split(block).length - 1
    if (crlf === block) return lf
    return lf + text.split(crlf).length - 1
  }
  const problems = []
  const probeCount = countBlock(CURRENT_PROBE)
  const decideCount = countBlock(CURRENT_DECIDE_HEAD)
  const legacyProbeCount = countBlock(LEGACY_PROBE)
  const legacyDecideCount = countBlock(LEGACY_DECIDE_HEAD)
  if (probeCount !== 1) problems.push(`current probe occurs ${String(probeCount)} time(s), expected exactly 1`)
  if (decideCount !== 1) problems.push(`current decide head occurs ${String(decideCount)} time(s), expected exactly 1`)
  if (legacyProbeCount !== 0) problems.push(`legacy existsSync probe still present (${String(legacyProbeCount)} occurrence(s))`)
  if (legacyDecideCount !== 0) problems.push(`legacy decide head still present (${String(legacyDecideCount)} occurrence(s))`)
  if (text.includes('if (!existsSync(path2)) return { kind: "missing"')) {
    problems.push('legacy existsSync guard is still present')
  }
  if (text.includes('if (!input.hasRegister) return { backend: corrupted ?')) {
    problems.push('legacy decide fallback is still present')
  }
  if (probeCount > 0 && legacyProbeCount > 0) problems.push('current and legacy probe coexist')
  if (decideCount > 0 && legacyDecideCount > 0) problems.push('current and legacy decide heads coexist')
  return problems
}

/**
 * Move an already-patched bundle from the old text to the new one.
 *
 * The whole-block splice below only runs on an unpatched file, so an installed
 * patch would otherwise keep the old behaviour forever. This upgrades in place,
 * keeps the EOL style, and does not write when the new text is already there.
 */
function replaceTextOnce(text, from, to, label) {
  const pairs = [...new Map([
    [from.replaceAll('\n', '\r\n'), to.replaceAll('\n', '\r\n')],
    [from, to],
  ]).entries()]
  const count = (needle) => text.split(needle).length - 1
  const already = pairs.filter(([, replacement]) => count(replacement) > 0)
  if (already.length > 0) {
    if (already.length > 1) throw new Error(`${label}: both EOL variants of the current text are present`)
    if (pairs.some(([source]) => count(source) > 0)) {
      throw new Error(`${label}: current and legacy text are both present`)
    }
    return text
  }
  const sources = pairs.filter(([source]) => count(source) > 0)
  if (sources.length !== 1) {
    throw new Error(`${label}: expected one legacy anchor, found ${String(sources.length)}`)
  }
  const [source, replacement] = sources[0]
  if (count(source) !== 1) throw new Error(`${label}: legacy anchor is not unique`)
  return text.replace(source, replacement)
}

const check = process.argv.includes('--check')
const source = readFileSync(PATH, 'utf8')

const patched = source.includes(MARKER)
if (patched) {
  if (check) {
    const problems = verifyCurrent(source)
    if (problems.length > 0) {
      for (const problem of problems) console.error(`store-selection check failed: ${problem}`)
      process.exit(1)
    }
    console.log('store-selection patch present')
    process.exit(0)
  }
  let upgraded = source
  upgraded = replaceTextOnce(upgraded, LEGACY_PROBE, CURRENT_PROBE, 'probeChannelPackStateFile direct read')
  upgraded = replaceTextOnce(upgraded, LEGACY_DECIDE_HEAD, CURRENT_DECIDE_HEAD, 'decideChannelPackBackend corruption first')
  if (upgraded === source) {
    console.log('already patched')
    process.exit(0)
  }
  writeFileSync(PATH, upgraded)
  console.log('store-selection patch upgraded')
  process.exit(0)
}
if (check) {
  console.log('store-selection patch missing')
  process.exit(1)
}

const lines = source.split('\n')
const startIndexes = lines
  .map((line, index) => ({ line, index }))
  .filter(({ line }) => line.trim() === START)
  .map(({ index }) => index)
const tailIndexes = lines
  .map((line, index) => ({ line, index }))
  .filter(({ line }) => line.trim() === TAIL)
  .map(({ index }) => index)

if (startIndexes.length !== 1) {
  throw new Error(`expected 1 function start, found ${String(startIndexes.length)} — pack.js changed shape`)
}
if (tailIndexes.length !== 1) {
  throw new Error(`expected 1 function tail, found ${String(tailIndexes.length)} — pack.js changed shape`)
}

const start = startIndexes[0]
const tail = tailIndexes[0]
const end = tail + 1
if (end <= start || lines[end] === undefined || lines[end].trim() !== '}') {
  throw new Error('createChannelPackStore end brace not found where expected')
}

const eol = lines[start].endsWith('\r') ? '\r' : ''
const replacement = [
  `${MARKER}`,
  `//`,
  `// 旧实现只看 \`typeof settings?.register === "function"\` 就选 SettingsStore。DSH 0.3`,
  `// 原生与 gen-n 宿主补丁都暴露 \`register\`，但 channel-pack 是内嵌挂载、没有 profile`,
  `// 条目，namespace 读到的永远是 schema 默认值 \`accounts: []\`，真正的索引在`,
  `// \`state.json\` 里 → 池子恒空。以下按「可观测事实」选一个权威后端，其余只告警：`,
  `//`,
  `//   ① 显式 DSH_CHANNEL_PACK_STATE_DIR → FileStore（完全不碰 settings 命名空间）；`,
  `//   ② SettingsStore 读到账号 → 保留（state.json 也有账号时仅告警双份，不合并）；`,
  `//   ③ register 命中但 SettingsStore 为空、state.json 非空 → 锁定 FileStore 并告警；`,
  `//   ④ state.json 损坏/不可读 → 告警并改用内存后端，绝不覆盖原文件；`,
  `//   ⑤ 两者都空 → SettingsStore（真旧版宿主）；`,
  `//   ⑥ 无 register → FileStore / MemoryStore（原生新版，与升级前一致）。`,
  `//`,
  `// 不按宿主代际硬猜；诊断只输出后端类型、路径与账号数（无 token / 账号 ID / 昵称）。`,
  ...PROBE_LINES,
  `function decideChannelPackBackend(input) {`,
  `  const file = input.file ?? { kind: "unknown", accounts: 0 };`,
  `  const corrupted = file.kind === "invalid";`,
  `  const fileNonEmpty = file.kind === "ok" && file.accounts > 0;`,
  `  const corruptWarning = "state.json \u635F\u574F/\u4E0D\u53EF\u8BFB\uFF0C\u4FDD\u7559\u539F\u6587\u4EF6\u4E0D\u8986\u76D6\uFF0C\u672C\u6B21\u4EE5\u5185\u5B58\u542F\u52A8";`,
  ...CURRENT_DECIDE_HEAD.split('\n'),
  `  if (typeof input.settingsAccounts === "number" && input.settingsAccounts > 0) {`,
  `    return {`,
  `      backend: "settings",`,
  `      warnings: fileNonEmpty ? ["SettingsStore \u5DF2\u8BFB\u5230\u8D26\u53F7\uFF0Cstate.json \u4E5F\u6709\u8D26\u53F7\uFF1A\u4EE5 settings \u4E3A\u552F\u4E00\u6743\u5A01\uFF0C\u672A\u5408\u5E76\u6587\u4EF6\u5185\u5BB9"] : []`,
  `    };`,
  `  }`,
  `  if (fileNonEmpty) {`,
  `    return { backend: "file", warnings: ["settings \u547D\u540D\u7A7A\u95F4\u4E3A\u7A7A\u4F46 state.json \u6709\u8D26\u53F7\uFF1A\u56DE\u9000 FileStore\uFF08\u65E7\u7248\u517C\u5BB9\u5C42\u8BEF\u5224\uFF09"] };`,
  `  }`,
  `  if (corrupted) return { backend: "memory", warnings: [corruptWarning] };`,
  `  return { backend: "settings", warnings: [] };`,
  `}`,
  `function createChannelPackStore(ctx) {`,
  `  const settings = settingsOf(ctx);`,
  `  const hasRegister = hasLegacyNamespaceRegistration(settings) && settings !== void 0;`,
  `  const override = process.env.DSH_CHANNEL_PACK_STATE_DIR;`,
  `  const explicit = override !== void 0 && override.trim().length > 0;`,
  `  const home = resolveChannelPackHome(ctx);`,
  `  const statePath = home === void 0 ? void 0 : join(home, "channel-pack", "state.json");`,
  `  const file = probeChannelPackStateFile(statePath);`,
  `  let settingsStore;`,
  `  let settingsAccounts;`,
  `  if (hasRegister && !explicit) {`,
  `    try {`,
  `      const scope = settings.register(CHANNEL_PACK_NS, channelPackSchema);`,
  `      settingsStore = new SettingsStore(scope);`,
  `      const loaded = settingsStore.load();`,
  `      settingsAccounts = Array.isArray(loaded?.accounts) ? loaded.accounts.length : 0;`,
  `    } catch (error) {`,
  `      ctx.logger?.warn?.(\`[channel-pack] settings namespace \u6CE8\u518C\u5931\u8D25\uFF0C\u6539\u7528\u672C\u5730\u72B6\u6001\u6587\u6863: \${String(error)}\`);`,
  `      settingsStore = void 0;`,
  `      settingsAccounts = void 0;`,
  `    }`,
  `  }`,
  `  const decision = decideChannelPackBackend({`,
  `    explicit,`,
  `    hasRegister: settingsStore !== void 0,`,
  `    settingsAccounts,`,
  `    file`,
  `  });`,
  `  for (const warning of decision.warnings) ctx.logger?.warn?.(\`[channel-pack] \${warning}\`);`,
  `  if (decision.backend === "settings" && settingsStore !== void 0) {`,
  `    ctx.logger?.info?.(\`[channel-pack] \u8D26\u53F7\u72B6\u6001\u540E\u7AEF: settings\uFF08\u547D\u540D\u7A7A\u95F4 \${CHANNEL_PACK_NS}\uFF0C\u8D26\u53F7 \${String(settingsAccounts ?? 0)}\uFF09\`);`,
  `    return settingsStore;`,
  `  }`,
  `  if (decision.backend === "file" && home !== void 0 && statePath !== void 0) {`,
  `    ctx.logger?.info?.(\`[channel-pack] \u8D26\u53F7\u72B6\u6001\u540E\u7AEF: file\uFF08\${statePath}\uFF0C\u8D26\u53F7 \${String(file.accounts)}\${explicit ? "\uFF0C\u663E\u5F0F DSH_CHANNEL_PACK_STATE_DIR" : ""}\uFF09\`);`,
  `    return new FileStore(home, statePath, ctx.logger);`,
  `  }`,
  `  if (home === void 0) {`,
  `    ctx.logger?.warn?.("[channel-pack] \u65E0\u6CD5\u5B9A\u4F4D DSH home\uFF0C\u8D26\u53F7\u5217\u8868\u4E0E\u6A21\u578B\u9ED1\u540D\u5355\u4EC5\u5B58\u5728\u4E8E\u5185\u5B58\u4E2D");`,
  `  }`,
  `  ctx.logger?.info?.(\`[channel-pack] \u8D26\u53F7\u72B6\u6001\u540E\u7AEF: memory\uFF08\u8D26\u53F7 \${String(file.accounts)}\uFF09\`);`,
  `  return new MemoryStore();`,
  `}`,
].map(text => `${text}${eol}`)

lines.splice(start, end - start + 1, ...replacement)
writeFileSync(PATH, lines.join('\n'))
console.log('store-selection patch applied')
