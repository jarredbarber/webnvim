import { pluginTest } from './pins';

// telescope-fzf-native.nvim builds `libfzf.so` with `make`. webnvim cannot load a native module.
pluginTest('telescope-fzf-native.nvim loads libfzf.so', { fixme: 'needs a native .so, see #406' }, async () => {
  // Not run. A spec body is required, and the pin is added when #406 is fixed.
});
