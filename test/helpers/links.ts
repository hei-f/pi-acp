import assert from 'node:assert/strict'
import fs, { realpathSync, symlinkSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { basename, dirname, join } from 'node:path'
import type { TestContext } from 'node:test'

export function directoryLink(target: string, link: string): void {
  symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir')
}

// Windows can redirect a directory without the privilege needed for file symlinks.
export function linkedFile(target: string, link: string): string {
  if (process.platform !== 'win32') {
    symlinkSync(target, link)
    return link
  }
  directoryLink(dirname(target), link)
  return join(link, basename(target))
}

export function linkStatusFile(t: TestContext, target: string, dir: string): void {
  const link = join(dir, 'status.json')
  try {
    symlinkSync(target, link)
  } catch (error) {
    if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error
    // The status filename is fixed. Simulate only its resolution when Windows denies file links.
    const original = realpathSync
    const canonicalLink = join(original(dir), 'status.json')
    let resolved = false
    const mock = t.mock.method(fs, 'realpathSync', (path: fs.PathLike, options?: unknown) => {
      if (path !== canonicalLink) return Reflect.apply(original, fs, [path, options])
      resolved = true
      return original(target)
    })
    syncBuiltinESMExports()
    t.after(() => {
      mock.mock.restore()
      syncBuiltinESMExports()
      assert.ok(resolved, 'the status reader must resolve the redirected file')
    })
  }
}
