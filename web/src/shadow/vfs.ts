export interface TarEntry {
  path: string;
  type: 'file' | 'dir';
  mode: number;
  mtimeSec: number;
  data: Uint8Array;
}

export interface VfsNodeStat {
  type: 'file' | 'dir';
  ino: number;
  size: number;
  mtimeNs: bigint;
}

export interface VfsDirEntry {
  name: string;
  type: 'file' | 'dir';
  ino: number;
}

const textDecoder = new TextDecoder();

function readCString(bytes: Uint8Array, start: number, len: number): string {
  let end = start;
  const max = Math.min(bytes.length, start + len);
  while (end < max && bytes[end] !== 0) {
    end += 1;
  }
  return textDecoder.decode(bytes.subarray(start, end));
}

function readOctal(bytes: Uint8Array, start: number, len: number): number {
  const raw = readCString(bytes, start, len).trim();
  if (raw.length === 0) {
    return 0;
  }
  return Number.parseInt(raw, 8) || 0;
}

function isZeroBlock(block: Uint8Array): boolean {
  for (let i = 0; i < block.length; i += 1) {
    if (block[i] !== 0) {
      return false;
    }
  }
  return true;
}

export async function gunzipBytes(gzBytes: Uint8Array): Promise<Uint8Array> {
  const copy = new Uint8Array(gzBytes.byteLength);
  copy.set(gzBytes);
  const stream = new Blob([copy]).stream().pipeThrough(new DecompressionStream('gzip'));
  const ab = await new Response(stream).arrayBuffer();
  return new Uint8Array(ab);
}

export function parseTar(tarBytes: Uint8Array): TarEntry[] {
  const entries: TarEntry[] = [];
  let offset = 0;
  let pendingLongName: string | null = null;

  while (offset + 512 <= tarBytes.length) {
    const header = tarBytes.subarray(offset, offset + 512);
    offset += 512;
    if (isZeroBlock(header)) {
      break;
    }

    const namePart = readCString(header, 0, 100);
    const mode = readOctal(header, 100, 8);
    const size = readOctal(header, 124, 12);
    const mtimeSec = readOctal(header, 136, 12);
    const typeFlag = header[156] === 0 ? '0' : String.fromCharCode(header[156]);
    const magic = readCString(header, 257, 6);
    const prefix = magic.startsWith('ustar') ? readCString(header, 345, 155) : '';

    const dataEnd = offset + size;
    const data = tarBytes.slice(offset, Math.min(dataEnd, tarBytes.length));
    const paddedSize = Math.ceil(size / 512) * 512;
    offset += paddedSize;

    if (typeFlag === 'L') {
      pendingLongName = textDecoder.decode(data).replace(/\0+$/, '');
      continue;
    }

    const fullPath = pendingLongName ?? (prefix ? `${prefix}/${namePart}` : namePart);
    pendingLongName = null;

    if (typeFlag === '5') {
      entries.push({
        path: fullPath,
        type: 'dir',
        mode,
        mtimeSec,
        data: new Uint8Array(0),
      });
    } else if (typeFlag === '0') {
      entries.push({
        path: fullPath,
        type: 'file',
        mode,
        mtimeSec,
        data,
      });
    }
  }

  return entries;
}

export function normalizePosixPath(rawPath: string): string {
  const parts = rawPath.split('/');
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (stack.length > 0) {
        stack.pop();
      }
      continue;
    }
    stack.push(part);
  }
  return `/${stack.join('/')}`;
}

export function joinPosixPath(base: string, rel: string): string {
  if (rel.startsWith('/')) {
    return normalizePosixPath(rel);
  }
  return normalizePosixPath(`${base}/${rel}`);
}

function parentPath(p: string): string {
  if (p === '/') return '/';
  const idx = p.lastIndexOf('/');
  return idx <= 0 ? '/' : p.slice(0, idx);
}

function baseName(p: string): string {
  if (p === '/') return '/';
  const idx = p.lastIndexOf('/');
  return p.slice(idx + 1);
}

interface InternalDirNode {
  kind: 'dir';
  ino: number;
  mtimeNs: bigint;
  children: Set<string>;
}

interface InternalFileNode {
  kind: 'file';
  ino: number;
  mtimeNs: bigint;
  data: Uint8Array;
}

type InternalNode = InternalDirNode | InternalFileNode;

export class VfsMount {
  private nextIno = 1;
  private readonly nodes = new Map<string, InternalNode>();

  constructor() {
    this.nodes.set('/', {
      kind: 'dir',
      ino: this.nextIno++,
      mtimeNs: BigInt(Date.now()) * 1_000_000n,
      children: new Set<string>(),
    });
  }

  mkdirp(dirPath: string, mtimeNs?: bigint): void {
    const norm = normalizePosixPath(dirPath);
    if (norm === '/') return;
    const parts = norm.slice(1).split('/');
    let cur = '';
    for (const part of parts) {
      const parent = cur || '/';
      cur = `${cur}/${part}`;
      const existing = this.nodes.get(cur);
      if (!existing) {
        const ts = mtimeNs ?? BigInt(Date.now()) * 1_000_000n;
        this.nodes.set(cur, {
          kind: 'dir',
          ino: this.nextIno++,
          mtimeNs: ts,
          children: new Set<string>(),
        });
        const parentNode = this.nodes.get(parent);
        if (parentNode && parentNode.kind === 'dir') {
          parentNode.children.add(part);
        }
      } else if (existing.kind !== 'dir') {
        throw new Error(`Cannot mkdirp over file: ${cur}`);
      }
    }
  }

  mountTar(mountPoint: string, entries: TarEntry[]): void {
    const root = normalizePosixPath(mountPoint);
    this.mkdirp(root);
    for (const entry of entries) {
      const cleaned = entry.path.replace(/^\.\/+/, '').replace(/\/+$/, '');
      if (!cleaned || cleaned === '.') continue;
      const targetPath = joinPosixPath(root, cleaned);
      const mtimeNs = BigInt(Math.max(0, entry.mtimeSec)) * 1_000_000_000n;
      if (entry.type === 'dir') {
        this.mkdirp(targetPath, mtimeNs);
      } else {
        this.writeFile(targetPath, entry.data, mtimeNs);
      }
    }
  }

  writeFile(filePath: string, data: Uint8Array, mtimeNs?: bigint): void {
    const norm = normalizePosixPath(filePath);
    const parent = parentPath(norm);
    this.mkdirp(parent);
    const parentNode = this.nodes.get(parent);
    if (!parentNode || parentNode.kind !== 'dir') {
      throw new Error(`Parent is not a directory: ${parent}`);
    }
    const existing = this.nodes.get(norm);
    const ts = mtimeNs ?? BigInt(Date.now()) * 1_000_000n;
    if (existing && existing.kind === 'dir') {
      throw new Error(`Cannot write file over directory: ${norm}`);
    }
    if (existing && existing.kind === 'file') {
      existing.data = data.slice();
      existing.mtimeNs = ts;
    } else {
      this.nodes.set(norm, {
        kind: 'file',
        ino: this.nextIno++,
        mtimeNs: ts,
        data: data.slice(),
      });
      parentNode.children.add(baseName(norm));
    }
  }

  readFile(filePath: string): Uint8Array {
    const norm = normalizePosixPath(filePath);
    const node = this.nodes.get(norm);
    if (!node || node.kind !== 'file') {
      throw new Error(`File not found: ${norm}`);
    }
    return node.data;
  }

  readFileSlice(filePath: string, offset: number, length: number): Uint8Array {
    const data = this.readFile(filePath);
    if (offset >= data.length || length <= 0) {
      return new Uint8Array(0);
    }
    return data.subarray(offset, Math.min(data.length, offset + length));
  }

  writeFileAt(filePath: string, offset: number, chunk: Uint8Array): number {
    const norm = normalizePosixPath(filePath);
    const node = this.nodes.get(norm);
    if (!node || node.kind !== 'file') {
      throw new Error(`File not found: ${norm}`);
    }
    const end = offset + chunk.length;
    if (end > node.data.length) {
      const grown = new Uint8Array(end);
      grown.set(node.data, 0);
      node.data = grown;
    }
    node.data.set(chunk, offset);
    node.mtimeNs = BigInt(Date.now()) * 1_000_000n;
    return chunk.length;
  }

  truncateFile(filePath: string, newSize: number): void {
    const norm = normalizePosixPath(filePath);
    const node = this.nodes.get(norm);
    if (!node || node.kind !== 'file') {
      throw new Error(`File not found: ${norm}`);
    }
    if (newSize === node.data.length) return;
    if (newSize < node.data.length) {
      node.data = node.data.slice(0, newSize);
    } else {
      const grown = new Uint8Array(newSize);
      grown.set(node.data, 0);
      node.data = grown;
    }
    node.mtimeNs = BigInt(Date.now()) * 1_000_000n;
  }

  stat(targetPath: string): VfsNodeStat | null {
    const norm = normalizePosixPath(targetPath);
    const node = this.nodes.get(norm);
    if (!node) return null;
    return {
      type: node.kind,
      ino: node.ino,
      size: node.kind === 'file' ? node.data.length : 0,
      mtimeNs: node.mtimeNs,
    };
  }

  readdir(dirPath: string): VfsDirEntry[] {
    const norm = normalizePosixPath(dirPath);
    const node = this.nodes.get(norm);
    if (!node || node.kind !== 'dir') {
      throw new Error(`Not a directory: ${norm}`);
    }
    const out: VfsDirEntry[] = [];
    for (const name of node.children) {
      const childPath = norm === '/' ? `/${name}` : `${norm}/${name}`;
      const child = this.nodes.get(childPath);
      if (child) {
        out.push({ name, type: child.kind, ino: child.ino });
      }
    }
    return out;
  }

  unlink(filePath: string): 'ok' | 'enoent' | 'eisdir' {
    const norm = normalizePosixPath(filePath);
    const node = this.nodes.get(norm);
    if (!node) return 'enoent';
    if (node.kind === 'dir') return 'eisdir';
    this.nodes.delete(norm);
    const parentNode = this.nodes.get(parentPath(norm));
    if (parentNode && parentNode.kind === 'dir') {
      parentNode.children.delete(baseName(norm));
    }
    return 'ok';
  }

  rmdir(dirPath: string): 'ok' | 'enoent' | 'enotdir' | 'enotempty' {
    const norm = normalizePosixPath(dirPath);
    if (norm === '/') return 'enotempty';
    const node = this.nodes.get(norm);
    if (!node) return 'enoent';
    if (node.kind !== 'dir') return 'enotdir';
    if (node.children.size > 0) return 'enotempty';
    this.nodes.delete(norm);
    const parentNode = this.nodes.get(parentPath(norm));
    if (parentNode && parentNode.kind === 'dir') {
      parentNode.children.delete(baseName(norm));
    }
    return 'ok';
  }

  rename(oldPath: string, newPath: string): 'ok' | 'enoent' | 'eisdir' {
    const oldNorm = normalizePosixPath(oldPath);
    const newNorm = normalizePosixPath(newPath);
    if (oldNorm === newNorm) return 'ok';
    const oldNode = this.nodes.get(oldNorm);
    if (!oldNode) return 'enoent';
    const newParent = this.nodes.get(parentPath(newNorm));
    if (!newParent || newParent.kind !== 'dir') return 'enoent';

    if (oldNode.kind === 'file') {
      const existingNew = this.nodes.get(newNorm);
      if (existingNew && existingNew.kind === 'dir') return 'eisdir';
      this.nodes.delete(oldNorm);
      const oldParent = this.nodes.get(parentPath(oldNorm));
      if (oldParent && oldParent.kind === 'dir') {
        oldParent.children.delete(baseName(oldNorm));
      }
      this.nodes.set(newNorm, oldNode);
      newParent.children.add(baseName(newNorm));
      return 'ok';
    }

    // Move directory subtree
    const oldPrefix = oldNorm === '/' ? '/' : `${oldNorm}/`;
    const movedEntries: Array<[string, InternalNode]> = [];
    for (const [k, v] of this.nodes) {
      if (k === oldNorm || k.startsWith(oldPrefix)) {
        movedEntries.push([k, v]);
      }
    }
    for (const [k] of movedEntries) {
      this.nodes.delete(k);
    }
    const oldParent = this.nodes.get(parentPath(oldNorm));
    if (oldParent && oldParent.kind === 'dir') {
      oldParent.children.delete(baseName(oldNorm));
    }
    for (const [k, v] of movedEntries) {
      const suffix = k.slice(oldNorm.length);
      this.nodes.set(`${newNorm}${suffix}`, v);
    }
    newParent.children.add(baseName(newNorm));
    return 'ok';
  }
}
