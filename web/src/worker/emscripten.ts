/** The parts of the Emscripten module and filesystem API that the worker uses. */

export interface FsNode {
  id: number;
  name: string;
  mode: number;
  rdev: number;
  parent: FsNode;
  mtime?: Date;
  node_ops: unknown;
  stream_ops: unknown;
}

export interface FsStream {
  fd: number;
  node: FsNode;
  path: string;
  position: number;
  isAppend: boolean;
  isWrite: boolean;
}

export interface FsAttr {
  dev?: number;
  ino?: number;
  mode?: number | null;
  nlink?: number;
  uid?: number;
  gid?: number;
  rdev?: number;
  size?: number;
  blksize?: number;
  blocks?: number;
  atime?: Date | number | null;
  mtime?: Date | number | null;
  ctime?: Date | number | null;
  dontFollow?: boolean;
}

interface EmscriptenFs {
  root: FsNode;
  streams: (FsStream | null)[];
  ErrnoError: new (errno: number) => Error & { errno: number };
  isDir(mode: number): boolean;
  isFile(mode: number): boolean;
  isLink(mode: number): boolean;
  isChrdev(mode: number): boolean;
  /** Both return an errno, or 0 to allow. */
  mayCreate(dir: FsNode, name: string): number;
  mayOpen(node: FsNode, flags: number): number;
  getPath(node: FsNode): string;
  createNode(parent: FsNode | null, name: string, mode: number, rdev: number): FsNode;
  destroyNode(node: FsNode): void;
  lookupPath(path: string, opts: { follow: boolean }): { node: FsNode };
  chmod(path: FsNode | string, mode: number): void;
  chdir(path: string): void;
  mkdirTree(path: string, mode?: number): void;
  rmdir(path: string): void;
  symlink(target: string, path: string): void;
  writeFile(path: string, data: string): void;
  mount(type: object, opts: { root: string }, mountpoint: string): void;
  lstat(path: unknown): FsAttr;
  stat(path: unknown): FsAttr;
  fstat(fd: number): FsAttr;
  open(path: unknown, flags: unknown, mode?: unknown): unknown;
  closeStream(fd: number): void;
  doTruncate(stream: FsStream | null | undefined, node: FsNode, len: number): unknown;
}

export interface StdinStream {
  stream_ops?: {
    read?: (
      stream: unknown,
      buffer: Uint8Array | Int8Array,
      offset: number,
      length: number,
    ) => number;
  };
}

export interface StdoutStream {
  stream_ops?: {
    write?: (stream: unknown, buffer: Uint8Array, offset: number, length: number) => number;
  };
}

export interface EmscriptenModule {
  FS: EmscriptenFs;
  ENV: Record<string, string>;
  HEAPU8: Uint8Array;
  addRunDependency?(id: string): void;
  removeRunDependency?(id: string): void;
  ccall(
    name: string,
    returnType: string | null,
    argTypes: string[],
    args: unknown[],
  ): number;
  _uv_browser_set_readable?: (fd: number, unread: number) => void;
  _nvim_main(argc: number, argv: number): number | Promise<number>;
  _malloc(size: number): number;
  lengthBytesUTF8(s: string): number;
  stringToUTF8(s: string, ptr: number, maxBytes: number): void;
  setValue(ptr: number, value: number, type: string): void;
}
