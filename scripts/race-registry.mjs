// Прогон конкуренции записей в реестр планов: N процессов пишут один файл реестра.
// Использование: node scripts/race-registry.mjs <абсолютный путь до lib/state.js> [писателей] [записей на писателя]
// Замер на 0.3.17 (замок + CAS): 4x8 -> 32/32, 8x10 -> 80/80, 12x12 -> 144/144, коды выходов 0.
// Замер до починки (read-modify-write без проверки версии): 4x8 -> 8 записей из 32, три писателя падают.
// Реестр задаётся переменной STEPFLOW_REGISTRY_FILE во временном каталоге: реальный $DSH_HOME не трогается.
// Конкуренция за реестр: N процессов пишут один файл реестра одновременно.
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = mkdtempSync(join(tmpdir(), 'stepflow-race-'))
const regFile = join(root, 'plans.json')
const statePath = process.argv[2]
const writers = Number(process.argv[3] ?? 4)
const perWriter = Number(process.argv[4] ?? 8)

const childSource = `
import { pathToFileURL } from 'node:url'
const s = await import(pathToFileURL(process.argv[2]).href)
const tag = process.argv[3]
const n = Number(process.argv[4])
for (let i = 0; i < n; i += 1) {
  s.registerPlan({ planId: \`\${tag}-\${i}\`, workspace: 'C:/ws/' + tag + '-' + i, plannerSessionId: \`\${tag}-p\${i}\` })
}
`
const child = join(root, 'child.mjs')
writeFileSync(child, childSource, 'utf8')

const kids = []
for (let w = 0; w < writers; w += 1) {
  const tag = String.fromCharCode(65 + w)
  kids.push(new Promise((resolve) => {
    const p = spawn(process.execPath, [child, statePath, tag, String(perWriter)], {
      stdio: 'ignore',
      env: { ...process.env, STEPFLOW_REGISTRY_FILE: regFile },
    })
    p.on('exit', (code) => resolve({ tag, code }))
  }))
}
const exits = await Promise.all(kids)
const registry = JSON.parse(readFileSync(regFile, 'utf8'))
console.log(JSON.stringify({
  writers,
  perWriter,
  expected: writers * perWriter,
  actual: registry.plans.length,
  lost: writers * perWriter - registry.plans.length,
  exits,
  registryKeys: Object.keys(registry),
}))
