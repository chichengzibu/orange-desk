/**
 * Fetch the cloudflared binary for packaging so released installers ship it
 * and users never need a runtime download (the runtime fallback stays for
 * dev builds). Bins land in packages/desktop/resources/cloudflared/ (gitignored).
 *
 * Usage: node scripts/fetch-cloudflared.mjs [--platform win|mac|linux] [--arch x64|arm64]
 * Defaults to the current host platform/arch.
 */
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const outDir = join(root, 'packages', 'desktop', 'resources', 'cloudflared')
const RELEASES = 'https://github.com/cloudflare/cloudflared/releases/latest/download'

function arg(name, fallback) {
  const idx = process.argv.indexOf('--' + name)
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback
}

const platformArg = arg('platform', process.platform)
const archArg = arg('arch', process.arch)

function assetFor(platform, arch) {
  if (platform === 'win32' || platform === 'win') {
    return { fileName: 'cloudflared.exe', url: `${RELEASES}/cloudflared-windows-amd64.exe`, archive: false, subdir: '' }
  }
  if (platform === 'linux') {
    return { fileName: 'cloudflared', url: `${RELEASES}/cloudflared-linux-amd64`, archive: false, subdir: '' }
  }
  if (platform === 'darwin' || platform === 'mac') {
    const darwinArch = arch === 'arm64' ? 'arm64' : 'amd64'
    return {
      fileName: 'cloudflared',
      url: `${RELEASES}/cloudflared-darwin-${darwinArch}.tgz`,
      archive: true,
      subdir: `darwin-${darwinArch}`,
    }
  }
  throw new Error(`Unsupported platform: ${platform}`)
}

async function download(url, target) {
  const response = await fetch(url, { redirect: 'follow' })
  if (!response.ok) throw new Error(`Download failed: HTTP ${response.status} (${url})`)
  writeFileSync(target, Buffer.from(await response.arrayBuffer()))
}

async function main() {
  const asset = assetFor(platformArg, archArg)
  const destDir = asset.subdir ? join(outDir, asset.subdir) : outDir
  const target = join(destDir, asset.fileName)
  mkdirSync(destDir, { recursive: true })
  if (existsSync(target)) {
    console.log(`cloudflared already present: ${target}`)
  } else {
    console.log(`Downloading cloudflared (${asset.url}) -> ${target}`)
    if (asset.archive) {
      const archivePath = join(destDir, 'cloudflared.tgz')
      await download(asset.url, archivePath)
      await execFileAsync('tar', ['-xzf', archivePath, '-C', destDir])
      if (!existsSync(target)) throw new Error('cloudflared not found after extraction')
    } else {
      await download(asset.url, target)
    }
  }
  // Ship the Apache-2.0 license alongside the binary (best effort).
  const licensePath = join(outDir, 'LICENSE')
  if (!existsSync(licensePath)) {
    try {
      await download('https://raw.githubusercontent.com/cloudflare/cloudflared/master/LICENSE', licensePath)
    } catch {
      console.warn('Could not fetch cloudflared LICENSE; continuing without it')
    }
  }
  console.log('cloudflared ready for packaging')
}

await main()
