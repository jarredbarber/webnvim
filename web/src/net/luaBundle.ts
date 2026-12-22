const LUA_PREFIX = '../../../lua/webnvim/';

let rawLuaModules: Record<string, string> = {};
try {
  rawLuaModules = import.meta.glob<string>('../../../lua/webnvim/**/*.lua', {
    query: '?raw',
    import: 'default',
    eager: true,
  });
} catch {
  rawLuaModules = {};
}

/**
 * Returns the companion `lua/webnvim/` runtime files keyed by their path relative
 * to the runtimepath root (e.g. `plugin/webnvim.lua`, `lua/webnvim/vfs.lua`).
 */
export function getWebnvimLuaFiles(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, content] of Object.entries(rawLuaModules)) {
    const normalized = key.replace(/\\/g, '/');
    const idx = normalized.indexOf(LUA_PREFIX);
    const rel = idx >= 0 ? normalized.slice(idx + LUA_PREFIX.length) : normalized.replace(/^\/+/, '');
    if (rel.length > 0 && typeof content === 'string') {
      out[rel] = content;
    }
  }
  return out;
}
