use std::collections::VecDeque;

use webnvim_protocol::msgpack::{MsgpackCursor, MsgpackError};
use webnvim_protocol::{
    NOTIFY_SHADOW_SYNC, RPC_NOTIFICATION, SHADOW_FRAME_ACK, SHADOW_FRAME_CURSOR,
    SHADOW_FRAME_KEYMAP, SHADOW_FRAME_LINE_DELTA, SHADOW_FRAME_SNAPSHOT, ShadowAck, ShadowCursor,
    ShadowCursorUpdate, ShadowKeymapEntry, ShadowKeymapSnapshot, ShadowLineDelta, ShadowSnapshot,
    ShadowSyncFrame,
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShadowDocState {
    pub bufnr: u64,
    pub changedtick: u64,
    pub name: String,
    pub lines: Vec<String>,
    pub cursor: ShadowCursor,
    pub mode: String,
}

impl ShadowDocState {
    fn to_snapshot(&self, seq: u64, ack_seq: u64, keymaps: Vec<ShadowKeymapEntry>) -> ShadowSnapshot {
        ShadowSnapshot {
            seq,
            ack_seq,
            bufnr: self.bufnr,
            changedtick: self.changedtick,
            name: self.name.clone(),
            lines: self.lines.clone(),
            cursor: self.cursor,
            mode: self.mode.clone(),
            keymaps,
        }
    }

    fn apply_line_delta(&mut self, delta: &ShadowLineDelta) -> Result<(), DivergenceReason> {
        if delta.bufnr != self.bufnr {
            return Err(DivergenceReason::BufferMismatch);
        }
        let first = delta.firstline as usize;
        let last = delta.lastline as usize;
        if first > last || last > self.lines.len() {
            return Err(DivergenceReason::DeltaOutOfBounds);
        }
        self.lines.splice(first..last, delta.lines.iter().cloned());
        self.changedtick = delta.changedtick;
        if let Some(cursor) = delta.cursor {
            self.cursor = cursor;
        }
        if let Some(mode) = &delta.mode {
            self.mode.clone_from(mode);
        }
        Ok(())
    }

    fn diff_reason(&self, other: &Self) -> DivergenceReason {
        if self.bufnr != other.bufnr {
            DivergenceReason::BufferMismatch
        } else if self.lines != other.lines {
            DivergenceReason::LineMismatch
        } else if self.cursor != other.cursor {
            DivergenceReason::CursorMismatch
        } else if self.mode != other.mode {
            DivergenceReason::ModeMismatch
        } else {
            DivergenceReason::None
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
#[repr(u32)]
pub enum ReconcileStatus {
    #[default]
    Pending = 0,
    FastPathConfirmed = 1,
    DivergedRollback = 2,
    ReseedRequired = 3,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum DivergenceReason {
    #[default]
    None,
    BufferMismatch,
    LineMismatch,
    CursorMismatch,
    ModeMismatch,
    DeltaOutOfBounds,
    LineCountMismatch,
    Uninitialized,
}

impl DivergenceReason {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::None => "none",
            Self::BufferMismatch => "buffer_mismatch",
            Self::LineMismatch => "line_mismatch",
            Self::CursorMismatch => "cursor_mismatch",
            Self::ModeMismatch => "mode_mismatch",
            Self::DeltaOutOfBounds => "delta_out_of_bounds",
            Self::LineCountMismatch => "line_count_mismatch",
            Self::Uninitialized => "uninitialized",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InputClassification {
    Predictable,
    FallbackCustomMapping {
        lhs: String,
        rhs: String,
        buffer_local: bool,
    },
    FallbackUnsupportedMode {
        mode: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReconcileOutcome {
    pub status: ReconcileStatus,
    pub reason: DivergenceReason,
    pub acked_seq: u64,
    pub remote_seq: u64,
    pub reseed: Option<ShadowSnapshot>,
}

#[derive(Debug, Clone)]
struct PendingShadowStep {
    seq: u64,
    expected: ShadowDocState,
}

#[derive(Debug)]
pub struct ShadowStateMachine {
    next_seq: u64,
    acked_seq: u64,
    remote_seq: u64,
    remote: Option<ShadowDocState>,
    local: Option<ShadowDocState>,
    pending: VecDeque<PendingShadowStep>,
    keymaps: Vec<ShadowKeymapEntry>,
    divergence_count: u64,
    fast_path_confirm_count: u64,
    needs_reseed: bool,
    last_status: ReconcileStatus,
    last_reason: DivergenceReason,
    last_reseed: Option<ShadowSnapshot>,
}

impl Default for ShadowStateMachine {
    fn default() -> Self {
        Self::new()
    }
}

impl ShadowStateMachine {
    pub fn new() -> Self {
        Self {
            next_seq: 1,
            acked_seq: 0,
            remote_seq: 0,
            remote: None,
            local: None,
            pending: VecDeque::new(),
            keymaps: Vec::new(),
            divergence_count: 0,
            fast_path_confirm_count: 0,
            needs_reseed: false,
            last_status: ReconcileStatus::Pending,
            last_reason: DivergenceReason::None,
            last_reseed: None,
        }
    }

    pub fn last_seq(&self) -> u64 {
        self.next_seq.saturating_sub(1)
    }

    pub fn acked_seq(&self) -> u64 {
        self.acked_seq
    }

    pub fn remote_seq(&self) -> u64 {
        self.remote_seq
    }

    pub fn pending_count(&self) -> usize {
        self.pending.len()
    }

    pub fn divergence_count(&self) -> u64 {
        self.divergence_count
    }

    pub fn fast_path_confirm_count(&self) -> u64 {
        self.fast_path_confirm_count
    }

    pub fn needs_reseed(&self) -> bool {
        self.needs_reseed
    }

    pub fn last_status(&self) -> ReconcileStatus {
        self.last_status
    }

    pub fn last_reason(&self) -> DivergenceReason {
        self.last_reason
    }

    pub fn last_reseed(&self) -> Option<&ShadowSnapshot> {
        self.last_reseed.as_ref()
    }

    pub fn remote_state(&self) -> Option<&ShadowDocState> {
        self.remote.as_ref()
    }

    pub fn local_state(&self) -> Option<&ShadowDocState> {
        self.local.as_ref()
    }

    pub fn keymaps(&self) -> &[ShadowKeymapEntry] {
        &self.keymaps
    }

    /// Classifies an input key sequence in `mode` against the exported keymap snapshot.
    /// Returns fallback if `mode` is unsupported for shadow execution or if `keys` matches or
    /// prefixes a custom keymap.
    pub fn classify_input(&self, mode: &str, keys: &str) -> InputClassification {
        let Some(norm_mode) = normalize_keymap_mode(mode) else {
            return InputClassification::FallbackUnsupportedMode {
                mode: mode.to_string(),
            };
        };
        if keys.is_empty() {
            return InputClassification::Predictable;
        }
        let norm_keys = normalize_lhs_notation(keys);
        let check_plug = norm_keys.starts_with("<Plug>");

        // Prefer buffer-local mappings over global mappings on collision.
        let mut fallback: Option<InputClassification> = None;
        for entry in &self.keymaps {
            if !keymap_mode_matches(&entry.mode, norm_mode) {
                continue;
            }
            let norm_lhs = normalize_lhs_notation(&entry.lhs);
            if norm_lhs.is_empty() || (!check_plug && norm_lhs.starts_with("<Plug>")) {
                continue;
            }
            if norm_lhs == norm_keys
                || norm_lhs.starts_with(&norm_keys)
                || norm_keys.starts_with(&norm_lhs)
            {
                let candidate = InputClassification::FallbackCustomMapping {
                    lhs: entry.lhs.clone(),
                    rhs: entry.rhs.clone(),
                    buffer_local: entry.buffer_local,
                };
                if entry.buffer_local {
                    return candidate;
                }
                if fallback.is_none() {
                    fallback = Some(candidate);
                }
            }
        }

        fallback.unwrap_or(InputClassification::Predictable)
    }

    /// Records an optimistic local shadow execution step and returns its monotonic `seq`.
    pub fn begin_local_prediction(
        &mut self,
        bufnr: u64,
        changedtick: u64,
        lines: Vec<String>,
        cursor: ShadowCursor,
        mode: String,
    ) -> u64 {
        let seq = self.next_seq;
        self.next_seq = self.next_seq.saturating_add(1);
        let name = self
            .local
            .as_ref()
            .or(self.remote.as_ref())
            .map(|s| s.name.clone())
            .unwrap_or_default();
        let expected = ShadowDocState {
            bufnr,
            changedtick,
            name,
            lines,
            cursor,
            mode,
        };
        self.local = Some(expected.clone());
        self.pending.push_back(PendingShadowStep { seq, expected });
        seq
    }

    /// Applies an authoritative remote `ShadowSyncFrame` and reconciles pending local state.
    pub fn reconcile_frame(&mut self, frame: ShadowSyncFrame) -> ReconcileOutcome {
        let frame_seq = frame.seq();
        let frame_ack = frame.ack_seq();

        // Ignore duplicate/stale out-of-order non-snapshot frames.
        if !matches!(frame, ShadowSyncFrame::Snapshot(_))
            && frame_seq > 0
            && frame_seq <= self.remote_seq
        {
            return self.outcome(ReconcileStatus::Pending, DivergenceReason::None, None);
        }

        self.remote_seq = self.remote_seq.max(frame_seq);
        self.acked_seq = self.acked_seq.max(frame_ack);

        match frame {
            ShadowSyncFrame::Snapshot(snap) => {
                self.keymaps = snap.keymaps;
                self.needs_reseed = false;
                let remote_doc = ShadowDocState {
                    bufnr: snap.bufnr,
                    changedtick: snap.changedtick,
                    name: snap.name,
                    lines: snap.lines,
                    cursor: snap.cursor,
                    mode: snap.mode,
                };
                self.remote = Some(remote_doc);
                if self.local.is_none() {
                    self.local = self.remote.clone();
                    self.fast_path_confirm_count = self.fast_path_confirm_count.saturating_add(1);
                    return self.outcome(
                        ReconcileStatus::FastPathConfirmed,
                        DivergenceReason::None,
                        None,
                    );
                }
                self.reconcile_against_remote()
            }
            ShadowSyncFrame::LineDelta(delta) => {
                let Some(remote) = self.remote.as_mut() else {
                    return self.trigger_reseed_required(DivergenceReason::Uninitialized);
                };
                if let Err(reason) = remote.apply_line_delta(&delta) {
                    return self.trigger_reseed_required(reason);
                }
                self.reconcile_against_remote()
            }
            ShadowSyncFrame::Cursor(cur) => {
                let Some(remote) = self.remote.as_mut() else {
                    return self.trigger_reseed_required(DivergenceReason::Uninitialized);
                };
                if cur.bufnr != remote.bufnr {
                    return self.trigger_reseed_required(DivergenceReason::BufferMismatch);
                }
                remote.changedtick = cur.changedtick;
                remote.cursor = cur.cursor;
                remote.mode = cur.mode;
                self.reconcile_against_remote()
            }
            ShadowSyncFrame::Keymap(km) => {
                self.keymaps = km.keymaps;
                self.outcome(ReconcileStatus::Pending, DivergenceReason::None, None)
            }
            ShadowSyncFrame::Ack(ack) => {
                let Some(remote) = self.remote.as_mut() else {
                    return self.trigger_reseed_required(DivergenceReason::Uninitialized);
                };
                if ack.bufnr != remote.bufnr {
                    return self.trigger_reseed_required(DivergenceReason::BufferMismatch);
                }
                if ack.line_count as usize != remote.lines.len() {
                    return self.trigger_reseed_required(DivergenceReason::LineCountMismatch);
                }
                remote.changedtick = ack.changedtick;
                remote.cursor = ack.cursor;
                remote.mode = ack.mode;
                self.reconcile_against_remote()
            }
        }
    }

    /// Decodes a binary Msgpack-RPC frame; if it is a `NOTIFY_SHADOW_SYNC` notification, reconciles it.
    pub fn ingest_rpc_frame(&mut self, bytes: &[u8]) -> Result<Option<ReconcileOutcome>, String> {
        let Some(frame) = decode_shadow_sync_notification(bytes)? else {
            return Ok(None);
        };
        Ok(Some(self.reconcile_frame(frame)))
    }

    fn trigger_reseed_required(&mut self, reason: DivergenceReason) -> ReconcileOutcome {
        self.pending.clear();
        self.needs_reseed = true;
        self.divergence_count = self.divergence_count.saturating_add(1);
        self.outcome(ReconcileStatus::ReseedRequired, reason, None)
    }

    fn reconcile_against_remote(&mut self) -> ReconcileOutcome {
        let Some(remote) = self.remote.as_ref() else {
            return self.trigger_reseed_required(DivergenceReason::Uninitialized);
        };

        if self.pending.is_empty() {
            if let Some(local) = self.local.as_ref() {
                let reason = remote.diff_reason(local);
                if reason == DivergenceReason::None {
                    self.local = Some(remote.clone());
                    self.fast_path_confirm_count = self.fast_path_confirm_count.saturating_add(1);
                    return self.outcome(
                        ReconcileStatus::FastPathConfirmed,
                        DivergenceReason::None,
                        None,
                    );
                }
                return self.rollback_to_remote(reason);
            }
            self.local = Some(remote.clone());
            self.fast_path_confirm_count = self.fast_path_confirm_count.saturating_add(1);
            return self.outcome(
                ReconcileStatus::FastPathConfirmed,
                DivergenceReason::None,
                None,
            );
        }

        let mut confirmed_step: Option<PendingShadowStep> = None;
        while let Some(front) = self.pending.front() {
            if front.seq <= self.acked_seq {
                confirmed_step = self.pending.pop_front();
            } else {
                break;
            }
        }

        let Some(step) = confirmed_step else {
            return self.outcome(ReconcileStatus::Pending, DivergenceReason::None, None);
        };

        let reason = remote.diff_reason(&step.expected);
        if reason == DivergenceReason::None {
            if self.pending.is_empty() {
                self.local = Some(remote.clone());
            }
            self.fast_path_confirm_count = self.fast_path_confirm_count.saturating_add(1);
            self.outcome(
                ReconcileStatus::FastPathConfirmed,
                DivergenceReason::None,
                None,
            )
        } else {
            self.rollback_to_remote(reason)
        }
    }

    fn rollback_to_remote(&mut self, reason: DivergenceReason) -> ReconcileOutcome {
        self.pending.clear();
        self.divergence_count = self.divergence_count.saturating_add(1);
        let remote = self.remote.clone().expect("remote state present on rollback");
        let reseed = remote.to_snapshot(self.remote_seq, self.acked_seq, self.keymaps.clone());
        self.local = Some(remote);
        self.outcome(ReconcileStatus::DivergedRollback, reason, Some(reseed))
    }

    fn outcome(
        &mut self,
        status: ReconcileStatus,
        reason: DivergenceReason,
        reseed: Option<ShadowSnapshot>,
    ) -> ReconcileOutcome {
        self.last_status = status;
        self.last_reason = reason;
        self.last_reseed = reseed.clone();
        ReconcileOutcome {
            status,
            reason,
            acked_seq: self.acked_seq,
            remote_seq: self.remote_seq,
            reseed,
        }
    }
}

fn normalize_keymap_mode(mode: &str) -> Option<&'static str> {
    let primary = mode.chars().next()?;
    match primary {
        'n' => {
            if mode.starts_with("no") {
                Some("o")
            } else {
                Some("n")
            }
        }
        'i' => Some("i"),
        'v' | 'V' | '\x16' => Some("v"),
        'x' => Some("x"),
        'o' => Some("o"),
        _ => None,
    }
}

fn keymap_mode_matches(entry_mode: &str, active_mode: &str) -> bool {
    if entry_mode == active_mode || entry_mode.is_empty() {
        return true;
    }
    match active_mode {
        "v" => entry_mode == "v" || entry_mode == "x",
        "x" => entry_mode == "v" || entry_mode == "x",
        _ => false,
    }
}

fn normalize_lhs_notation(s: &str) -> String {
    s.replace("<Space>", " ")
        .replace("<space>", " ")
        .replace("<SPACE>", " ")
}

/// Zero-copy `MsgpackCursor` decoder for `NOTIFY_SHADOW_SYNC` RPC notifications.
/// Returns `Ok(None)` for non-notification frames or notifications with other method names.
pub fn decode_shadow_sync_notification(bytes: &[u8]) -> Result<Option<ShadowSyncFrame>, String> {
    decode_shadow_sync_inner(bytes).map_err(|e| e.to_string())
}

enum DecodeShadowErr {
    Wire(MsgpackError),
    Msg(String),
}

impl From<MsgpackError> for DecodeShadowErr {
    fn from(err: MsgpackError) -> Self {
        Self::Wire(err)
    }
}

impl std::fmt::Display for DecodeShadowErr {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Wire(e) => e.fmt(f),
            Self::Msg(s) => f.write_str(s),
        }
    }
}

fn decode_shadow_sync_inner(bytes: &[u8]) -> Result<Option<ShadowSyncFrame>, DecodeShadowErr> {
    let mut c = MsgpackCursor::new(bytes);
    let Some(arr_len) = c.read_array_len()? else {
        return Err(DecodeShadowErr::Msg(
            "msgpack-rpc frame is not an array".to_string(),
        ));
    };
    if arr_len < 3 {
        return Ok(None);
    }
    let Some(msg_type) = c.read_u64()? else {
        return Ok(None);
    };
    if msg_type != RPC_NOTIFICATION {
        return Ok(None);
    }
    let Some(method) = c.read_str()? else {
        return Ok(None);
    };
    if method != NOTIFY_SHADOW_SYNC {
        return Ok(None);
    }
    let Some(params_len) = c.read_array_len()? else {
        return Err(DecodeShadowErr::Msg(
            "shadow sync params is not an array".to_string(),
        ));
    };
    if params_len == 0 {
        return Err(DecodeShadowErr::Msg(
            "shadow sync params array is empty".to_string(),
        ));
    }
    let frame = decode_shadow_payload(&mut c)?;
    Ok(Some(frame))
}

fn decode_shadow_payload(c: &mut MsgpackCursor<'_>) -> Result<ShadowSyncFrame, DecodeShadowErr> {
    let Some(map_len) = c.read_map_len()? else {
        return Err(DecodeShadowErr::Msg(
            "shadow sync payload is not a map".to_string(),
        ));
    };

    let mut kind: Option<String> = None;
    let mut seq: u64 = 0;
    let mut ack_seq: u64 = 0;
    let mut bufnr: u64 = 0;
    let mut changedtick: u64 = 0;
    let mut name = String::new();
    let mut lines: Vec<String> = Vec::new();
    let mut cursor: Option<ShadowCursor> = None;
    let mut mode: Option<String> = None;
    let mut keymaps: Vec<ShadowKeymapEntry> = Vec::new();
    let mut firstline: u32 = 0;
    let mut lastline: u32 = 0;
    let mut new_lastline: u32 = 0;
    let mut line_count: u32 = 0;

    for _ in 0..map_len {
        let Some(key) = c.read_str()? else {
            c.skip_value()?;
            continue;
        };
        match key {
            "kind" => kind = c.read_str()?.map(str::to_string),
            "seq" => seq = c.read_u64()?.unwrap_or(0),
            "ack_seq" => ack_seq = c.read_u64()?.unwrap_or(0),
            "bufnr" => bufnr = c.read_u64()?.unwrap_or(0),
            "changedtick" => changedtick = c.read_u64()?.unwrap_or(0),
            "name" => {
                if let Some(s) = c.read_str()? {
                    name = s.to_string();
                }
            }
            "lines" => lines = read_string_vec(c)?,
            "cursor" => cursor = read_cursor(c)?,
            "mode" => mode = c.read_str()?.map(str::to_string),
            "keymaps" => keymaps = read_keymap_vec(c)?,
            "firstline" => firstline = c.read_u64()?.unwrap_or(0) as u32,
            "lastline" => lastline = c.read_u64()?.unwrap_or(0) as u32,
            "new_lastline" => new_lastline = c.read_u64()?.unwrap_or(0) as u32,
            "line_count" => line_count = c.read_u64()?.unwrap_or(0) as u32,
            _ => c.skip_value()?,
        }
    }

    match kind.as_deref() {
        Some(SHADOW_FRAME_SNAPSHOT) => Ok(ShadowSyncFrame::Snapshot(ShadowSnapshot {
            seq,
            ack_seq,
            bufnr,
            changedtick,
            name,
            lines,
            cursor: cursor.unwrap_or_default(),
            mode: mode.unwrap_or_else(|| "n".to_string()),
            keymaps,
        })),
        Some(SHADOW_FRAME_LINE_DELTA) => Ok(ShadowSyncFrame::LineDelta(ShadowLineDelta {
            seq,
            ack_seq,
            bufnr,
            changedtick,
            firstline,
            lastline,
            new_lastline,
            lines,
            cursor,
            mode,
        })),
        Some(SHADOW_FRAME_CURSOR) => Ok(ShadowSyncFrame::Cursor(ShadowCursorUpdate {
            seq,
            ack_seq,
            bufnr,
            changedtick,
            cursor: cursor.unwrap_or_default(),
            mode: mode.unwrap_or_else(|| "n".to_string()),
        })),
        Some(SHADOW_FRAME_KEYMAP) => Ok(ShadowSyncFrame::Keymap(ShadowKeymapSnapshot {
            seq,
            ack_seq,
            bufnr,
            keymaps,
        })),
        Some(SHADOW_FRAME_ACK) => Ok(ShadowSyncFrame::Ack(ShadowAck {
            seq,
            ack_seq,
            bufnr,
            changedtick,
            cursor: cursor.unwrap_or_default(),
            mode: mode.unwrap_or_else(|| "n".to_string()),
            line_count,
        })),
        other => Err(DecodeShadowErr::Msg(format!(
            "unknown shadow sync frame kind: {other:?}"
        ))),
    }
}

fn read_string_vec(c: &mut MsgpackCursor<'_>) -> Result<Vec<String>, MsgpackError> {
    let Some(len) = c.read_array_len()? else {
        return Ok(Vec::new());
    };
    let mut out = Vec::with_capacity(len.min(c.remaining()));
    for _ in 0..len {
        out.push(c.read_str()?.unwrap_or_default().to_string());
    }
    Ok(out)
}

fn read_cursor(c: &mut MsgpackCursor<'_>) -> Result<Option<ShadowCursor>, MsgpackError> {
    let Some(len) = c.read_map_len()? else {
        return Ok(None);
    };
    let mut cur = ShadowCursor::default();
    for _ in 0..len {
        let Some(k) = c.read_str()? else {
            c.skip_value()?;
            continue;
        };
        match k {
            "row" => cur.row = c.read_u64()?.unwrap_or(0) as u32,
            "col" => cur.col = c.read_u64()?.unwrap_or(0) as u32,
            _ => c.skip_value()?,
        }
    }
    Ok(Some(cur))
}

fn read_keymap_vec(c: &mut MsgpackCursor<'_>) -> Result<Vec<ShadowKeymapEntry>, MsgpackError> {
    let Some(len) = c.read_array_len()? else {
        return Ok(Vec::new());
    };
    let mut out = Vec::with_capacity(len.min(c.remaining()));
    for _ in 0..len {
        let Some(map_len) = c.read_map_len()? else {
            continue;
        };
        let mut entry = ShadowKeymapEntry {
            mode: String::new(),
            lhs: String::new(),
            rhs: String::new(),
            expr: false,
            nowait: false,
            silent: false,
            buffer_local: false,
            desc: None,
        };
        for _ in 0..map_len {
            let Some(k) = c.read_str()? else {
                c.skip_value()?;
                continue;
            };
            match k {
                "mode" => {
                    if let Some(s) = c.read_str()? {
                        entry.mode = s.to_string();
                    }
                }
                "lhs" => {
                    if let Some(s) = c.read_str()? {
                        entry.lhs = s.to_string();
                    }
                }
                "rhs" => {
                    if let Some(s) = c.read_str()? {
                        entry.rhs = s.to_string();
                    }
                }
                "expr" => entry.expr = c.read_bool()?.unwrap_or(false),
                "nowait" => entry.nowait = c.read_bool()?.unwrap_or(false),
                "silent" => entry.silent = c.read_bool()?.unwrap_or(false),
                "buffer_local" => entry.buffer_local = c.read_bool()?.unwrap_or(false),
                "desc" => entry.desc = c.read_str()?.map(str::to_string),
                _ => c.skip_value()?,
            }
        }
        out.push(entry);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rmpv::Value;

    fn encode_shadow_rpc(payload: Value) -> Vec<u8> {
        let frame = Value::Array(vec![
            Value::from(RPC_NOTIFICATION),
            Value::from(NOTIFY_SHADOW_SYNC),
            Value::Array(vec![payload]),
        ]);
        let mut buf = Vec::new();
        rmpv::encode::write_value(&mut buf, &frame).expect("encode shadow rpc frame");
        buf
    }

    fn map_cursor(row: u32, col: u32) -> Value {
        Value::Map(vec![
            (Value::from("row"), Value::from(row)),
            (Value::from("col"), Value::from(col)),
        ])
    }

    fn sample_snapshot_frame(
        seq: u64,
        ack_seq: u64,
        lines: Vec<&str>,
        cursor: ShadowCursor,
        mode: &str,
        keymaps: Vec<ShadowKeymapEntry>,
    ) -> ShadowSyncFrame {
        ShadowSyncFrame::Snapshot(ShadowSnapshot {
            seq,
            ack_seq,
            bufnr: 1,
            changedtick: 2,
            name: "main.rs".to_string(),
            lines: lines.into_iter().map(str::to_string).collect(),
            cursor,
            mode: mode.to_string(),
            keymaps,
        })
    }

    #[test]
    fn decodes_all_shadow_sync_msgpack_notifications_zero_rmpv() {
        let snap_bytes = encode_shadow_rpc(Value::Map(vec![
            (Value::from("kind"), Value::from(SHADOW_FRAME_SNAPSHOT)),
            (Value::from("seq"), Value::from(1)),
            (Value::from("ack_seq"), Value::from(0)),
            (Value::from("bufnr"), Value::from(4)),
            (Value::from("changedtick"), Value::from(9)),
            (Value::from("name"), Value::from("lib.rs")),
            (
                Value::from("lines"),
                Value::Array(vec![Value::from("alpha"), Value::from("beta")]),
            ),
            (Value::from("cursor"), map_cursor(1, 2)),
            (Value::from("mode"), Value::from("n")),
            (
                Value::from("keymaps"),
                Value::Array(vec![Value::Map(vec![
                    (Value::from("mode"), Value::from("n")),
                    (Value::from("lhs"), Value::from(" ff")),
                    (Value::from("rhs"), Value::from("<Cmd>Files<CR>")),
                    (Value::from("silent"), Value::from(true)),
                    (Value::from("buffer_local"), Value::from(true)),
                ])]),
            ),
        ]));

        let decoded = decode_shadow_sync_notification(&snap_bytes)
            .expect("decode snapshot")
            .expect("shadow frame");
        assert_eq!(
            decoded,
            ShadowSyncFrame::Snapshot(ShadowSnapshot {
                seq: 1,
                ack_seq: 0,
                bufnr: 4,
                changedtick: 9,
                name: "lib.rs".to_string(),
                lines: vec!["alpha".to_string(), "beta".to_string()],
                cursor: ShadowCursor { row: 1, col: 2 },
                mode: "n".to_string(),
                keymaps: vec![ShadowKeymapEntry {
                    mode: "n".to_string(),
                    lhs: " ff".to_string(),
                    rhs: "<Cmd>Files<CR>".to_string(),
                    expr: false,
                    nowait: false,
                    silent: true,
                    buffer_local: true,
                    desc: None,
                }],
            })
        );

        let delta_bytes = encode_shadow_rpc(Value::Map(vec![
            (Value::from("kind"), Value::from(SHADOW_FRAME_LINE_DELTA)),
            (Value::from("seq"), Value::from(2)),
            (Value::from("ack_seq"), Value::from(1)),
            (Value::from("bufnr"), Value::from(4)),
            (Value::from("changedtick"), Value::from(10)),
            (Value::from("firstline"), Value::from(1)),
            (Value::from("lastline"), Value::from(2)),
            (Value::from("new_lastline"), Value::from(3)),
            (
                Value::from("lines"),
                Value::Array(vec![Value::from("beta2"), Value::from("gamma")]),
            ),
            (Value::from("cursor"), map_cursor(2, 5)),
            (Value::from("mode"), Value::from("i")),
        ]));
        let decoded_delta = decode_shadow_sync_notification(&delta_bytes)
            .expect("decode delta")
            .expect("delta frame");
        assert!(matches!(decoded_delta, ShadowSyncFrame::LineDelta(_)));

        let ack_bytes = encode_shadow_rpc(Value::Map(vec![
            (Value::from("kind"), Value::from(SHADOW_FRAME_ACK)),
            (Value::from("seq"), Value::from(3)),
            (Value::from("ack_seq"), Value::from(2)),
            (Value::from("bufnr"), Value::from(4)),
            (Value::from("changedtick"), Value::from(10)),
            (Value::from("cursor"), map_cursor(2, 5)),
            (Value::from("mode"), Value::from("i")),
            (Value::from("line_count"), Value::from(3)),
        ]));
        let decoded_ack = decode_shadow_sync_notification(&ack_bytes)
            .expect("decode ack")
            .expect("ack frame");
        assert!(matches!(decoded_ack, ShadowSyncFrame::Ack(_)));

        // Non-shadow notification returns Ok(None)
        let other = {
            let mut b = Vec::new();
            rmpv::encode::write_value(
                &mut b,
                &Value::Array(vec![
                    Value::from(RPC_NOTIFICATION),
                    Value::from("webnvim_mode"),
                    Value::Array(vec![Value::from("normal")]),
                ]),
            )
            .unwrap();
            b
        };
        assert_eq!(decode_shadow_sync_notification(&other).unwrap(), None);
    }

    #[test]
    fn monotonic_seq_ack_and_fast_path_confirmation() {
        let mut sm = ShadowStateMachine::new();
        let initial = sample_snapshot_frame(
            1,
            0,
            vec!["hello"],
            ShadowCursor { row: 0, col: 5 },
            "i",
            vec![],
        );
        let init_outcome = sm.reconcile_frame(initial);
        assert_eq!(init_outcome.status, ReconcileStatus::FastPathConfirmed);
        assert_eq!(sm.remote_seq(), 1);

        let seq1 = sm.begin_local_prediction(
            1,
            3,
            vec!["hello!".to_string()],
            ShadowCursor { row: 0, col: 6 },
            "i".to_string(),
        );
        let seq2 = sm.begin_local_prediction(
            1,
            4,
            vec!["hello!?".to_string()],
            ShadowCursor { row: 0, col: 7 },
            "i".to_string(),
        );
        assert_eq!(seq1, 1);
        assert_eq!(seq2, 2);
        assert_eq!(sm.last_seq(), 2);
        assert_eq!(sm.pending_count(), 2);

        // Stale frame with ack_seq=0 keeps predictions pending
        let stale = sm.reconcile_frame(ShadowSyncFrame::Cursor(ShadowCursorUpdate {
            seq: 2,
            ack_seq: 0,
            bufnr: 1,
            changedtick: 2,
            cursor: ShadowCursor { row: 0, col: 5 },
            mode: "i".to_string(),
        }));
        assert_eq!(stale.status, ReconcileStatus::Pending);
        assert_eq!(sm.pending_count(), 2);

        // Remote applies line_delta confirming seq 1 while seq 2 stays optimistically pending
        let delta_ack_1 = sm.reconcile_frame(ShadowSyncFrame::LineDelta(ShadowLineDelta {
            seq: 3,
            ack_seq: 1,
            bufnr: 1,
            changedtick: 3,
            firstline: 0,
            lastline: 1,
            new_lastline: 1,
            lines: vec!["hello!".to_string()],
            cursor: Some(ShadowCursor { row: 0, col: 6 }),
            mode: Some("i".to_string()),
        }));
        assert_eq!(delta_ack_1.status, ReconcileStatus::FastPathConfirmed);
        assert_eq!(delta_ack_1.acked_seq, 1);
        assert_eq!(sm.pending_count(), 1);
        assert_eq!(sm.local_state().unwrap().lines, vec!["hello!?"]);

        // Remote confirms seq 2 via Ack
        let delta_ack_2 = sm.reconcile_frame(ShadowSyncFrame::LineDelta(ShadowLineDelta {
            seq: 4,
            ack_seq: 1,
            bufnr: 1,
            changedtick: 4,
            firstline: 0,
            lastline: 1,
            new_lastline: 1,
            lines: vec!["hello!?".to_string()],
            cursor: Some(ShadowCursor { row: 0, col: 7 }),
            mode: Some("i".to_string()),
        }));
        assert_eq!(delta_ack_2.status, ReconcileStatus::Pending);
        let final_ack = sm.reconcile_frame(ShadowSyncFrame::Ack(ShadowAck {
            seq: 5,
            ack_seq: 2,
            bufnr: 1,
            changedtick: 4,
            cursor: ShadowCursor { row: 0, col: 7 },
            mode: "i".to_string(),
            line_count: 1,
        }));
        assert_eq!(final_ack.status, ReconcileStatus::FastPathConfirmed);
        assert_eq!(final_ack.acked_seq, 2);
        assert_eq!(sm.pending_count(), 0);
        assert_eq!(sm.divergence_count(), 0);
        assert_eq!(sm.fast_path_confirm_count(), 3);
    }

    #[test]
    fn detects_divergence_and_emits_authoritative_rollback_reseed() {
        let mut sm = ShadowStateMachine::new();
        sm.reconcile_frame(sample_snapshot_frame(
            1,
            0,
            vec!["let a = 1;"],
            ShadowCursor { row: 0, col: 10 },
            "i",
            vec![],
        ));

        let seq1 = sm.begin_local_prediction(
            1,
            3,
            vec!["let a = 1;(".to_string()],
            ShadowCursor { row: 0, col: 11 },
            "i".to_string(),
        );
        assert_eq!(seq1, 1);

        // Remote autopairs plugin turns `(` into `()` and keeps cursor inside parens
        let outcome = sm.reconcile_frame(ShadowSyncFrame::LineDelta(ShadowLineDelta {
            seq: 2,
            ack_seq: 1,
            bufnr: 1,
            changedtick: 3,
            firstline: 0,
            lastline: 1,
            new_lastline: 1,
            lines: vec!["let a = 1;()".to_string()],
            cursor: Some(ShadowCursor { row: 0, col: 11 }),
            mode: Some("i".to_string()),
        }));
        assert_eq!(outcome.status, ReconcileStatus::DivergedRollback);
        assert_eq!(outcome.reason, DivergenceReason::LineMismatch);
        assert_eq!(sm.divergence_count(), 1);
        assert_eq!(sm.pending_count(), 0);
        assert_eq!(sm.local_state().unwrap().lines, vec!["let a = 1;()"]);
        let reseed = outcome.reseed.expect("authoritative reseed snapshot");
        assert_eq!(reseed.lines, vec!["let a = 1;()"]);
        assert_eq!(reseed.cursor, ShadowCursor { row: 0, col: 11 });

        // Idle unsolicited LSP edit also triggers DivergedRollback with reseed
        let lsp_edit = sm.reconcile_frame(ShadowSyncFrame::LineDelta(ShadowLineDelta {
            seq: 3,
            ack_seq: 1,
            bufnr: 1,
            changedtick: 4,
            firstline: 0,
            lastline: 1,
            new_lastline: 2,
            lines: vec!["use std::fmt;".to_string(), "let a = 1;()".to_string()],
            cursor: Some(ShadowCursor { row: 1, col: 11 }),
            mode: Some("i".to_string()),
        }));
        assert_eq!(lsp_edit.status, ReconcileStatus::DivergedRollback);
        assert_eq!(sm.divergence_count(), 2);
        assert_eq!(
            lsp_edit.reseed.unwrap().lines,
            vec!["use std::fmt;", "let a = 1;()"]
        );
    }

    #[test]
    fn incremental_line_delta_handles_insert_replace_delete_and_oob() {
        let mut sm = ShadowStateMachine::new();
        sm.reconcile_frame(sample_snapshot_frame(
            1,
            0,
            vec!["one", "two", "three"],
            ShadowCursor { row: 0, col: 0 },
            "n",
            vec![],
        ));

        // Delete middle line ("two") -> [1, 2) replaced with []
        let del = sm.reconcile_frame(ShadowSyncFrame::LineDelta(ShadowLineDelta {
            seq: 2,
            ack_seq: 0,
            bufnr: 1,
            changedtick: 3,
            firstline: 1,
            lastline: 2,
            new_lastline: 1,
            lines: vec![],
            cursor: Some(ShadowCursor { row: 1, col: 0 }),
            mode: Some("n".to_string()),
        }));
        assert_eq!(del.status, ReconcileStatus::DivergedRollback);
        assert_eq!(sm.remote_state().unwrap().lines, vec!["one", "three"]);

        // Out-of-bounds delta flags ReseedRequired
        let oob = sm.reconcile_frame(ShadowSyncFrame::LineDelta(ShadowLineDelta {
            seq: 3,
            ack_seq: 0,
            bufnr: 1,
            changedtick: 4,
            firstline: 10,
            lastline: 11,
            new_lastline: 11,
            lines: vec!["bad".to_string()],
            cursor: None,
            mode: None,
        }));
        assert_eq!(oob.status, ReconcileStatus::ReseedRequired);
        assert_eq!(oob.reason, DivergenceReason::DeltaOutOfBounds);
        assert!(sm.needs_reseed());
    }

    #[test]
    fn keymap_snapshot_classifies_predictable_vs_custom_fallback_triggers() {
        let mut sm = ShadowStateMachine::new();
        sm.reconcile_frame(sample_snapshot_frame(
            1,
            0,
            vec!["abc"],
            ShadowCursor { row: 0, col: 0 },
            "n",
            vec![
                ShadowKeymapEntry {
                    mode: "n".to_string(),
                    lhs: " ff".to_string(),
                    rhs: "<Cmd>Telescope find_files<CR>".to_string(),
                    expr: false,
                    nowait: false,
                    silent: true,
                    buffer_local: false,
                    desc: None,
                },
                ShadowKeymapEntry {
                    mode: "i".to_string(),
                    lhs: "jk".to_string(),
                    rhs: "<Esc>".to_string(),
                    expr: false,
                    nowait: false,
                    silent: true,
                    buffer_local: true,
                    desc: None,
                },
            ],
        ));

        // Normal mode: standard unmapped motion is predictable
        assert_eq!(sm.classify_input("n", "l"), InputClassification::Predictable);
        // Normal mode: `<Space>` / `" "` is a prefix of `" ff"` -> fallback
        assert!(matches!(
            sm.classify_input("n", " "),
            InputClassification::FallbackCustomMapping { lhs, .. } if lhs == " ff"
        ));
        assert!(matches!(
            sm.classify_input("n", "<Space>"),
            InputClassification::FallbackCustomMapping { lhs, .. } if lhs == " ff"
        ));
        // Insert mode: `j` is prefix of `jk` -> fallback, `a` is predictable
        assert!(matches!(
            sm.classify_input("i", "j"),
            InputClassification::FallbackCustomMapping { lhs, buffer_local: true, .. } if lhs == "jk"
        ));
        assert_eq!(sm.classify_input("i", "a"), InputClassification::Predictable);
        // Cmdline mode is unsupported for local shadow prediction
        assert!(matches!(
            sm.classify_input("c", "w"),
            InputClassification::FallbackUnsupportedMode { .. }
        ));
    }
}
