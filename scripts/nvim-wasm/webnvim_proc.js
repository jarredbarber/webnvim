// C to worker glue of the process and socket proxy, linked with `--js-library`. The patches in `libuv/` and
// `neovim/` call these functions, and `web/src/worker/proc.ts` sets `Module.webnvimProc`.
addToLibrary({
  $webnvimList__deps: ['$UTF8ToString'],
  $webnvimList: (p) => {
    const out = [];
    if (p) for (let i = p >>> 2; HEAPU32[i]; i++) out.push(UTF8ToString(HEAPU32[i]));
    return out;
  },
  // The host has its own environment. Send only what differs from the startup environment of
  // Neovim, so that for example `VIMRUNTIME=/runtime` and `PATH=/` do not reach the host.
  $webnvimEnv__deps: ['$webnvimList', '$getEnvStrings'],
  // `pty`: Neovim chooses `TERM` for a terminal, so send it also when it is the startup value.
  $webnvimEnv: (envp, pty) => {
    const list = webnvimList(envp);
    const startup = new Set(getEnvStrings());
    return {
      env: list.filter((entry) => !startup.has(entry) || (pty && entry.startsWith('TERM='))),
      // Without `HOME`, the caller did not start from the environment of Neovim (`clear_env`).
      clearEnv: !list.some((entry) => entry.startsWith('HOME=')),
    };
  },
  webnvim_open_stream: () => Module['webnvimProc'].openStream(),
  webnvim_pipe: (ptr) => {
    const [r, w] = Module['webnvimProc'].pipe();
    HEAP32[ptr >>> 2] = r;
    HEAP32[(ptr >>> 2) + 1] = w;
  },
  // Returns a pid, or -1 (ENOENT), -2 (EACCES) or -3 (other errors).
  webnvim_spawn__deps: ['$webnvimList', '$webnvimEnv', '$UTF8ToString'],
  webnvim_spawn: (file, args, envp, cwd, fin, fout, ferr) => {
    const pty = Module['webnvimPty'];
    Module['webnvimPty'] = undefined;
    return Module['webnvimProc'].spawn(
      { command: UTF8ToString(file), args: webnvimList(args).slice(1),
        cwd: cwd ? UTF8ToString(cwd) : '', pty, ...webnvimEnv(envp, pty) },
      fin, fout, ferr);
  },
  // The next `webnvim_spawn` runs on a pseudoterminal of this size. See `pty_proc_unix.c`.
  webnvim_pty_next: (cols, rows) => {
    Module['webnvimPty'] = { cols, rows };
  },
  webnvim_pty_resize: (pid, cols, rows) => Module['webnvimProc'].resize(pid, { cols, rows }),
  webnvim_pty_hangup: (pid) => Module['webnvimProc'].hangup(pid),
  // Writes the name of the slave of the terminal of a host process to `buf`. Returns its length.
  webnvim_pty_name__deps: ['$stringToUTF8'],
  webnvim_pty_name: (pid, buf, size) => {
    const name = Module['webnvimProc'].ptyName(pid);
    stringToUTF8(name, buf, size);
    return name.length;
  },
  // Takes the oldest stop or continue of a terminal process: 1 for a stop, 2 for a continue, or 0.
  webnvim_pty_state: (pid) => Module['webnvimProc'].takeState(pid),
  // Returns the length of the path of the program `name` on the host, or 0 if there is none.
  webnvim_which__deps: ['$webnvimEnv', '$UTF8ToString', '$stringToUTF8'],
  webnvim_which: (name, envp, buf, size) => {
    const path = Module['webnvimProc'].which(UTF8ToString(name), webnvimEnv(envp));
    if (!path) return 0;
    stringToUTF8(path, buf, size);
    return path.length;
  },
  webnvim_poll: () => Module['webnvimProc'].poll(),
  webnvim_wait: () => Module['webnvimProc'].wait(),
  webnvim_exit_status: (pid, codePtr, sigPtr) => {
    const exit = Module['webnvimProc'].takeExit(pid);
    if (!exit) return 0;
    HEAP32[codePtr >>> 2] = exit.code;
    HEAP32[sigPtr >>> 2] = exit.signal;
    return 1;
  },
  webnvim_kill: (pid, signal) => Module['webnvimProc'].kill(pid, signal),

  // Sockets. These replace the socket syscalls of Emscripten, which emulate sockets over
  // WebSockets. `web/src/worker/sock.ts` sets `Module.webnvimSock`. The daemon has the sockets.
  // `AF_UNIX` of musl. `cDefs` does not have it.
  $webnvimAfUnix: 1,
  $webnvimReadAddr__deps: ['$readSockaddr', '$UTF8ToString', '$webnvimAfUnix'],
  $webnvimReadAddr: (addr, len) => {
    if (HEAPU16[addr >>> 1] === webnvimAfUnix) {
      return { unix: { path: UTF8ToString(addr + 2, len - 2) } };
    }
    const info = readSockaddr(addr, len);
    return info.errno ? null : { tcp: { host: info.addr, port: info.port } };
  },
  // `lenp` holds the size of the buffer at `addr`.
  $webnvimWriteAddr__deps: ['$writeSockaddr', '$stringToUTF8', '$lengthBytesUTF8', '$webnvimAfUnix'],
  $webnvimWriteAddr: (addr, lenp, value) => {
    if (value.unix) {
      HEAPU16[addr >>> 1] = webnvimAfUnix;
      stringToUTF8(value.unix.path, addr + 2, HEAP32[lenp >>> 2] - 2);
      HEAP32[lenp >>> 2] = 3 + lengthBytesUTF8(value.unix.path);
      return;
    }
    const { host, port } = value.tcp;
    writeSockaddr(addr, host.includes(':') ? {{{ cDefs.AF_INET6 }}} : {{{ cDefs.AF_INET }}},
      host, port, lenp);
  },
  __syscall_socket__deps: ['$webnvimAfUnix'],
  __syscall_socket__proxy: 'sync',
  __syscall_socket: (domain, type, protocol) => {
    if (domain !== webnvimAfUnix && domain !== {{{ cDefs.AF_INET }}} &&
        domain !== {{{ cDefs.AF_INET6 }}}) {
      return -{{{ cDefs.EAFNOSUPPORT }}};
    }
    // The low bits are the type. The others are flags such as `SOCK_NONBLOCK`.
    const kind = type & 0xf;
    if (kind !== {{{ cDefs.SOCK_STREAM }}} && kind !== {{{ cDefs.SOCK_DGRAM }}}) {
      return -{{{ cDefs.EPROTONOSUPPORT }}};
    }
    return Module['webnvimSock'].socket(domain, kind === {{{ cDefs.SOCK_DGRAM }}});
  },
  __syscall_bind__deps: ['$webnvimReadAddr'],
  __syscall_bind__proxy: 'sync',
  __syscall_bind: (fd, addr, len) => {
    const value = webnvimReadAddr(addr, len);
    return value ? Module['webnvimSock'].bind(fd, value) : -{{{ cDefs.EINVAL }}};
  },
  __syscall_listen__deps: [],
  __syscall_listen__proxy: 'sync',
  __syscall_listen: (fd) => Module['webnvimSock'].listen(fd),
  __syscall_connect__deps: ['$webnvimReadAddr'],
  __syscall_connect__proxy: 'sync',
  __syscall_connect: (fd, addr, len) => {
    const value = webnvimReadAddr(addr, len);
    return value ? Module['webnvimSock'].connect(fd, value) : -{{{ cDefs.EINVAL }}};
  },
  __syscall_accept4__deps: ['$webnvimWriteAddr'],
  __syscall_accept4__proxy: 'sync',
  __syscall_accept4: (fd, addr, len) => {
    const result = Module['webnvimSock'].accept(fd);
    if (typeof result === 'number') return result;
    if (addr) webnvimWriteAddr(addr, len, result.peer);
    return result.fd;
  },
  __syscall_getsockname__deps: ['$webnvimWriteAddr'],
  __syscall_getsockname__proxy: 'sync',
  __syscall_getsockname: (fd, addr, len) => {
    const result = Module['webnvimSock'].name(fd, false);
    if (typeof result === 'number') return result;
    webnvimWriteAddr(addr, len, result);
    return 0;
  },
  __syscall_getpeername__deps: ['$webnvimWriteAddr'],
  __syscall_getpeername__proxy: 'sync',
  __syscall_getpeername: (fd, addr, len) => {
    const result = Module['webnvimSock'].name(fd, true);
    if (typeof result === 'number') return result;
    webnvimWriteAddr(addr, len, result);
    return 0;
  },
  // libuv reads the result of `connect` with `SO_ERROR`. No other option has a value.
  __syscall_getsockopt__deps: [],
  __syscall_getsockopt__proxy: 'sync',
  __syscall_getsockopt: (fd, level, optname, optval, optlen) => {
    if (!Module['webnvimSock'].isSocket(fd)) return -{{{ cDefs.ENOTSOCK }}};
    if (level !== {{{ cDefs.SOL_SOCKET }}} || optname !== {{{ cDefs.SO_ERROR }}}) {
      return -{{{ cDefs.ENOPROTOOPT }}};
    }
    HEAP32[optval >>> 2] = Module['webnvimSock'].takeError(fd);
    HEAP32[optlen >>> 2] = 4;
    return 0;
  },
  // `SO_KEEPALIVE` and the keepalive times go to the daemon. Other options, such as
  // `SO_REUSEADDR` and `TCP_NODELAY`, succeed and do nothing. The numbers are those of Linux,
  // which musl uses.
  __syscall_setsockopt__deps: [],
  __syscall_setsockopt__proxy: 'sync',
  __syscall_setsockopt: (fd, level, optname, optval, optlen) => {
    const sock = Module['webnvimSock'];
    if (!sock.isSocket(fd)) return -{{{ cDefs.ENOTSOCK }}};
    const value = optlen >= 4 ? HEAP32[optval >>> 2] : 0;
    let option = null;
    if (level === {{{ cDefs.SOL_SOCKET }}} && optname === 9) {
      option = { keep_alive: value !== 0 };
    } else if (level === {{{ cDefs.IPPROTO_TCP }}}) {
      if (optname === 4) option = { keep_idle: value };
      else if (optname === 5) option = { keep_interval: value };
      else if (optname === 6) option = { keep_count: value };
    }
    return option ? sock.setOption(fd, option) : 0;
  },
  // Datagrams. libuv uses `sendmsg` and `recvmsg`. Each call is one datagram.
  $webnvimGather__deps: [],
  $webnvimGather: (message) => {
    const iov = HEAPU32[(message + {{{ C_STRUCTS.msghdr.msg_iov }}}) >>> 2];
    const count = HEAP32[(message + {{{ C_STRUCTS.msghdr.msg_iovlen }}}) >>> 2];
    const parts = [];
    for (let i = 0; i < count; i++) {
      const entry = iov + i * {{{ C_STRUCTS.iovec.__size__ }}};
      parts.push([HEAPU32[(entry + {{{ C_STRUCTS.iovec.iov_base }}}) >>> 2],
                  HEAPU32[(entry + {{{ C_STRUCTS.iovec.iov_len }}}) >>> 2]]);
    }
    return parts;
  },
  // Copies `data` into the buffers `parts` and returns the size that fits.
  $webnvimScatter: (parts, data) => {
    let at = 0;
    for (const [base, length] of parts) {
      const take = Math.min(length, data.length - at);
      HEAPU8.set(data.subarray(at, at + take), base);
      at += take;
    }
    return at;
  },
  __syscall_sendmsg__deps: ['$webnvimGather', '$webnvimReadAddr'],
  __syscall_sendmsg__proxy: 'sync',
  __syscall_sendmsg: (fd, message) => {
    const name = HEAPU32[(message + {{{ C_STRUCTS.msghdr.msg_name }}}) >>> 2];
    const namelen = HEAP32[(message + {{{ C_STRUCTS.msghdr.msg_namelen }}}) >>> 2];
    const addr = name ? webnvimReadAddr(name, namelen) : null;
    if (name && !addr) return -{{{ cDefs.EINVAL }}};
    const parts = webnvimGather(message);
    const data = new Uint8Array(parts.reduce((total, [, length]) => total + length, 0));
    let at = 0;
    for (const [base, length] of parts) {
      data.set(HEAPU8.subarray(base, base + length), at);
      at += length;
    }
    return Module['webnvimSock'].sendDatagram(fd, data, addr);
  },
  __syscall_sendto__deps: ['$webnvimReadAddr'],
  __syscall_sendto__proxy: 'sync',
  __syscall_sendto: (fd, buf, len, flags, addr, addrlen) => {
    const to = addr ? webnvimReadAddr(addr, addrlen) : null;
    if (addr && !to) return -{{{ cDefs.EINVAL }}};
    return Module['webnvimSock'].sendDatagram(fd, HEAPU8.slice(buf, buf + len), to);
  },
  __syscall_recvmsg__deps: ['$webnvimGather', '$webnvimScatter', '$webnvimWriteAddr'],
  __syscall_recvmsg__proxy: 'sync',
  __syscall_recvmsg: (fd, message) => {
    const result = Module['webnvimSock'].receiveDatagram(fd);
    if (typeof result === 'number') return result;
    const name = HEAPU32[(message + {{{ C_STRUCTS.msghdr.msg_name }}}) >>> 2];
    if (name) {
      webnvimWriteAddr(name, message + {{{ C_STRUCTS.msghdr.msg_namelen }}}, result.from);
    }
    return webnvimScatter(webnvimGather(message), result.data);
  },
  __syscall_recvfrom__deps: ['$webnvimScatter', '$webnvimWriteAddr'],
  __syscall_recvfrom__proxy: 'sync',
  __syscall_recvfrom: (fd, buf, len, flags, addr, addrlen) => {
    const result = Module['webnvimSock'].receiveDatagram(fd);
    if (typeof result === 'number') return result;
    if (addr) webnvimWriteAddr(addr, addrlen, result.from);
    return webnvimScatter([[buf, len]], result.data);
  },
  __syscall_shutdown__deps: [],
  __syscall_shutdown__proxy: 'sync',
  __syscall_shutdown: (fd, how) => Module['webnvimSock'].shutdown(fd, how),

  // Emscripten makes up addresses for host names. Ask the daemon. The result is a list with each
  // address of the host, IPv4 first. `uv_freeaddrinfo` calls `webnvim_freeaddrinfo`, because the
  // `freeaddrinfo` of Emscripten frees only the first entry (`libuv/0002-*.patch`).
  getaddrinfo__deps: ['$writeSockaddr', '$inetPton4', '$inetPton6', '$UTF8ToString', 'malloc'],
  getaddrinfo__proxy: 'sync',
  getaddrinfo: (node, service, hint, out) => {
    const field = (name) => (hint ? HEAP32[(hint + name) >>> 2] : 0);
    const family = field({{{ C_STRUCTS.addrinfo.ai_family }}});
    const flags = field({{{ C_STRUCTS.addrinfo.ai_flags }}});
    const socktype = field({{{ C_STRUCTS.addrinfo.ai_socktype }}}) || {{{ cDefs.SOCK_STREAM }}};
    const protocol = socktype === {{{ cDefs.SOCK_DGRAM }}}
      ? {{{ cDefs.IPPROTO_UDP }}} : {{{ cDefs.IPPROTO_TCP }}};
    if (!node && !service) return {{{ cDefs.EAI_NONAME }}};
    const serviceText = service ? UTF8ToString(service) : null;
    let port = 0;
    let serviceName = null;
    if (serviceText !== null) {
      port = /^[0-9]+$/.test(serviceText) ? Number(serviceText) : NaN;
      if (Number.isNaN(port)) {
        if (flags & {{{ cDefs.AI_NUMERICSERV }}}) return {{{ cDefs.EAI_NONAME }}};
        serviceName = serviceText;
      } else if (port > 65535) {
        return {{{ cDefs.EAI_SERVICE }}};
      }
    }
    let addresses;
    let hostName = null;
    if (node) {
      const name = UTF8ToString(node);
      if (inetPton4(name) !== null || inetPton6(name) !== null) addresses = [name];
      else if (flags & {{{ cDefs.AI_NUMERICHOST }}}) return {{{ cDefs.EAI_NONAME }}};
      else hostName = name;
    } else {
      addresses = flags & {{{ cDefs.AI_PASSIVE }}} ? ['0.0.0.0', '::'] : ['127.0.0.1', '::1'];
    }
    // The daemon has the host names and the services of the host.
    if (hostName !== null || serviceName !== null) {
      const answer = Module['webnvimSock'].resolve(hostName, serviceName);
      if (hostName !== null) addresses = answer.addresses;
      if (serviceName !== null) {
        if (answer.port === null) return {{{ cDefs.EAI_SERVICE }}};
        port = answer.port;
      }
    }
    const v6 = (a) => a.includes(':');
    const usable = addresses
      .filter((a) => !family || (v6(a) ? {{{ cDefs.AF_INET6 }}} : {{{ cDefs.AF_INET }}}) === family)
      .sort((a, b) => v6(a) - v6(b));
    if (usable.length === 0) return {{{ cDefs.EAI_NONAME }}};
    let first = 0;
    let last = 0;
    for (const host of usable) {
      const familyOf = v6(host) ? {{{ cDefs.AF_INET6 }}} : {{{ cDefs.AF_INET }}};
      const ai = _malloc({{{ C_STRUCTS.addrinfo.__size__ }}});
      HEAPU8.fill(0, ai, ai + {{{ C_STRUCTS.addrinfo.__size__ }}});
      const sa = _malloc({{{ C_STRUCTS.sockaddr_in6.__size__ }}});
      writeSockaddr(sa, familyOf, host, port, ai + {{{ C_STRUCTS.addrinfo.ai_addrlen }}});
      HEAP32[(ai + {{{ C_STRUCTS.addrinfo.ai_family }}}) >>> 2] = familyOf;
      HEAP32[(ai + {{{ C_STRUCTS.addrinfo.ai_socktype }}}) >>> 2] = socktype;
      HEAP32[(ai + {{{ C_STRUCTS.addrinfo.ai_protocol }}}) >>> 2] = protocol;
      HEAPU32[(ai + {{{ C_STRUCTS.addrinfo.ai_addr }}}) >>> 2] = sa;
      if (last) HEAPU32[(last + {{{ C_STRUCTS.addrinfo.ai_next }}}) >>> 2] = ai;
      else first = ai;
      last = ai;
    }
    HEAPU32[out >>> 2] = first;
    return 0;
  },
  webnvim_freeaddrinfo__deps: ['free'],
  webnvim_freeaddrinfo: (ai) => {
    while (ai) {
      const next = HEAPU32[(ai + {{{ C_STRUCTS.addrinfo.ai_next }}}) >>> 2];
      _free(HEAPU32[(ai + {{{ C_STRUCTS.addrinfo.ai_addr }}}) >>> 2]);
      _free(ai);
      ai = next;
    }
  },
});
