#!/usr/bin/env node
/**
 * Run this inside the DSH-Go Android terminal (or any Node 22.19+/24 host) before real-device
 * acceptance. It answers one question: can this runtime load the built XDPool Marvis code and
 * does it have the APIs that code uses? It never contacts the network.
 *
 *   node scripts/marvis-android-compat.mjs
 *
 * Exit 0 = every local check passed. A real upstream call is still a separate, explicit test.
 */
import { createHash, createCipheriv } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok, detail })
}

const major = Number(process.versions.node.split('.')[0] ?? 0)
check('node >= 22.19', major > 22 || (major === 22 && Number(process.versions.node.split('.')[1] ?? 0) >= 19),
  process.version)
check('arch is arm64 or x64', process.arch === 'arm64' || process.arch === 'x64', process.arch)
check('Android/DSH-Go markers visible', Boolean(process.env.ANDROID_ROOT || process.env.ANDROID_DATA) || process.platform === 'android',
  `ANDROID_ROOT=${process.env.ANDROID_ROOT ?? ''} ANDROID_DATA=${process.env.ANDROID_DATA ?? ''}`)
check('global fetch', typeof fetch === 'function')
check('AbortSignal.timeout', typeof AbortSignal?.timeout === 'function')

try {
  const iv = Buffer.alloc(16, 7)
  const cipher = createCipheriv('aes-128-cbc', Buffer.alloc(16, 1), iv)
  const out = Buffer.concat([cipher.update(Buffer.from('marvis')), cipher.final()])
  check('aes-128-cbc', out.length === 16)
} catch (error) {
  check('aes-128-cbc', false, String(error))
}
check('md5', createHash('md5').update('marvis').digest('hex').length === 32)
check('sha256', createHash('sha256').update('marvis').digest('hex').length === 64)

const libIndex = join(root, 'lib', 'index.js')
const libClient = join(root, 'lib', 'client.js')
check('built lib/index.js present', existsSync(libIndex), libIndex)
check('built lib/client.js present', existsSync(libClient), libClient)

if (existsSync(libIndex)) {
  try {
    const text = await readFile(libIndex, 'utf8')
    check('bundle readable', text.length > 100_000, `${String(text.length)} bytes`)
  } catch (error) {
    check('bundle readable', false, String(error))
  }
  try {
    // The host normally provides the DSH runtime. A failure here is a diagnostic, not a crash.
    const mod = await import(pathToFileURL(libIndex).href)
    check('index module loads', true, `${String(Object.keys(mod).length)} exports`)
  } catch (error) {
    check('index module loads', false, error instanceof Error ? error.message : String(error))
  }
}

const ok = checks.every(item => item.ok)
console.log(JSON.stringify({ ok, node: process.version, arch: process.arch, platform: process.platform, checks }, null, 2))
process.exitCode = ok ? 0 : 1
