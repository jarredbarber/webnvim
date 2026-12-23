/** Options that a page may pass to `nvim`. None of them runs a command. */
const ALLOWED_OPTIONS = new Set(['-R', '-d', '-o', '-O', '-p']);

/**
 * Turns `?arg=` values of the page URL into `nvim` arguments. A link on another site can set the
 * URL, so nothing here may run a command: other options are dropped, and every other value
 * is a file name that follows `--`, so that `+cmd` is a file too.
 */
export function parseStartupArgs(search: string): string[] {
  const options: string[] = [];
  const files: string[] = [];
  for (const value of new URLSearchParams(search).getAll('arg')) {
    if (value.startsWith('-')) {
      if (ALLOWED_OPTIONS.has(value)) options.push(value);
    } else if (value.length > 0) {
      files.push(value);
    }
  }
  return files.length > 0 ? [...options, '--', ...files] : options;
}
