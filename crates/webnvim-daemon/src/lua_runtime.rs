use std::path::Path;

use anyhow::{Context, Result};
use tempfile::TempDir;

const EMBEDDED_FILES: &[(&str, &str)] = &[
    (
        "plugin/webnvim.lua",
        include_str!("../../../lua/webnvim/plugin/webnvim.lua"),
    ),
    (
        "lua/webnvim/init.lua",
        include_str!("../../../lua/webnvim/lua/webnvim/init.lua"),
    ),
    (
        "lua/webnvim/rpc.lua",
        include_str!("../../../lua/webnvim/lua/webnvim/rpc.lua"),
    ),
    (
        "lua/webnvim/clipboard.lua",
        include_str!("../../../lua/webnvim/lua/webnvim/clipboard.lua"),
    ),
    (
        "lua/webnvim/image.lua",
        include_str!("../../../lua/webnvim/lua/webnvim/image.lua"),
    ),
    (
        "lua/webnvim/preview.lua",
        include_str!("../../../lua/webnvim/lua/webnvim/preview.lua"),
    ),
    (
        "lua/webnvim/split_zoom.lua",
        include_str!("../../../lua/webnvim/lua/webnvim/split_zoom.lua"),
    ),
    (
        "lua/webnvim/shadow_sync.lua",
        include_str!("../../../lua/webnvim/lua/webnvim/shadow_sync.lua"),
    ),
];

/// Managed runtime directory holding the extracted `lua/webnvim/` companion plugin.
pub struct LuaRuntime {
    dir: TempDir,
}

impl LuaRuntime {
    /// Extracts the compile-time embedded `lua/webnvim/` tree into a daemon-owned directory.
    pub fn extract() -> Result<Self> {
        let dir = tempfile::Builder::new()
            .prefix("webnvim-lua-")
            .tempdir()
            .context("create managed directory for webnvim lua runtime")?;

        for (rel_path, contents) in EMBEDDED_FILES {
            let dest = dir.path().join(rel_path);
            if let Some(parent) = dest.parent() {
                std::fs::create_dir_all(parent)
                    .with_context(|| format!("create lua runtime dir {:?}", parent))?;
            }
            std::fs::write(&dest, contents)
                .with_context(|| format!("write embedded lua asset {:?}", dest))?;
        }

        Ok(Self { dir })
    }

    pub fn path(&self) -> &Path {
        self.dir.path()
    }

    /// Formats the `--cmd` argument appended to `nvim` before user config runs.
    pub fn rtp_cmd(&self) -> String {
        format!("set rtp+={}", escape_vim_path(&self.dir.path().to_string_lossy()))
    }

    /// Formats the `-c` post-init Lua command that restores the managed runtime directory
    /// if user config (such as `lazy.nvim`) reset `vim.opt.rtp`, and runs `plugin/webnvim.lua`.
    pub fn post_init_cmd(&self) -> String {
        format_post_init_cmd(&self.dir.path().to_string_lossy())
    }
}

fn format_post_init_cmd(path: &str) -> String {
    let lua_raw_path = escape_lua_string(path);
    let lua_rtp_path = escape_lua_string(&escape_vim_path(path));
    format!(
        "lua local p = {lua_raw_path}; local e = {lua_rtp_path}; \
         local norm = function(s) return (s:gsub('/+$', '')) end; \
         local has = false; \
         for _, v in ipairs(vim.api.nvim_list_runtime_paths()) do \
           if norm(v) == norm(p) then has = true; break end \
         end; \
         if not has then vim.o.rtp = (vim.o.rtp == '' and '' or (vim.o.rtp:gsub(',+$', '') .. ',')) .. e end; \
         vim.cmd('runtime plugin/webnvim.lua')"
    )
}

fn escape_lua_string(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\0' => out.push_str("\\0"),
            _ => out.push(ch),
        }
    }
    out.push('"');
    out
}

fn escape_vim_path(path: &str) -> String {
    let mut out = String::with_capacity(path.len());
    for ch in path.chars() {
        match ch {
            '\\' | ' ' | ',' => {
                out.push('\\');
                out.push(ch);
            }
            _ => out.push(ch),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_all_embedded_lua_assets() {
        let runtime = LuaRuntime::extract().expect("extract embedded lua runtime");
        for (rel_path, expected) in EMBEDDED_FILES {
            let extracted = std::fs::read_to_string(runtime.path().join(rel_path))
                .expect("read extracted lua file");
            assert_eq!(&extracted, expected);
        }
        assert!(runtime.rtp_cmd().starts_with("set rtp+="));
        assert!(runtime.path().join("lua/webnvim/split_zoom.lua").is_file());
        assert!(runtime.path().join("lua/webnvim/shadow_sync.lua").is_file());
    }

    #[test]
    fn escapes_spaces_commas_and_backslashes_for_set_rtp() {
        assert_eq!(
            escape_vim_path("/tmp/my path,1\\2"),
            "/tmp/my\\ path\\,1\\\\2"
        );
    }

    #[test]
    fn escapes_lua_strings_and_formats_post_init_cmd() {
        let escaped = escape_lua_string("/tmp/my \"quoted\",1\\2\n3");
        assert_eq!(escaped, "\"/tmp/my \\\"quoted\\\",1\\\\2\\n3\"");

        let cmd = format_post_init_cmd("/tmp/my \"path\",1\\2");
        assert!(cmd.starts_with("lua "));
        assert!(!cmd.contains('\n'));
        assert!(cmd.contains("local p = \"/tmp/my \\\"path\\\",1\\\\2\""));
        assert!(cmd.contains("local e = \"/tmp/my\\\\ \\\"path\\\"\\\\,1\\\\\\\\2\""));
        assert!(cmd.contains("vim.api.nvim_list_runtime_paths()"));
        assert!(cmd.contains("vim.cmd('runtime plugin/webnvim.lua')"));

        let runtime = LuaRuntime::extract().expect("extract embedded lua runtime");
        let runtime_cmd = runtime.post_init_cmd();
        assert!(runtime_cmd.contains(&*runtime.path().to_string_lossy()));
        assert!(runtime_cmd.contains("runtime plugin/webnvim.lua"));
    }
}
