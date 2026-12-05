import { mkdtemp, mkdir, readdir, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { spawn } from 'node:child_process'
import { afterEach, expect, it } from 'vitest'
import { WorkBuddyAccountPool, type WorkBuddyCredential } from '../src/accounts.ts'
import { accountStorePath } from '../src/account-store.ts'

const dirs: string[] = []
const oldHome = process.env['DSH_HOME']
afterEach(async () => {
  if (oldHome === undefined) delete process.env['DSH_HOME']
  else process.env['DSH_HOME'] = oldHome
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})
async function setup() {
  const home = await mkdtemp(join(tmpdir(), 'xd-safe-')); dirs.push(home)
  process.env['DSH_HOME'] = home
  await mkdir(join(home, '.xdpool'))
  return accountStorePath()
}
function credential(id: string): WorkBuddyCredential {
  return { uid: id, accessToken: id, refreshToken: id, expiresAtMs: Date.now() + 3600000,
    domain: '', sourcePath: `channel-pack:buddy:${id}` }
}
function pool(id: string, warnings: string[] = []) {
  const result = new WorkBuddyAccountPool({ persistent: true, authDirs: [],
    logger: { warn: (...args: unknown[]) => { warnings.push(args.map(String).join(' ')) } } })
  result.applyExternalSource(async () => [credential(id)])
  return result
}
it('preserves a partly invalid raw ledger and reports why it cannot be rewritten', async () => {
  const path = await setup()
  const raw = JSON.stringify({ version: 1, accounts: [
    { id: 'valid', label: 'valid', credential: credential('valid'), savedAtMs: 1 },
    { id: 'unreadable', credential: { futureFormat: 'must survive' } },
  ] })
  await writeFile(path, raw)
  const warnings: string[] = []
  await pool('new', warnings).scan()
  expect(await readFile(path, 'utf8')).toBe(raw)
  expect(warnings.join('\n')).toMatch(/invalid|unsafe|preserv/i)
})
it('recovers the previous validated generation and keeps the corrupt evidence', async () => {
  const path = await setup()
  await pool('first').scan()
  await pool('second').scan()
  const backup = JSON.parse(await readFile(`${path}.bak`, 'utf8'))
  expect(backup.accounts.some((a: { credential: WorkBuddyCredential }) => a.credential.uid === 'first')).toBe(true)
  await writeFile(path, '{ broken')
  const recovered = await pool('third').scan()
  expect(recovered.some(a => a.credential.uid === 'first')).toBe(true)
  /*
   * The corrupt bytes are preserved, but not left in the live path.
   *
   * Refusing to replace it kept the store permanently unwritable: the pool served from the
   * backup in memory while every new sign-in was lost on restart. The damaged generation is
   * moved aside (never deleted) so it can be inspected, and the list is rebuilt from the
   * validated backup.
   */
  const quarantined = (await readdir(dirname(path))).filter(name => name.startsWith('accounts.json.corrupt-'))
  expect(quarantined).toHaveLength(1)
  expect(await readFile(join(dirname(path), quarantined[0]!), 'utf8')).toBe('{ broken')
  expect(JSON.parse(await readFile(`${path}.bak`, 'utf8'))).toEqual(backup)
})
it('serializes two independent pool read-modify-write cycles, not just their final writes', async () => {
  const path = await setup()
  await Promise.all([pool('one').scan(), pool('two').scan()])
  const stored = JSON.parse(await readFile(path, 'utf8'))
  expect(stored.accounts.map((a: { credential: WorkBuddyCredential }) => a.credential.uid).sort()).toEqual(['one', 'two'])
})
it('does not let unchanged old memory roll back another instance token rotation', async () => {
  const path = await setup()
  const first = pool('one')
  await first.scan()
  first.applyExternalSource(async () => [])
  const second = pool('one')
  second.applyExternalSource(async () => [{ ...credential('one'), accessToken: 'rotated',
    refreshToken: 'rotated', lastRefreshAtMs: Date.now() }])
  await second.scan()
  await first.scan()
  expect(first.list()[0]!.credential.accessToken).toBe('rotated')
  expect(JSON.parse(await readFile(path, 'utf8')).accounts[0].credential.accessToken).toBe('rotated')
})
it('leaves the primary intact when its backup cannot be replaced', async () => {
  const path = await setup()
  await pool('first').scan()
  const before = await readFile(path, 'utf8')
  await mkdir(`${path}.bak`)
  const warnings: string[] = []
  await pool('second', warnings).scan()
  expect(await readFile(path, 'utf8')).toBe(before)
  expect(warnings.join(' ')).toContain('could not persist')
})
it('serializes read-modify-write across separate Node processes', async () => {
  const path = await setup()
  const counter = `${path}.counter`
  await writeFile(counter, '0')
  const moduleUrl = new URL('../src/account-store.ts', import.meta.url).href
  const script = `import {withAccountStoreTransaction} from ${JSON.stringify(moduleUrl)};
    import {readFile,writeFile} from 'node:fs/promises';
    await withAccountStoreTransaction(process.argv[1], async()=>{
      const n=Number(await readFile(process.argv[2],'utf8'));
      await new Promise(r=>setTimeout(r,100)); await writeFile(process.argv[2],String(n+1));
    });`
  const run = () => new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, path, counter], { stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', data => { stderr += String(data) })
    child.on('error', reject)
    child.on('exit', code => code === 0 ? resolve() : reject(new Error(stderr)))
  })
  await Promise.all([run(), run()])
  expect(await readFile(counter, 'utf8')).toBe('2')
})
