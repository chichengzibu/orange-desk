// 构建网页/移动控制端：esbuild 把 packages/web/src 打成单文件浏览器包。
// 无 npm 环境下可用仓库自带 Electron 当 Node 运行：
//   ELECTRON_RUN_AS_NODE=1 electron.exe scripts/build-web.mjs
import { build } from 'esbuild'
import { mkdirSync, copyFileSync, rmSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const rootDir = dirname(dirname(fileURLToPath(import.meta.url)))
const webDir = join(rootDir, 'packages', 'web')
const outDir = join(webDir, 'dist')

rmSync(outDir, { recursive: true, force: true })
mkdirSync(outDir, { recursive: true })

await build({
  entryPoints: [join(webDir, 'src', 'main.ts')],
  outfile: join(outDir, 'app.js'),
  bundle: true,
  minify: true,
  format: 'iife',
  target: ['chrome100', 'safari15'],
  sourcemap: false,
  logLevel: 'info',
})

copyFileSync(join(webDir, 'index.html'), join(outDir, 'index.html'))
copyFileSync(join(webDir, 'manifest.webmanifest'), join(outDir, 'manifest.webmanifest'))
// PWA 图标复用桌面端图标资产（make-icons.mjs 从 1024 源图派生）。
const desktopAssets = join(rootDir, 'packages', 'desktop', 'assets')
for (const icon of ['icon-192.png', 'icon-512.png']) {
  const source = join(desktopAssets, icon)
  if (existsSync(source)) copyFileSync(source, join(outDir, icon))
  else console.warn(`缺少图标 ${source}，先运行 make-icons.mjs`)
}
console.log('web build ok:', join(outDir, 'app.js'))
