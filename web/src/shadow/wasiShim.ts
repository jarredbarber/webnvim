import { SabStdinChannel } from './sabStdin';
import { VfsMount, joinPosixPath, normalizePosixPath } from './vfs';

const WASI_ESUCCESS = 0;
const WASI_EAGAIN = 6;
const WASI_EBADF = 8;
const WASI_EEXIST = 20;
const WASI_EINVAL = 28;
const WASI_EISDIR = 31;
const WASI_ENOENT = 44;
const WASI_ENOTDIR = 54;
const WASI_ENOTEMPTY = 55;

const FILETYPE_CHARACTER_DEVICE = 2;
const FILETYPE_DIRECTORY = 3;
const FILETYPE_REGULAR_FILE = 4;

const OFLAG_CREAT = 1 << 0;
const OFLAG_DIRECTORY = 1 << 1;
const OFLAG_EXCL = 1 << 2;
const OFLAG_TRUNC = 1 << 3;

const FDFLAG_APPEND = 1 << 0;

const WHENCE_SET = 0;
const WHENCE_CUR = 1;
const WHENCE_END = 2;

const SUBSCRIPTION_CLOCK = 0;
const SUBSCRIPTION_FD_READ = 1;
const SUBSCRIPTION_FD_WRITE = 2;

const CLOCK_REALTIME = 0;
const CLOCK_ABSTIME = 1 << 0;

const ALL_RIGHTS = 0xffffffffffffffffn;

export class WasiExitError extends Error {
  readonly code: number;

  constructor(code: number) {
    super(`WASI process exited with code ${code}`);
    this.code = code;
  }
}

interface FdEntry {
  kind: 'stdin' | 'stdout' | 'stderr' | 'preopen' | 'dir' | 'file';
  path: string;
  offset: number;
  fdflags: number;
}

export interface ShadowWasiOptions {
  vfs: VfsMount;
  preopens: string[];
  args: string[];
  env: Record<string, string>;
  stdin: SabStdinChannel;
  onStdout: (chunk: Uint8Array) => void;
  onStderr: (chunk: Uint8Array) => void;
  onExit?: (code: number) => void;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export class ShadowWasiShim {
  private memory: WebAssembly.Memory | null = null;
  private readonly vfs: VfsMount;
  private readonly argsBytes: Uint8Array[];
  private readonly envBytes: Uint8Array[];
  private readonly stdin: SabStdinChannel;
  private readonly onStdout: (chunk: Uint8Array) => void;
  private readonly onStderr: (chunk: Uint8Array) => void;
  private readonly onExit?: (code: number) => void;
  private readonly fds = new Map<number, FdEntry>();
  private nextFd = 3;
  private readonly realtimeOriginNs: bigint;
  private readonly perfOriginMs: number;

  readonly imports: {
    env: {
      flock: (fd: number, op: number) => number;
      getpid: () => number;
      uv_utf16_length_as_wtf8: (utf16Ptr: number, utf16Len: number) => number;
      clock: () => bigint;
    };
    wasi_snapshot_preview1: {
      args_get: (argvPtr: number, argvBufPtr: number) => number;
      args_sizes_get: (argcPtr: number, argvBufSizePtr: number) => number;
      environ_get: (environPtr: number, environBufPtr: number) => number;
      environ_sizes_get: (environCountPtr: number, environBufSizePtr: number) => number;
      clock_time_get: (clockId: number, precision: bigint, timePtr: number) => number;
      fd_close: (fd: number) => number;
      fd_fdstat_get: (fd: number, bufPtr: number) => number;
      fd_filestat_get: (fd: number, bufPtr: number) => number;
      fd_filestat_set_size: (fd: number, size: bigint) => number;
      fd_pread: (fd: number, iovsPtr: number, iovsLen: number, offset: bigint, nreadPtr: number) => number;
      fd_prestat_get: (fd: number, bufPtr: number) => number;
      fd_prestat_dir_name: (fd: number, pathPtr: number, pathLen: number) => number;
      fd_pwrite: (fd: number, iovsPtr: number, iovsLen: number, offset: bigint, nwrittenPtr: number) => number;
      fd_read: (fd: number, iovsPtr: number, iovsLen: number, nreadPtr: number) => number;
      fd_readdir: (fd: number, bufPtr: number, bufLen: number, cookie: bigint, bufusedPtr: number) => number;
      fd_renumber: (fromFd: number, toFd: number) => number;
      fd_seek: (fd: number, offset: bigint, whence: number, newoffsetPtr: number) => number;
      fd_sync: (fd: number) => number;
      fd_tell: (fd: number, offsetPtr: number) => number;
      fd_write: (fd: number, iovsPtr: number, iovsLen: number, nwrittenPtr: number) => number;
      path_create_directory: (fd: number, pathPtr: number, pathLen: number) => number;
      path_filestat_get: (fd: number, flags: number, pathPtr: number, pathLen: number, bufPtr: number) => number;
      path_open: (
        dirfd: number,
        dirflags: number,
        pathPtr: number,
        pathLen: number,
        oflags: number,
        fsRightsBase: bigint,
        fsRightsInheriting: bigint,
        fdflags: number,
        openedFdPtr: number,
      ) => number;
      path_remove_directory: (fd: number, pathPtr: number, pathLen: number) => number;
      path_rename: (oldFd: number, oldPathPtr: number, oldPathLen: number, newFd: number, newPathPtr: number, newPathLen: number) => number;
      path_unlink_file: (fd: number, pathPtr: number, pathLen: number) => number;
      poll_oneoff: (inPtr: number, outPtr: number, nsubscriptions: number, neventsPtr: number) => number;
      proc_exit: (code: number) => never;
      random_get: (bufPtr: number, bufLen: number) => number;
    };
  };

  constructor(options: ShadowWasiOptions) {
    this.vfs = options.vfs;
    this.stdin = options.stdin;
    this.onStdout = options.onStdout;
    this.onStderr = options.onStderr;
    this.onExit = options.onExit;
    this.realtimeOriginNs = BigInt(Date.now()) * 1_000_000n;
    this.perfOriginMs = performance.now();

    this.argsBytes = options.args.map((arg) => textEncoder.encode(`${arg}\0`));
    this.envBytes = Object.entries(options.env).map(([k, v]) => textEncoder.encode(`${k}=${v}\0`));

    this.fds.set(0, { kind: 'stdin', path: '/dev/stdin', offset: 0, fdflags: 0 });
    this.fds.set(1, { kind: 'stdout', path: '/dev/stdout', offset: 0, fdflags: 0 });
    this.fds.set(2, { kind: 'stderr', path: '/dev/stderr', offset: 0, fdflags: 0 });

    for (const rawPreopen of options.preopens) {
      const norm = normalizePosixPath(rawPreopen);
      this.vfs.mkdirp(norm);
      this.fds.set(this.nextFd++, { kind: 'preopen', path: norm, offset: 0, fdflags: 0 });
    }

    this.imports = {
      env: {
        flock: () => 0,
        getpid: () => 1,
        uv_utf16_length_as_wtf8: (utf16Ptr: number, utf16Len: number) =>
          this.measureUtf16AsWtf8(utf16Ptr, utf16Len),
        clock: () => BigInt(Math.round(performance.now() * 1000)),
      },
      wasi_snapshot_preview1: {
        args_get: (argvPtr, argvBufPtr) => this.argsGet(argvPtr, argvBufPtr),
        args_sizes_get: (argcPtr, argvBufSizePtr) => this.argsSizesGet(argcPtr, argvBufSizePtr),
        environ_get: (environPtr, environBufPtr) => this.environGet(environPtr, environBufPtr),
        environ_sizes_get: (countPtr, bufSizePtr) => this.environSizesGet(countPtr, bufSizePtr),
        clock_time_get: (clockId, _precision, timePtr) => this.clockTimeGet(clockId, timePtr),
        fd_close: (fd) => this.fdClose(fd),
        fd_fdstat_get: (fd, bufPtr) => this.fdFdstatGet(fd, bufPtr),
        fd_filestat_get: (fd, bufPtr) => this.fdFilestatGet(fd, bufPtr),
        fd_filestat_set_size: (fd, size) => this.fdFilestatSetSize(fd, size),
        fd_pread: (fd, iovsPtr, iovsLen, offset, nreadPtr) =>
          this.fdPread(fd, iovsPtr, iovsLen, offset, nreadPtr),
        fd_prestat_get: (fd, bufPtr) => this.fdPrestatGet(fd, bufPtr),
        fd_prestat_dir_name: (fd, pathPtr, pathLen) => this.fdPrestatDirName(fd, pathPtr, pathLen),
        fd_pwrite: (fd, iovsPtr, iovsLen, offset, nwrittenPtr) =>
          this.fdPwrite(fd, iovsPtr, iovsLen, offset, nwrittenPtr),
        fd_read: (fd, iovsPtr, iovsLen, nreadPtr) => this.fdRead(fd, iovsPtr, iovsLen, nreadPtr),
        fd_readdir: (fd, bufPtr, bufLen, cookie, bufusedPtr) =>
          this.fdReaddir(fd, bufPtr, bufLen, cookie, bufusedPtr),
        fd_renumber: (fromFd, toFd) => this.fdRenumber(fromFd, toFd),
        fd_seek: (fd, offset, whence, newoffsetPtr) => this.fdSeek(fd, offset, whence, newoffsetPtr),
        fd_sync: (fd) => (this.fds.has(fd) ? WASI_ESUCCESS : WASI_EBADF),
        fd_tell: (fd, offsetPtr) => this.fdTell(fd, offsetPtr),
        fd_write: (fd, iovsPtr, iovsLen, nwrittenPtr) =>
          this.fdWrite(fd, iovsPtr, iovsLen, nwrittenPtr),
        path_create_directory: (fd, pathPtr, pathLen) => this.pathCreateDirectory(fd, pathPtr, pathLen),
        path_filestat_get: (fd, _flags, pathPtr, pathLen, bufPtr) =>
          this.pathFilestatGet(fd, pathPtr, pathLen, bufPtr),
        path_open: (
          dirfd,
          dirflags,
          pathPtr,
          pathLen,
          oflags,
          fsRightsBase,
          fsRightsInheriting,
          fdflags,
          openedFdPtr,
        ) =>
          this.pathOpen(
            dirfd,
            dirflags,
            pathPtr,
            pathLen,
            oflags,
            fsRightsBase,
            fsRightsInheriting,
            fdflags,
            openedFdPtr,
          ),
        path_remove_directory: (fd, pathPtr, pathLen) =>
          this.pathRemoveDirectory(fd, pathPtr, pathLen),
        path_rename: (oldFd, oldPathPtr, oldPathLen, newFd, newPathPtr, newPathLen) =>
          this.pathRename(oldFd, oldPathPtr, oldPathLen, newFd, newPathPtr, newPathLen),
        path_unlink_file: (fd, pathPtr, pathLen) => this.pathUnlinkFile(fd, pathPtr, pathLen),
        poll_oneoff: (inPtr, outPtr, nsubscriptions, neventsPtr) =>
          this.pollOneoff(inPtr, outPtr, nsubscriptions, neventsPtr),
        proc_exit: (code) => {
          this.onExit?.(code);
          throw new WasiExitError(code);
        },
        random_get: (bufPtr, bufLen) => this.randomGet(bufPtr, bufLen),
      },
    };
  }

  bindMemory(memory: WebAssembly.Memory): void {
    this.memory = memory;
  }

  private memView(): { view: DataView; u8: Uint8Array } {
    if (!this.memory) {
      throw new Error('WASI memory not bound');
    }
    return {
      view: new DataView(this.memory.buffer),
      u8: new Uint8Array(this.memory.buffer),
    };
  }

  private readStr(ptr: number, len: number): string {
    const { u8 } = this.memView();
    return textDecoder.decode(u8.subarray(ptr, ptr + len));
  }

  private measureUtf16AsWtf8(utf16Ptr: number, utf16Len: number): number {
    const { view } = this.memView();
    let total = 0;
    const units = utf16Len >= 0 ? utf16Len : Number.MAX_SAFE_INTEGER;
    for (let i = 0; i < units; i += 1) {
      const code = view.getUint16(utf16Ptr + i * 2, true);
      if (utf16Len < 0 && code === 0) break;
      if (code < 0x80) {
        total += 1;
      } else if (code < 0x800) {
        total += 2;
      } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < units) {
        const next = view.getUint16(utf16Ptr + (i + 1) * 2, true);
        if (next >= 0xdc00 && next <= 0xdfff) {
          total += 4;
          i += 1;
          continue;
        }
        total += 3;
      } else {
        total += 3;
      }
    }
    return total;
  }

  private nowNs(clockId: number): bigint {
    const elapsedNs = BigInt(Math.round((performance.now() - this.perfOriginMs) * 1_000_000));
    return clockId === CLOCK_REALTIME ? this.realtimeOriginNs + elapsedNs : elapsedNs;
  }

  private argsSizesGet(argcPtr: number, argvBufSizePtr: number): number {
    const { view } = this.memView();
    view.setUint32(argcPtr, this.argsBytes.length, true);
    const total = this.argsBytes.reduce((sum, b) => sum + b.length, 0);
    view.setUint32(argvBufSizePtr, total, true);
    return WASI_ESUCCESS;
  }

  private argsGet(argvPtr: number, argvBufPtr: number): number {
    const { view, u8 } = this.memView();
    let cursor = argvBufPtr;
    for (let i = 0; i < this.argsBytes.length; i += 1) {
      view.setUint32(argvPtr + i * 4, cursor, true);
      u8.set(this.argsBytes[i], cursor);
      cursor += this.argsBytes[i].length;
    }
    return WASI_ESUCCESS;
  }

  private environSizesGet(countPtr: number, bufSizePtr: number): number {
    const { view } = this.memView();
    view.setUint32(countPtr, this.envBytes.length, true);
    const total = this.envBytes.reduce((sum, b) => sum + b.length, 0);
    view.setUint32(bufSizePtr, total, true);
    return WASI_ESUCCESS;
  }

  private environGet(environPtr: number, environBufPtr: number): number {
    const { view, u8 } = this.memView();
    let cursor = environBufPtr;
    for (let i = 0; i < this.envBytes.length; i += 1) {
      view.setUint32(environPtr + i * 4, cursor, true);
      u8.set(this.envBytes[i], cursor);
      cursor += this.envBytes[i].length;
    }
    return WASI_ESUCCESS;
  }

  private clockTimeGet(clockId: number, timePtr: number): number {
    const { view } = this.memView();
    view.setBigUint64(timePtr, this.nowNs(clockId), true);
    return WASI_ESUCCESS;
  }

  private randomGet(bufPtr: number, bufLen: number): number {
    const { u8 } = this.memView();
    const target = u8.subarray(bufPtr, bufPtr + bufLen);
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      // crypto.getRandomValues rejects SharedArrayBuffer-backed views in some runtimes
      if (target.buffer instanceof ArrayBuffer) {
        crypto.getRandomValues(target);
      } else {
        const tmp = new Uint8Array(bufLen);
        crypto.getRandomValues(tmp);
        target.set(tmp);
      }
    } else {
      for (let i = 0; i < bufLen; i += 1) {
        target[i] = Math.floor(Math.random() * 256);
      }
    }
    return WASI_ESUCCESS;
  }

  private fdPrestatGet(fd: number, bufPtr: number): number {
    const entry = this.fds.get(fd);
    if (!entry || entry.kind !== 'preopen') {
      return WASI_EBADF;
    }
    const { view } = this.memView();
    const nameLen = textEncoder.encode(entry.path).length;
    view.setUint8(bufPtr, 0);
    view.setUint32(bufPtr + 4, nameLen, true);
    return WASI_ESUCCESS;
  }

  private fdPrestatDirName(fd: number, pathPtr: number, pathLen: number): number {
    const entry = this.fds.get(fd);
    if (!entry || entry.kind !== 'preopen') {
      return WASI_EBADF;
    }
    const { u8 } = this.memView();
    const bytes = textEncoder.encode(entry.path);
    u8.set(bytes.subarray(0, pathLen), pathPtr);
    return WASI_ESUCCESS;
  }

  private fdClose(fd: number): number {
    if (!this.fds.has(fd)) {
      return WASI_EBADF;
    }
    this.fds.delete(fd);
    return WASI_ESUCCESS;
  }

  private fdRenumber(fromFd: number, toFd: number): number {
    const entry = this.fds.get(fromFd);
    if (!entry) return WASI_EBADF;
    this.fds.set(toFd, entry);
    this.fds.delete(fromFd);
    return WASI_ESUCCESS;
  }

  private fdFdstatGet(fd: number, bufPtr: number): number {
    const entry = this.fds.get(fd);
    if (!entry) return WASI_EBADF;
    const { view } = this.memView();
    let filetype = FILETYPE_REGULAR_FILE;
    if (entry.kind === 'stdin' || entry.kind === 'stdout' || entry.kind === 'stderr') {
      filetype = FILETYPE_CHARACTER_DEVICE;
    } else if (entry.kind === 'preopen' || entry.kind === 'dir') {
      filetype = FILETYPE_DIRECTORY;
    }
    view.setUint8(bufPtr, filetype);
    view.setUint8(bufPtr + 1, 0);
    view.setUint16(bufPtr + 2, entry.fdflags, true);
    view.setUint32(bufPtr + 4, 0, true);
    view.setBigUint64(bufPtr + 8, ALL_RIGHTS, true);
    view.setBigUint64(bufPtr + 16, ALL_RIGHTS, true);
    return WASI_ESUCCESS;
  }

  private writeFilestat(
    bufPtr: number,
    ino: number,
    filetype: number,
    size: number,
    mtimeNs: bigint,
  ): void {
    const { view } = this.memView();
    view.setBigUint64(bufPtr, 1n, true);
    view.setBigUint64(bufPtr + 8, BigInt(ino), true);
    view.setUint8(bufPtr + 16, filetype);
    view.setBigUint64(bufPtr + 24, 1n, true);
    view.setBigUint64(bufPtr + 32, BigInt(size), true);
    view.setBigUint64(bufPtr + 40, mtimeNs, true);
    view.setBigUint64(bufPtr + 48, mtimeNs, true);
    view.setBigUint64(bufPtr + 56, mtimeNs, true);
  }

  private fdFilestatGet(fd: number, bufPtr: number): number {
    const entry = this.fds.get(fd);
    if (!entry) return WASI_EBADF;
    if (entry.kind === 'stdin' || entry.kind === 'stdout' || entry.kind === 'stderr') {
      this.writeFilestat(bufPtr, fd + 1, FILETYPE_CHARACTER_DEVICE, 0, 0n);
      return WASI_ESUCCESS;
    }
    const stat = this.vfs.stat(entry.path);
    if (!stat) return WASI_EBADF;
    this.writeFilestat(
      bufPtr,
      stat.ino,
      stat.type === 'dir' ? FILETYPE_DIRECTORY : FILETYPE_REGULAR_FILE,
      stat.size,
      stat.mtimeNs,
    );
    return WASI_ESUCCESS;
  }

  private fdFilestatSetSize(fd: number, size: bigint): number {
    const entry = this.fds.get(fd);
    if (!entry) return WASI_EBADF;
    if (entry.kind !== 'file') return WASI_EINVAL;
    this.vfs.truncateFile(entry.path, Number(size));
    return WASI_ESUCCESS;
  }

  private fdRead(fd: number, iovsPtr: number, iovsLen: number, nreadPtr: number): number {
    const entry = this.fds.get(fd);
    if (!entry) return WASI_EBADF;
    if (entry.kind === 'dir' || entry.kind === 'preopen') return WASI_EISDIR;

    const { view, u8 } = this.memView();
    let totalRead = 0;

    if (entry.kind === 'stdin') {
      for (let i = 0; i < iovsLen; i += 1) {
        const ptr = view.getUint32(iovsPtr + i * 8, true);
        const len = view.getUint32(iovsPtr + i * 8 + 4, true);
        if (len === 0) continue;
        const chunk = this.stdin.read(len);
        if (chunk === null) {
          break;
        }
        if (chunk.length === 0) {
          if (totalRead === 0) {
            view.setUint32(nreadPtr, 0, true);
            return WASI_EAGAIN;
          }
          break;
        }
        u8.set(chunk, ptr);
        totalRead += chunk.length;
        if (chunk.length < len) break;
      }
      view.setUint32(nreadPtr, totalRead, true);
      return WASI_ESUCCESS;
    }

    if (entry.kind !== 'file') {
      return WASI_EBADF;
    }

    for (let i = 0; i < iovsLen; i += 1) {
      const ptr = view.getUint32(iovsPtr + i * 8, true);
      const len = view.getUint32(iovsPtr + i * 8 + 4, true);
      if (len === 0) continue;
      const slice = this.vfs.readFileSlice(entry.path, entry.offset, len);
      if (slice.length === 0) break;
      u8.set(slice, ptr);
      entry.offset += slice.length;
      totalRead += slice.length;
      if (slice.length < len) break;
    }
    view.setUint32(nreadPtr, totalRead, true);
    return WASI_ESUCCESS;
  }

  private fdPread(
    fd: number,
    iovsPtr: number,
    iovsLen: number,
    offset: bigint,
    nreadPtr: number,
  ): number {
    const entry = this.fds.get(fd);
    if (!entry) return WASI_EBADF;
    if (entry.kind !== 'file') return WASI_EINVAL;
    const { view, u8 } = this.memView();
    let cursor = Number(offset);
    let totalRead = 0;
    for (let i = 0; i < iovsLen; i += 1) {
      const ptr = view.getUint32(iovsPtr + i * 8, true);
      const len = view.getUint32(iovsPtr + i * 8 + 4, true);
      if (len === 0) continue;
      const slice = this.vfs.readFileSlice(entry.path, cursor, len);
      if (slice.length === 0) break;
      u8.set(slice, ptr);
      cursor += slice.length;
      totalRead += slice.length;
      if (slice.length < len) break;
    }
    view.setUint32(nreadPtr, totalRead, true);
    return WASI_ESUCCESS;
  }

  private fdWrite(fd: number, iovsPtr: number, iovsLen: number, nwrittenPtr: number): number {
    const entry = this.fds.get(fd);
    if (!entry) return WASI_EBADF;
    if (entry.kind === 'dir' || entry.kind === 'preopen') return WASI_EISDIR;

    const { view, u8 } = this.memView();
    let totalWritten = 0;
    for (let i = 0; i < iovsLen; i += 1) {
      const ptr = view.getUint32(iovsPtr + i * 8, true);
      const len = view.getUint32(iovsPtr + i * 8 + 4, true);
      if (len === 0) continue;
      const chunk = u8.subarray(ptr, ptr + len);
      if (entry.kind === 'stdout') {
        this.onStdout(chunk);
      } else if (entry.kind === 'stderr') {
        this.onStderr(chunk);
      } else if (entry.kind === 'file') {
        if ((entry.fdflags & FDFLAG_APPEND) !== 0) {
          const stat = this.vfs.stat(entry.path);
          entry.offset = stat ? stat.size : entry.offset;
        }
        this.vfs.writeFileAt(entry.path, entry.offset, chunk);
        entry.offset += len;
      } else {
        return WASI_EBADF;
      }
      totalWritten += len;
    }
    view.setUint32(nwrittenPtr, totalWritten, true);
    return WASI_ESUCCESS;
  }

  private fdPwrite(
    fd: number,
    iovsPtr: number,
    iovsLen: number,
    offset: bigint,
    nwrittenPtr: number,
  ): number {
    const entry = this.fds.get(fd);
    if (!entry) return WASI_EBADF;
    if (entry.kind !== 'file') return WASI_EINVAL;
    const { view, u8 } = this.memView();
    let cursor = Number(offset);
    let totalWritten = 0;
    for (let i = 0; i < iovsLen; i += 1) {
      const ptr = view.getUint32(iovsPtr + i * 8, true);
      const len = view.getUint32(iovsPtr + i * 8 + 4, true);
      if (len === 0) continue;
      this.vfs.writeFileAt(entry.path, cursor, u8.subarray(ptr, ptr + len));
      cursor += len;
      totalWritten += len;
    }
    view.setUint32(nwrittenPtr, totalWritten, true);
    return WASI_ESUCCESS;
  }

  private fdSeek(fd: number, offset: bigint, whence: number, newoffsetPtr: number): number {
    const entry = this.fds.get(fd);
    if (!entry) return WASI_EBADF;
    if (entry.kind !== 'file') return WASI_EINVAL;
    const stat = this.vfs.stat(entry.path);
    const size = stat ? stat.size : 0;
    const delta = Number(offset);
    let next = entry.offset;
    if (whence === WHENCE_SET) {
      next = delta;
    } else if (whence === WHENCE_CUR) {
      next = entry.offset + delta;
    } else if (whence === WHENCE_END) {
      next = size + delta;
    } else {
      return WASI_EINVAL;
    }
    if (next < 0) return WASI_EINVAL;
    entry.offset = next;
    const { view } = this.memView();
    view.setBigUint64(newoffsetPtr, BigInt(next), true);
    return WASI_ESUCCESS;
  }

  private fdTell(fd: number, offsetPtr: number): number {
    const entry = this.fds.get(fd);
    if (!entry) return WASI_EBADF;
    if (entry.kind !== 'file') return WASI_EINVAL;
    const { view } = this.memView();
    view.setBigUint64(offsetPtr, BigInt(entry.offset), true);
    return WASI_ESUCCESS;
  }

  private fdReaddir(
    fd: number,
    bufPtr: number,
    bufLen: number,
    cookie: bigint,
    bufusedPtr: number,
  ): number {
    const entry = this.fds.get(fd);
    if (!entry) return WASI_EBADF;
    if (entry.kind !== 'dir' && entry.kind !== 'preopen') return WASI_ENOTDIR;

    const { view, u8 } = this.memView();
    const entries = this.vfs.readdir(entry.path);
    let written = 0;
    const startIdx = Number(cookie);

    for (let i = startIdx; i < entries.length; i += 1) {
      if (written >= bufLen) break;
      const item = entries[i];
      const nameBytes = textEncoder.encode(item.name);
      const recLen = 24 + nameBytes.length;
      const rec = new Uint8Array(recLen);
      const recView = new DataView(rec.buffer);
      recView.setBigUint64(0, BigInt(i + 1), true);
      recView.setBigUint64(8, BigInt(item.ino), true);
      recView.setUint32(16, nameBytes.length, true);
      recView.setUint8(20, item.type === 'dir' ? FILETYPE_DIRECTORY : FILETYPE_REGULAR_FILE);
      rec.set(nameBytes, 24);

      const copyLen = Math.min(recLen, bufLen - written);
      u8.set(rec.subarray(0, copyLen), bufPtr + written);
      written += copyLen;
    }

    view.setUint32(bufusedPtr, written, true);
    return WASI_ESUCCESS;
  }

  private resolveFromFd(dirfd: number, pathPtr: number, pathLen: number): string | null {
    const base = this.fds.get(dirfd);
    if (!base || (base.kind !== 'preopen' && base.kind !== 'dir')) {
      return null;
    }
    const rel = this.readStr(pathPtr, pathLen);
    return joinPosixPath(base.path, rel);
  }

  private pathFilestatGet(dirfd: number, pathPtr: number, pathLen: number, bufPtr: number): number {
    const fullPath = this.resolveFromFd(dirfd, pathPtr, pathLen);
    if (!fullPath) return WASI_EBADF;
    const stat = this.vfs.stat(fullPath);
    if (!stat) return WASI_ENOENT;
    this.writeFilestat(
      bufPtr,
      stat.ino,
      stat.type === 'dir' ? FILETYPE_DIRECTORY : FILETYPE_REGULAR_FILE,
      stat.size,
      stat.mtimeNs,
    );
    return WASI_ESUCCESS;
  }

  private pathOpen(
    dirfd: number,
    _dirflags: number,
    pathPtr: number,
    pathLen: number,
    oflags: number,
    _fsRightsBase: bigint,
    _fsRightsInheriting: bigint,
    fdflags: number,
    openedFdPtr: number,
  ): number {
    const fullPath = this.resolveFromFd(dirfd, pathPtr, pathLen);
    if (!fullPath) return WASI_EBADF;

    let stat = this.vfs.stat(fullPath);
    const wantsCreat = (oflags & OFLAG_CREAT) !== 0;
    const wantsDir = (oflags & OFLAG_DIRECTORY) !== 0;
    const wantsExcl = (oflags & OFLAG_EXCL) !== 0;
    const wantsTrunc = (oflags & OFLAG_TRUNC) !== 0;

    if (stat && wantsCreat && wantsExcl) {
      return WASI_EEXIST;
    }
    if (!stat) {
      if (!wantsCreat) return WASI_ENOENT;
      try {
        this.vfs.writeFile(fullPath, new Uint8Array(0));
      } catch {
        return WASI_ENOENT;
      }
      stat = this.vfs.stat(fullPath);
      if (!stat) return WASI_ENOENT;
    }

    if (wantsDir && stat.type !== 'dir') {
      return WASI_ENOTDIR;
    }
    if (stat.type === 'file' && wantsTrunc) {
      this.vfs.truncateFile(fullPath, 0);
    }

    const newFd = this.nextFd++;
    this.fds.set(newFd, {
      kind: stat.type === 'dir' ? 'dir' : 'file',
      path: fullPath,
      offset: 0,
      fdflags,
    });
    const { view } = this.memView();
    view.setUint32(openedFdPtr, newFd, true);
    return WASI_ESUCCESS;
  }

  private pathCreateDirectory(dirfd: number, pathPtr: number, pathLen: number): number {
    const fullPath = this.resolveFromFd(dirfd, pathPtr, pathLen);
    if (!fullPath) return WASI_EBADF;
    if (this.vfs.stat(fullPath)) return WASI_EEXIST;
    try {
      this.vfs.mkdirp(fullPath);
      return WASI_ESUCCESS;
    } catch {
      return WASI_ENOENT;
    }
  }

  private pathRemoveDirectory(dirfd: number, pathPtr: number, pathLen: number): number {
    const fullPath = this.resolveFromFd(dirfd, pathPtr, pathLen);
    if (!fullPath) return WASI_EBADF;
    const res = this.vfs.rmdir(fullPath);
    if (res === 'ok') return WASI_ESUCCESS;
    if (res === 'enotdir') return WASI_ENOTDIR;
    if (res === 'enotempty') return WASI_ENOTEMPTY;
    return WASI_ENOENT;
  }

  private pathUnlinkFile(dirfd: number, pathPtr: number, pathLen: number): number {
    const fullPath = this.resolveFromFd(dirfd, pathPtr, pathLen);
    if (!fullPath) return WASI_EBADF;
    const res = this.vfs.unlink(fullPath);
    if (res === 'ok') return WASI_ESUCCESS;
    if (res === 'eisdir') return WASI_EISDIR;
    return WASI_ENOENT;
  }

  private pathRename(
    oldFd: number,
    oldPathPtr: number,
    oldPathLen: number,
    newFd: number,
    newPathPtr: number,
    newPathLen: number,
  ): number {
    const oldFull = this.resolveFromFd(oldFd, oldPathPtr, oldPathLen);
    const newFull = this.resolveFromFd(newFd, newPathPtr, newPathLen);
    if (!oldFull || !newFull) return WASI_EBADF;
    const res = this.vfs.rename(oldFull, newFull);
    if (res === 'ok') return WASI_ESUCCESS;
    if (res === 'eisdir') return WASI_EISDIR;
    return WASI_ENOENT;
  }

  private pollOneoff(
    inPtr: number,
    outPtr: number,
    nsubscriptions: number,
    neventsPtr: number,
  ): number {
    const { view } = this.memView();
    if (nsubscriptions === 0) {
      view.setUint32(neventsPtr, 0, true);
      return WASI_ESUCCESS;
    }

    interface ClockSub {
      userdata: bigint;
      targetNs: bigint;
      clockId: number;
    }
    interface FdSub {
      userdata: bigint;
      tag: number;
      fd: number;
    }

    const clocks: ClockSub[] = [];
    const fdSubs: FdSub[] = [];

    for (let i = 0; i < nsubscriptions; i += 1) {
      const base = inPtr + i * 48;
      const userdata = view.getBigUint64(base, true);
      const tag = view.getUint8(base + 8);
      if (tag === SUBSCRIPTION_CLOCK) {
        const clockId = view.getUint32(base + 16, true);
        const timeout = view.getBigUint64(base + 24, true);
        const flags = view.getUint16(base + 40, true);
        const now = this.nowNs(clockId);
        const targetNs = (flags & CLOCK_ABSTIME) !== 0 ? timeout : now + timeout;
        clocks.push({ userdata, targetNs, clockId });
      } else if (tag === SUBSCRIPTION_FD_READ || tag === SUBSCRIPTION_FD_WRITE) {
        const fd = view.getUint32(base + 16, true);
        fdSubs.push({ userdata, tag, fd });
      }
    }

    const emitReadyEvents = (): number => {
      let count = 0;
      const writeEvent = (
        userdata: bigint,
        err: number,
        type: number,
        nbytes: bigint,
      ): void => {
        const evBase = outPtr + count * 32;
        view.setBigUint64(evBase, userdata, true);
        view.setUint16(evBase + 8, err, true);
        view.setUint8(evBase + 10, type);
        view.setBigUint64(evBase + 16, nbytes, true);
        view.setUint16(evBase + 24, 0, true);
        count += 1;
      };

      for (const sub of fdSubs) {
        const entry = this.fds.get(sub.fd);
        if (!entry) {
          writeEvent(sub.userdata, WASI_EBADF, sub.tag, 0n);
          continue;
        }
        if (sub.tag === SUBSCRIPTION_FD_READ) {
          if (entry.kind === 'stdin') {
            const avail = this.stdin.availableBytes();
            if (avail > 0 || this.stdin.isClosed()) {
              writeEvent(sub.userdata, WASI_ESUCCESS, SUBSCRIPTION_FD_READ, BigInt(avail));
            }
          } else if (entry.kind === 'file') {
            const stat = this.vfs.stat(entry.path);
            const rem = Math.max(0, (stat?.size ?? 0) - entry.offset);
            writeEvent(sub.userdata, WASI_ESUCCESS, SUBSCRIPTION_FD_READ, BigInt(rem));
          }
        } else if (sub.tag === SUBSCRIPTION_FD_WRITE) {
          writeEvent(sub.userdata, WASI_ESUCCESS, SUBSCRIPTION_FD_WRITE, 4096n);
        }
      }

      for (const c of clocks) {
        if (this.nowNs(c.clockId) >= c.targetNs) {
          writeEvent(c.userdata, WASI_ESUCCESS, SUBSCRIPTION_CLOCK, 0n);
        }
      }
      return count;
    };

    let ready = emitReadyEvents();
    while (ready === 0) {
      let minWaitMs: number | undefined;
      for (const c of clocks) {
        const remNs = c.targetNs - this.nowNs(c.clockId);
        const remMs = remNs <= 0n ? 0 : Math.ceil(Number(remNs) / 1_000_000);
        if (minWaitMs === undefined || remMs < minWaitMs) {
          minWaitMs = remMs;
        }
      }

      const watchesStdin = fdSubs.some((s) => s.tag === SUBSCRIPTION_FD_READ && s.fd === 0);
      if (watchesStdin) {
        this.stdin.waitForReadable(minWaitMs);
      } else if (minWaitMs !== undefined && minWaitMs > 0) {
        const dummy = new Int32Array(new SharedArrayBuffer(4));
        Atomics.wait(dummy, 0, 0, minWaitMs);
      } else {
        break;
      }

      ready = emitReadyEvents();
    }

    view.setUint32(neventsPtr, ready, true);
    return WASI_ESUCCESS;
  }
}
