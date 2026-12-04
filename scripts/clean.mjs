import { rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const targets = [
  'packages/shared/dist',
  'packages/signaling/dist',
  'packages/desktop/dist',
  'packages/desktop/out',
]

for (const target of targets) {
  await rm(resolve(root, target), { recursive: true, force: true })
  console.log(`已清理 ${target}`)
}
