import { join } from 'node:path'

import { VfsError } from '@preventive/vfs'

// A host's directory as deptree reads a project: by paths from its root.
export function projectView(host, root) {
  const at = (p) => (p === '/' ? root : join(root, p))
  const typeOf = (st) => (st.isDirectory() ? 'directory' : st.isFile() ? 'file' : 'other')
  const stat = (p) => {
    const st = host.stat(at(p))
    if (st === null) throw new VfsError('ENOENT', p)
    return st
  }
  return {
    readdir: (p) => host.readdir(at(p)).map((d) => d.name),
    lstat(p) {
      if (host.readlink(at(p)) !== null) return { type: 'symlink', mode: 0o777 }
      const st = stat(p)
      return { type: typeOf(st), mode: st.mode & 0o777 }
    },
    stat: (p) => ({ type: typeOf(stat(p)) }),
    readFile: (p) => host.readFile(at(p)),
  }
}
