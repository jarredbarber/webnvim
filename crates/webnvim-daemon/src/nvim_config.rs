use std::collections::{BTreeMap, HashSet};
use std::fs::File;
use std::io::Read as _;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use webnvim_system::path_guard::{resolve_child_in_verified_dir, resolve_within_canon_root};

pub const API_NVIM_CONFIG_ROUTE: &str = "/api/nvim-config";
pub const MAX_CONFIG_FILE_BYTES: u64 = 512 * 1024;
pub const MAX_CONFIG_TOTAL_BYTES: usize = 16 * 1024 * 1024;
const MAX_CONFIG_WALK_DEPTH: usize = 64;

const SKIPPED_DIRS: &[&str] = &[".git", "node_modules"];
const PLUGIN_SKIPPED_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "tests",
    "test",
    "spec",
    ".github",
    ".agents",
    "scripts",
    "assets",
    "screenshots",
];

const CONFIG_ROOTS: &[(&str, &[&str])] = &[
    (".config/nvim", SKIPPED_DIRS),
    (".local/share/nvim/lazy", PLUGIN_SKIPPED_DIRS),
    (".local/share/nvim/site/pack", PLUGIN_SKIPPED_DIRS),
];

const SKIPPED_EXTENSIONS: &[&str] = &["so", "dylib", "dll", "wasm", "exe"];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NvimConfigResponse {
    pub workspace_root: String,
    pub files: BTreeMap<String, String>,
    pub skipped_binary: usize,
    pub skipped_large: usize,
    pub truncated: bool,
}

fn has_skipped_extension(path: &Path) -> bool {
    let Some(ext) = path.extension().and_then(|s| s.to_str()) else {
        return false;
    };
    SKIPPED_EXTENSIONS
        .iter()
        .any(|skipped| ext.eq_ignore_ascii_case(skipped))
}

struct WalkState {
    files: BTreeMap<String, String>,
    skipped_binary: usize,
    skipped_large: usize,
    total_bytes: usize,
    truncated: bool,
    max_file_bytes: u64,
    max_total_bytes: usize,
}

impl WalkState {
    fn new(max_file_bytes: u64, max_total_bytes: usize) -> Self {
        Self {
            files: BTreeMap::new(),
            skipped_binary: 0,
            skipped_large: 0,
            total_bytes: 0,
            truncated: false,
            max_file_bytes,
            max_total_bytes,
        }
    }

    fn try_read_file(&mut self, canon_file: &Path, logical_rel: String, meta_len: u64) {
        if has_skipped_extension(Path::new(&logical_rel)) {
            self.skipped_binary = self.skipped_binary.saturating_add(1);
            return;
        }
        if meta_len > self.max_file_bytes {
            self.skipped_large = self.skipped_large.saturating_add(1);
            return;
        }

        let Ok(file) = File::open(canon_file) else {
            return;
        };
        let cap = usize::try_from(meta_len.min(self.max_file_bytes)).unwrap_or(0);
        let mut buf = Vec::with_capacity(cap);
        if file
            .take(self.max_file_bytes.saturating_add(1))
            .read_to_end(&mut buf)
            .is_err()
        {
            return;
        }
        if u64::try_from(buf.len()).unwrap_or(u64::MAX) > self.max_file_bytes {
            self.skipped_large = self.skipped_large.saturating_add(1);
            return;
        }
        if buf.contains(&0) {
            self.skipped_binary = self.skipped_binary.saturating_add(1);
            return;
        }
        let Ok(content) = String::from_utf8(buf) else {
            self.skipped_binary = self.skipped_binary.saturating_add(1);
            return;
        };

        if self.total_bytes.saturating_add(content.len()) > self.max_total_bytes {
            self.truncated = true;
            return;
        }
        self.total_bytes = self.total_bytes.saturating_add(content.len());
        self.files.insert(logical_rel, content);
    }

    fn walk_root(&mut self, canon_root: &Path, root_rel: &str, skipped_dirs: &[&str]) {
        let Ok(canon_start) = resolve_within_canon_root(canon_root, Path::new(root_rel)) else {
            return;
        };
        let Ok(start_meta) = std::fs::metadata(&canon_start) else {
            return;
        };
        if !start_meta.is_dir() {
            return;
        }

        let mut visited_dirs: HashSet<PathBuf> = HashSet::new();
        visited_dirs.insert(canon_start.clone());
        let mut stack: Vec<(PathBuf, String, usize)> =
            vec![(canon_start, root_rel.to_owned(), 0_usize)];

        while let Some((cur_dir, cur_logical, depth)) = stack.pop() {
            if self.truncated {
                break;
            }
            let Ok(read_dir) = std::fs::read_dir(&cur_dir) else {
                continue;
            };
            let mut entries: Vec<std::fs::DirEntry> = read_dir.flatten().collect();
            entries.sort_by_key(|entry| entry.file_name());

            let mut subdirs: Vec<(PathBuf, String, usize)> = Vec::new();
            for entry in entries {
                let name_os = entry.file_name();
                if name_os.is_empty() {
                    continue;
                }
                let Some(name_str) = name_os.to_str() else {
                    continue;
                };
                if skipped_dirs.contains(&name_str) {
                    continue;
                }
                let Ok(lmeta) = std::fs::symlink_metadata(entry.path()) else {
                    continue;
                };
                let Ok((canon_child, child_meta)) =
                    resolve_child_in_verified_dir(canon_root, &cur_dir, &name_os, &lmeta)
                else {
                    continue;
                };

                let child_logical = format!("{cur_logical}/{name_str}");
                if child_meta.is_dir() {
                    if depth < MAX_CONFIG_WALK_DEPTH && visited_dirs.insert(canon_child.clone()) {
                        subdirs.push((canon_child, child_logical, depth + 1));
                    }
                } else if child_meta.is_file() {
                    self.try_read_file(&canon_child, child_logical, child_meta.len());
                    if self.truncated {
                        return;
                    }
                }
            }

            for subdir in subdirs.into_iter().rev() {
                stack.push(subdir);
            }
        }
    }
}

/// Safely collects host Neovim configuration and pure-Lua plugin files under `canon_root`.
#[must_use]
pub fn collect_nvim_config(canon_root: &Path) -> NvimConfigResponse {
    collect_nvim_config_with_limits(canon_root, MAX_CONFIG_FILE_BYTES, MAX_CONFIG_TOTAL_BYTES)
}

#[must_use]
pub fn collect_nvim_config_with_limits(
    canon_root: &Path,
    max_file_bytes: u64,
    max_total_bytes: usize,
) -> NvimConfigResponse {
    let mut walk = WalkState::new(max_file_bytes, max_total_bytes);
    for &(root_rel, skipped_dirs) in CONFIG_ROOTS {
        if walk.truncated {
            break;
        }
        walk.walk_root(canon_root, root_rel, skipped_dirs);
    }

    NvimConfigResponse {
        workspace_root: canon_root.to_string_lossy().into_owned(),
        files: walk.files,
        skipped_binary: walk.skipped_binary,
        skipped_large: walk.skipped_large,
        truncated: walk.truncated,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::TempDir;

    fn write_bytes(path: &Path, bytes: &[u8]) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap_or_else(|e| panic!("mkdir {parent:?}: {e}"));
        }
        fs::write(path, bytes).unwrap_or_else(|e| panic!("write {path:?}: {e}"));
    }

    fn canon_tempdir() -> (TempDir, PathBuf) {
        let dir = TempDir::new().unwrap_or_else(|e| panic!("tempdir: {e}"));
        let canon = fs::canonicalize(dir.path()).unwrap_or_else(|e| panic!("canon: {e}"));
        (dir, canon)
    }

    #[test]
    fn absent_config_returns_empty_files() {
        let (_dir, canon_root) = canon_tempdir();
        let res = collect_nvim_config(&canon_root);
        assert_eq!(res.workspace_root, canon_root.to_string_lossy());
        assert!(res.files.is_empty());
        assert_eq!(res.skipped_binary, 0);
        assert_eq!(res.skipped_large, 0);
        assert!(!res.truncated);
    }

    #[test]
    fn collects_config_lazy_and_site_pack_files() {
        let (_dir, canon_root) = canon_tempdir();
        write_bytes(&canon_root.join(".config/nvim/init.lua"), b"vim.g.ok = 1\n");
        write_bytes(
            &canon_root.join(".config/nvim/colors/custom.lua"),
            b"vim.cmd('hi Normal guibg=#101520')\n",
        );
        write_bytes(
            &canon_root.join(".local/share/nvim/lazy/mini/lua/mini.lua"),
            b"return {}\n",
        );
        write_bytes(
            &canon_root.join(".local/share/nvim/site/pack/vendor/start/demo/plugin/demo.lua"),
            b"vim.g.demo = true\n",
        );
        // Files outside the 3 config roots must not be collected.
        write_bytes(&canon_root.join("README.md"), b"ignored\n");
        write_bytes(
            &canon_root.join(".local/state/nvim/shada/main.shada"),
            b"state\n",
        );

        let res = collect_nvim_config(&canon_root);
        assert_eq!(res.files.len(), 4);
        assert_eq!(
            res.files.get(".config/nvim/init.lua").map(String::as_str),
            Some("vim.g.ok = 1\n")
        );
        assert_eq!(
            res.files
                .get(".config/nvim/colors/custom.lua")
                .map(String::as_str),
            Some("vim.cmd('hi Normal guibg=#101520')\n")
        );
        assert_eq!(
            res.files
                .get(".local/share/nvim/lazy/mini/lua/mini.lua")
                .map(String::as_str),
            Some("return {}\n")
        );
        assert_eq!(
            res.files
                .get(".local/share/nvim/site/pack/vendor/start/demo/plugin/demo.lua")
                .map(String::as_str),
            Some("vim.g.demo = true\n")
        );
        assert!(!res.truncated);
    }

    #[cfg(unix)]
    #[test]
    fn symlinks_inside_root_are_followed_and_escaping_symlinks_are_skipped() {
        use std::os::unix::fs::symlink;

        let (_outside_dir, outside_canon) = canon_tempdir();
        write_bytes(&outside_canon.join("secret.lua"), b"secret = true\n");
        write_bytes(&outside_canon.join("outside_dir/init.lua"), b"evil = 1\n");

        let (_dir, canon_root) = canon_tempdir();
        write_bytes(
            &canon_root.join("dotfiles/nvim/.config/nvim/init.lua"),
            b"vim.g.from_symlink = true\n",
        );
        write_bytes(
            &canon_root.join("shared/extra.lua"),
            b"return 'inside-file'\n",
        );
        fs::create_dir_all(canon_root.join(".config"))
            .unwrap_or_else(|e| panic!("mkdir .config: {e}"));
        symlink(
            "../dotfiles/nvim/.config/nvim",
            canon_root.join(".config/nvim"),
        )
        .unwrap_or_else(|e| panic!("symlink .config/nvim: {e}"));
        symlink(
            "../../../../shared/extra.lua",
            canon_root.join("dotfiles/nvim/.config/nvim/extra.lua"),
        )
        .unwrap_or_else(|e| panic!("symlink extra.lua: {e}"));
        symlink(
            outside_canon.join("secret.lua"),
            canon_root.join("dotfiles/nvim/.config/nvim/escape.lua"),
        )
        .unwrap_or_else(|e| panic!("symlink escape.lua: {e}"));
        symlink(
            outside_canon.join("outside_dir"),
            canon_root.join(".local/share/nvim/lazy"),
        )
        .ok();
        fs::create_dir_all(canon_root.join(".local/share/nvim"))
            .unwrap_or_else(|e| panic!("mkdir .local/share/nvim: {e}"));
        symlink(
            outside_canon.join("outside_dir"),
            canon_root.join(".local/share/nvim/lazy"),
        )
        .unwrap_or_else(|e| panic!("symlink lazy escape: {e}"));

        let res = collect_nvim_config(&canon_root);
        assert_eq!(res.files.len(), 2);
        assert_eq!(
            res.files.get(".config/nvim/init.lua").map(String::as_str),
            Some("vim.g.from_symlink = true\n")
        );
        assert_eq!(
            res.files.get(".config/nvim/extra.lua").map(String::as_str),
            Some("return 'inside-file'\n")
        );
        assert!(!res.files.contains_key(".config/nvim/escape.lua"));
        assert!(!res.files.contains_key(".local/share/nvim/lazy/init.lua"));
    }

    #[cfg(unix)]
    #[test]
    fn symlink_loops_are_handled_without_infinite_recursion() {
        use std::os::unix::fs::symlink;

        let (_dir, canon_root) = canon_tempdir();
        write_bytes(&canon_root.join(".config/nvim/init.lua"), b"vim.g.loop_ok = 1\n");
        symlink(".", canon_root.join(".config/nvim/self_loop"))
            .unwrap_or_else(|e| panic!("self_loop symlink: {e}"));
        symlink("..", canon_root.join(".config/nvim/parent_loop"))
            .unwrap_or_else(|e| panic!("parent_loop symlink: {e}"));

        let res = collect_nvim_config(&canon_root);
        assert_eq!(
            res.files.get(".config/nvim/init.lua").map(String::as_str),
            Some("vim.g.loop_ok = 1\n")
        );
        assert!(!res.truncated);
    }

    #[test]
    fn skips_ignored_dirs_native_libs_binary_and_oversized_files() {
        let (_dir, canon_root) = canon_tempdir();
        write_bytes(&canon_root.join(".config/nvim/init.lua"), b"ok = 1\n");
        write_bytes(
            &canon_root.join(".config/nvim/.git/config"),
            b"[core]\nrepositoryformatversion = 0\n",
        );
        write_bytes(
            &canon_root.join(".local/share/nvim/lazy/plug/node_modules/pkg/index.js"),
            b"module.exports = {}\n",
        );
        write_bytes(
            &canon_root.join(".local/share/nvim/lazy/plug/parser.so"),
            b"\x7fELF",
        );
        write_bytes(
            &canon_root.join(".local/share/nvim/lazy/plug/lib.dylib"),
            b"binary",
        );
        write_bytes(
            &canon_root.join(".local/share/nvim/lazy/plug/win.dll"),
            b"MZ",
        );
        write_bytes(
            &canon_root.join(".local/share/nvim/lazy/plug/mod.wasm"),
            b"\0asm",
        );
        write_bytes(
            &canon_root.join(".local/share/nvim/lazy/plug/tool.exe"),
            b"MZ",
        );
        write_bytes(
            &canon_root.join(".config/nvim/nul.dat"),
            b"hello\0world",
        );
        write_bytes(
            &canon_root.join(".config/nvim/non_utf8.lua"),
            &[0xff, 0xfe, 0xfd],
        );
        let oversized = vec![b'a'; (MAX_CONFIG_FILE_BYTES as usize) + 1];
        write_bytes(&canon_root.join(".config/nvim/huge.lua"), &oversized);

        let res = collect_nvim_config(&canon_root);
        assert_eq!(res.files.len(), 1);
        assert_eq!(
            res.files.get(".config/nvim/init.lua").map(String::as_str),
            Some("ok = 1\n")
        );
        assert_eq!(res.skipped_binary, 7);
        assert_eq!(res.skipped_large, 1);
        assert!(!res.truncated);
    }

    #[test]
    fn truncates_at_16mb_total_payload() {
        let (_dir, canon_root) = canon_tempdir();
        let chunk = vec![b'x'; 512 * 1024];
        // 33 files * 512 KiB = 16.5 MiB > 16 MiB cap.
        for idx in 0..33_u32 {
            let path = canon_root.join(format!(".local/share/nvim/lazy/p{idx:02}.lua"));
            write_bytes(&path, &chunk);
        }

        let res = collect_nvim_config(&canon_root);
        assert!(res.truncated);
        assert_eq!(res.files.len(), 32);
        let total_bytes: usize = res.files.values().map(String::len).sum();
        assert_eq!(total_bytes, MAX_CONFIG_TOTAL_BYTES);
    }

    #[test]
    fn skips_non_runtime_bloat_in_lazy_and_site_pack_while_preserving_config_nvim() {
        let (_dir, canon_root) = canon_tempdir();

        // .config/nvim must be walked in full (except .git and node_modules).
        write_bytes(&canon_root.join(".config/nvim/init.lua"), b"vim.g.ok = 1\n");
        write_bytes(
            &canon_root.join(".config/nvim/tests/custom_test.lua"),
            b"return 'keep-in-config'\n",
        );
        write_bytes(
            &canon_root.join(".config/nvim/scripts/helper.lua"),
            b"return 'keep-script-in-config'\n",
        );

        // Runtime directories in lazy/ and site/pack/ must be preserved.
        write_bytes(
            &canon_root.join(".local/share/nvim/lazy/plug/lua/plug/init.lua"),
            b"return {}\n",
        );
        write_bytes(
            &canon_root.join(".local/share/nvim/lazy/plug/plugin/plug.lua"),
            b"vim.g.plug = 1\n",
        );
        write_bytes(
            &canon_root.join(".local/share/nvim/lazy/plug/colors/plug.lua"),
            b"vim.g.colors_name = 'plug'\n",
        );
        write_bytes(
            &canon_root.join(".local/share/nvim/lazy/plug/doc/plug.txt"),
            b"*plug.txt*\n",
        );
        write_bytes(
            &canon_root.join(".local/share/nvim/site/pack/p/start/m/lua/m.lua"),
            b"return true\n",
        );

        // Non-runtime bloat directories in lazy/ and site/pack/ must be skipped.
        for bloat_dir in [
            "tests",
            "test",
            "spec",
            ".github",
            ".agents",
            "scripts",
            "assets",
            "screenshots",
        ] {
            write_bytes(
                &canon_root.join(format!(
                    ".local/share/nvim/lazy/plug/{bloat_dir}/ignored.lua"
                )),
                b"return 'skipped'\n",
            );
            write_bytes(
                &canon_root.join(format!(
                    ".local/share/nvim/site/pack/p/start/m/{bloat_dir}/ignored.lua"
                )),
                b"return 'skipped'\n",
            );
        }

        let res = collect_nvim_config(&canon_root);
        assert_eq!(res.files.len(), 8);
        assert!(res.files.contains_key(".config/nvim/init.lua"));
        assert!(res.files.contains_key(".config/nvim/tests/custom_test.lua"));
        assert!(res.files.contains_key(".config/nvim/scripts/helper.lua"));
        assert!(
            res.files
                .contains_key(".local/share/nvim/lazy/plug/lua/plug/init.lua")
        );
        assert!(
            res.files
                .contains_key(".local/share/nvim/lazy/plug/plugin/plug.lua")
        );
        assert!(
            res.files
                .contains_key(".local/share/nvim/lazy/plug/colors/plug.lua")
        );
        assert!(
            res.files
                .contains_key(".local/share/nvim/lazy/plug/doc/plug.txt")
        );
        assert!(
            res.files
                .contains_key(".local/share/nvim/site/pack/p/start/m/lua/m.lua")
        );
        for key in res.files.keys() {
            if key.starts_with(".local/share/nvim/") {
                assert!(
                    !key.contains("/tests/")
                        && !key.contains("/test/")
                        && !key.contains("/spec/")
                        && !key.contains("/.github/")
                        && !key.contains("/.agents/")
                        && !key.contains("/scripts/")
                        && !key.contains("/assets/")
                        && !key.contains("/screenshots/"),
                    "unexpected bloat path collected: {key}"
                );
            }
        }
    }
}
