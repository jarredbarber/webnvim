// Included in `nvim.js` with `--pre-js`. `libdylink.js` calls `prepareSideModule` (see
// `emscripten/`) for each tree-sitter grammar that `dlopen` loads.
//
// The `.wasm` files of the official `tree-sitter-*` releases are built without threads, so they do
// not instantiate against the shared memory of `nvim`. This function marks the imported memory as
// shared.
//
// Such a module also has active data segments: each thread that instantiates it writes the initial
// data again, over the relocated pointers. That does not occur now, because `nvim-wasm` cannot
// start threads. A build that adds threads must handle it.
function prepareSideModule(bytes) {
  var pos = 8; // magic and version
  var readLeb = () => {
    var result = 0, shift = 0, byte;
    do {
      byte = bytes[pos++];
      result += (byte & 127) * 2 ** shift;
      shift += 7;
    } while (byte & 128);
    return result;
  };
  var leb = (n) => {
    var out = [];
    do {
      var byte = n % 128;
      n = Math.floor(n / 128);
      out.push(n ? byte | 128 : byte);
    } while (n);
    return out;
  };

  // Find the limits of the imported memory: the import section has the id 2.
  var output = bytes;
  while (pos < bytes.length) {
    var start = pos;
    var id = bytes[pos++];
    var size = readLeb();
    var body = pos;
    if (id !== 2) {
      pos += size;
      continue;
    }
    for (var count = readLeb(); count > 0; count--) {
      for (var names = 0; names < 2; names++) {
        var length = readLeb();
        pos += length;
      }
      var kind = bytes[pos++];
      if (kind === 0) { // function
        readLeb();
      } else if (kind === 1) { // table
        pos++;
        if (readLeb() & 1) { readLeb(); }
        readLeb();
      } else if (kind === 3) { // global
        pos += 2;
      } else if (kind === 2) { // memory
        var at = pos;
        var flags = readLeb();
        var min = readLeb();
        var max = flags & 1 ? readLeb() : 32768;
        if (!(flags & 2)) {
          var limits = [flags | 3, ...leb(min), ...leb(max)];
          var newSize = leb(size - (pos - at) + limits.length);
          var head = [...bytes.subarray(0, start), id, ...newSize, ...bytes.subarray(body, at)];
          output = new Uint8Array(head.length + limits.length + bytes.length - pos);
          output.set([...head, ...limits]);
          output.set(bytes.subarray(pos), head.length + limits.length);
        }
        break;
      } else {
        throw new Error(`unsupported import kind ${kind}`);
      }
    }
    break;
  }

  // An import that `nvim` does not have fails only when the parser calls it, which stops the
  // editor. Fail the load instead.
  var module = new WebAssembly.Module(output);
  var own = new Set(WebAssembly.Module.exports(module).map((e) => e.name));
  var missing = WebAssembly.Module.imports(module)
    .filter((i) => i.kind === 'function' && !(i.name in wasmImports) && !own.has(i.name))
    .map((i) => i.name);
  if (missing.length) {
    throw new Error(`nvim.wasm does not provide: ${missing.join(', ')}`);
  }
  return module;
}
