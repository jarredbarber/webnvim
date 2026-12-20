import assert from 'node:assert/strict';
import test from 'node:test';
import { EditorState, Text } from '@codemirror/state';
import {
  BufSyncReconciler,
  changeSetToBufSyncEdits,
  computeLineDeltaChange,
  isRemoteSyncTransaction,
  remoteSyncAnnotation,
  splitReplacementLines,
  utf16OffsetToUtf8ByteOffset,
} from './bufSyncReconciler.ts';
import type { BufSyncTextEdit } from '../net/protocol.generated.ts';

function simulateLuaSequentialEdits(initialLines: string[], edits: readonly BufSyncTextEdit[]): string[] {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let lines = [...initialLines];

  for (const edit of edits) {
    assert.ok(edit.start_row >= 0 && edit.end_row >= edit.start_row);
    assert.ok(edit.start_col !== undefined && edit.end_col !== undefined);
    assert.ok(edit.start_row < lines.length && edit.end_row < lines.length);
    for (const r of edit.replacement) {
      assert.equal(r.includes('\n'), false, 'replacement line must not contain \\n');
    }

    const firstBytes = encoder.encode(lines[edit.start_row]);
    const lastBytes = encoder.encode(lines[edit.end_row]);
    assert.ok(edit.start_col <= firstBytes.length, 'start_col out of bounds');
    assert.ok(edit.end_col <= lastBytes.length, 'end_col out of bounds');

    const prefix = decoder.decode(firstBytes.slice(0, edit.start_col));
    const suffix = decoder.decode(lastBytes.slice(edit.end_col));

    const inserted: string[] = [];
    if (edit.replacement.length === 0) {
      inserted.push(prefix + suffix);
    } else if (edit.replacement.length === 1) {
      inserted.push(prefix + edit.replacement[0] + suffix);
    } else {
      inserted.push(prefix + edit.replacement[0]);
      for (let i = 1; i < edit.replacement.length - 1; i += 1) {
        inserted.push(edit.replacement[i]);
      }
      inserted.push(edit.replacement[edit.replacement.length - 1] + suffix);
    }

    lines = [
      ...lines.slice(0, edit.start_row),
      ...inserted,
      ...lines.slice(edit.end_row + 1),
    ];
  }

  return lines;
}

test('utf16OffsetToUtf8ByteOffset converts ASCII, CJK, accented, and emoji offsets', () => {
  assert.equal(utf16OffsetToUtf8ByteOffset('hello', 0), 0);
  assert.equal(utf16OffsetToUtf8ByteOffset('hello', 3), 3);
  assert.equal(utf16OffsetToUtf8ByteOffset('hello', 99), 5);

  // 'é' is 1 UTF-16 code unit, 2 UTF-8 bytes
  assert.equal(utf16OffsetToUtf8ByteOffset('café!', 4), 5);

  // '你' and '好' are 1 UTF-16 code unit each, 3 UTF-8 bytes each
  assert.equal(utf16OffsetToUtf8ByteOffset('你好world', 2), 6);

  // '😀' is 2 UTF-16 code units (surrogate pair), 4 UTF-8 bytes
  assert.equal(utf16OffsetToUtf8ByteOffset('a😀b', 1), 1);
  assert.equal(utf16OffsetToUtf8ByteOffset('a😀b', 3), 5);
  assert.equal(utf16OffsetToUtf8ByteOffset('a😀b', 4), 6);
});

test('splitReplacementLines strips CRLF/CR and guarantees no embedded newlines', () => {
  assert.deepEqual(splitReplacementLines(''), ['']);
  assert.deepEqual(splitReplacementLines('hello'), ['hello']);
  assert.deepEqual(splitReplacementLines('a\nb\nc'), ['a', 'b', 'c']);
  assert.deepEqual(splitReplacementLines('\n'), ['', '']);
  assert.deepEqual(splitReplacementLines('a\r\nb\rc'), ['a', 'b', 'c']);
});

test('changeSetToBufSyncEdits handles single-line, multi-line, and UTF-8 offsets', () => {
  const state0 = EditorState.create({ doc: 'héllo 🌍 world\nsecond line' });
  // Replace 'world' with 'two\nlines'
  const worldFrom = state0.doc.toString().indexOf('world');
  const tr1 = state0.update({
    changes: { from: worldFrom, to: worldFrom + 5, insert: 'two\nlines' },
  });
  const edits1 = changeSetToBufSyncEdits(tr1.startState.doc, tr1.changes);
  assert.equal(edits1.length, 1);
  // 'héllo 🌍 ' => h(1)+é(2)+llo (4)+🌍(4)+space(1) = 12 bytes
  assert.deepEqual(edits1[0], {
    start_row: 0,
    start_col: 12,
    end_row: 0,
    end_col: 17,
    replacement: ['two', 'lines'],
  });
  assert.equal(
    simulateLuaSequentialEdits(tr1.startState.doc.toJSON(), edits1).join('\n'),
    tr1.newDoc.toString(),
  );

  // Multi-line deletion spanning line 0..1
  const tr2 = tr1.state.update({
    changes: { from: 2, to: tr1.newDoc.length - 4, insert: '' },
  });
  const edits2 = changeSetToBufSyncEdits(tr2.startState.doc, tr2.changes);
  assert.equal(
    simulateLuaSequentialEdits(tr2.startState.doc.toJSON(), edits2).join('\n'),
    tr2.newDoc.toString(),
  );
});

test('changeSetToBufSyncEdits emits multi-change transactions in reverse order for atomic Lua replay', () => {
  const state = EditorState.create({ doc: 'alpha\nbeta\ngamma' });
  const tr = state.update({
    changes: [
      { from: 1, to: 4, insert: 'LPHA\nNEW' }, // line 0 multi-line expand
      { from: 6, to: 10, insert: 'B' }, // line 1 shrink
      { from: 11, to: 16, insert: 'GAMMA!' }, // line 2 expand
    ],
  });

  const edits = changeSetToBufSyncEdits(tr.startState.doc, tr.changes);
  assert.equal(edits.length, 3);
  assert.ok(edits[0].start_row >= edits[1].start_row);
  assert.ok(edits[1].start_row >= edits[2].start_row);
  assert.equal(
    simulateLuaSequentialEdits(tr.startState.doc.toJSON(), edits).join('\n'),
    tr.newDoc.toString(),
  );
});

test('changeSetToBufSyncEdits returns empty array for no-op change set', () => {
  const state = EditorState.create({ doc: 'unchanged' });
  const tr = state.update({ selection: { anchor: 2 } });
  assert.deepEqual(changeSetToBufSyncEdits(tr.startState.doc, tr.changes), []);
});

test('computeLineDeltaChange handles noop, replace, insert, delete, and out-of-bounds', () => {
  const doc = Text.of(['one', 'two', 'three']);

  // on_changedtick empty delta
  assert.deepEqual(computeLineDeltaChange(doc, 0, 0, []), { kind: 'noop' });

  // Replace middle line
  const rep = computeLineDeltaChange(doc, 1, 2, ['TWO', 'TWO_B']);
  assert.equal(rep.kind, 'change');
  if (rep.kind === 'change') {
    assert.equal(doc.replace(rep.from, rep.to, Text.of(rep.insert.split('\n'))).toString(), 'one\nTWO\nTWO_B\nthree');
  }

  // Insert at top, middle, end
  const insTop = computeLineDeltaChange(doc, 0, 0, ['zero']);
  assert.equal(insTop.kind, 'change');
  if (insTop.kind === 'change') {
    assert.equal(doc.replace(insTop.from, insTop.to, Text.of(insTop.insert.split('\n'))).toString(), 'zero\none\ntwo\nthree');
  }

  const insMid = computeLineDeltaChange(doc, 1, 1, ['mid']);
  assert.equal(insMid.kind, 'change');
  if (insMid.kind === 'change') {
    assert.equal(doc.replace(insMid.from, insMid.to, Text.of(insMid.insert.split('\n'))).toString(), 'one\nmid\ntwo\nthree');
  }

  const insEnd = computeLineDeltaChange(doc, 3, 3, ['four']);
  assert.equal(insEnd.kind, 'change');
  if (insEnd.kind === 'change') {
    assert.equal(doc.replace(insEnd.from, insEnd.to, Text.of(insEnd.insert.split('\n'))).toString(), 'one\ntwo\nthree\nfour');
  }

  // Delete top, middle, bottom, all
  const delTop = computeLineDeltaChange(doc, 0, 1, []);
  assert.equal(delTop.kind, 'change');
  if (delTop.kind === 'change') {
    assert.equal(doc.replace(delTop.from, delTop.to, Text.empty).toString(), 'two\nthree');
  }

  const delMid = computeLineDeltaChange(doc, 1, 2, []);
  assert.equal(delMid.kind, 'change');
  if (delMid.kind === 'change') {
    assert.equal(doc.replace(delMid.from, delMid.to, Text.empty).toString(), 'one\nthree');
  }

  const delEnd = computeLineDeltaChange(doc, 2, 3, []);
  assert.equal(delEnd.kind, 'change');
  if (delEnd.kind === 'change') {
    assert.equal(doc.replace(delEnd.from, delEnd.to, Text.empty).toString(), 'one\ntwo');
  }

  const delAll = computeLineDeltaChange(doc, 0, 3, []);
  assert.equal(delAll.kind, 'change');
  if (delAll.kind === 'change') {
    assert.equal(doc.replace(delAll.from, delAll.to, Text.empty).toString(), '');
  }

  // Out of bounds
  assert.deepEqual(computeLineDeltaChange(doc, 4, 4, ['x']), { kind: 'out_of_bounds' });
  assert.deepEqual(computeLineDeltaChange(doc, 1, 4, []), { kind: 'out_of_bounds' });
  assert.deepEqual(computeLineDeltaChange(doc, -1, 1, []), { kind: 'out_of_bounds' });
});

test('BufSyncReconciler handles snapshot, queuing, self-echo suppression, and changedtick sequencing', () => {
  const reconciler = new BufSyncReconciler('client-a');

  // Edits before snapshot are ignored
  assert.deepEqual(
    reconciler.beginLocalChange([
      { start_row: 0, start_col: 0, end_row: 0, end_col: 0, replacement: ['x'] },
    ]),
    { action: 'ignore' },
  );

  // Snapshot arrives
  const snapEffect = reconciler.applyNotification(
    {
      action: 'snapshot',
      bufnr: 7,
      changedtick: 10,
      lines: ['hello', 'world'],
    },
    Text.of(['']),
  );
  assert.deepEqual(snapEffect, {
    type: 'replace_doc',
    text: 'hello\nworld',
    bufnr: 7,
    changedtick: 10,
  });

  // First local edit sends immediately
  const send1 = reconciler.beginLocalChange([
    { start_row: 0, start_col: 5, end_row: 0, end_col: 5, replacement: ['!'] },
  ]);
  assert.equal(send1.action, 'send');
  if (send1.action !== 'send') return;
  assert.equal(send1.request.bufnr, 7);
  assert.equal(send1.request.changedtick, 10);
  assert.equal(send1.request.origin_client_id, 'client-a');
  assert.equal(send1.request.edit_seq, 1);

  // Second local edit while first is in flight queues cleanly
  const queued2 = reconciler.beginLocalChange([
    { start_row: 1, start_col: 0, end_row: 1, end_col: 5, replacement: ['earth'] },
  ]);
  assert.deepEqual(queued2, { action: 'queued' });

  // Multiple echo `lines` notifications sharing edit_seq=1 are suppressed (including while in-flight)
  const docAfterLocal = Text.of(['hello!', 'earth']);
  const echo1 = reconciler.applyNotification(
    {
      action: 'lines',
      bufnr: 7,
      changedtick: 11,
      first_line: 0,
      last_line: 1,
      new_last_line: 1,
      lines: ['hello!'],
      origin_client_id: 'client-a',
      edit_seq: 1,
    },
    docAfterLocal,
  );
  assert.deepEqual(echo1, { type: 'ignore', reason: 'self_echo' });

  const echo2 = reconciler.applyNotification(
    {
      action: 'lines',
      bufnr: 7,
      changedtick: 12,
      first_line: 0,
      last_line: 1,
      new_last_line: 1,
      lines: ['hello!'],
      origin_client_id: 'client-a',
      edit_seq: 1,
    },
    docAfterLocal,
  );
  assert.deepEqual(echo2, { type: 'ignore', reason: 'self_echo' });

  // First batch finishes -> drains queued edit with updated changedtick=12
  const drained = reconciler.finishApplyEditsSuccess(1, {
    ok: true,
    bufnr: 7,
    changedtick: 12,
  });
  assert.ok(drained.nextRequest !== null);
  assert.equal(drained.nextRequest?.changedtick, 12);
  assert.equal(drained.nextRequest?.edit_seq, 2);
  assert.equal(drained.nextRequest?.edits.length, 1);

  // Empty on_changedtick delta advances changedtick without conflict
  const tickEffect = reconciler.applyNotification(
    {
      action: 'lines',
      bufnr: 7,
      changedtick: 13,
      first_line: 0,
      last_line: 0,
      new_last_line: 0,
      lines: [],
    },
    docAfterLocal,
  );
  assert.deepEqual(tickEffect, { type: 'noop', changedtick: 13 });

  // Second batch finishes
  const drained2 = reconciler.finishApplyEditsSuccess(2, {
    ok: true,
    bufnr: 7,
    changedtick: 14,
  });
  assert.equal(drained2.nextRequest, null);
  assert.equal(reconciler.getSnapshotState().changedtick, 14);

  // Echo arriving even AFTER finishApplyEditsSuccess is still suppressed
  const lateEcho = reconciler.applyNotification(
    {
      action: 'lines',
      bufnr: 7,
      changedtick: 14,
      first_line: 1,
      last_line: 2,
      new_last_line: 2,
      lines: ['earth'],
      origin_client_id: 'client-a',
      edit_seq: 2,
    },
    docAfterLocal,
  );
  assert.deepEqual(lateEcho, { type: 'ignore', reason: 'self_echo' });
});

test('BufSyncReconciler handles non-echo remote edits, conflict resync, stale_changedtick, and detach', () => {
  const reconciler = new BufSyncReconciler('client-a');
  reconciler.applyNotification(
    { action: 'snapshot', bufnr: 3, changedtick: 5, lines: ['aaa', 'bbb'] },
    Text.of(['']),
  );

  // Non-echo remote edit applies delta and updates changedtick
  const remoteDelta = reconciler.applyNotification(
    {
      action: 'lines',
      bufnr: 3,
      changedtick: 6,
      first_line: 1,
      last_line: 2,
      new_last_line: 2,
      lines: ['BBB'],
      origin_client_id: 'other-client',
      edit_seq: 99,
    },
    Text.of(['aaa', 'bbb']),
  );
  assert.deepEqual(remoteDelta, {
    type: 'apply_delta',
    from: 4,
    to: 7,
    insert: 'BBB',
    changedtick: 6,
  });

  // Start local edit -> inFlight
  const send = reconciler.beginLocalChange([
    { start_row: 0, start_col: 0, end_row: 0, end_col: 3, replacement: ['AAA'] },
  ]);
  assert.equal(send.action, 'send');

  // Non-echo remote text edit while local edit is unconfirmed -> resync_required
  const conflict = reconciler.applyNotification(
    {
      action: 'lines',
      bufnr: 3,
      changedtick: 7,
      first_line: 0,
      last_line: 1,
      new_last_line: 1,
      lines: ['remote'],
    },
    Text.of(['AAA', 'BBB']),
  );
  assert.deepEqual(conflict, {
    type: 'resync_required',
    bufnr: 3,
    reason: 'conflict_with_pending_edits',
  });

  // Server responds with stale_changedtick + resync snapshot
  const failWithSnap = reconciler.finishApplyEditsFailure(
    1,
    {
      ok: false,
      bufnr: 3,
      changedtick: 7,
      resync: true,
      reason: 'stale_changedtick',
      snapshot: {
        action: 'resync',
        bufnr: 3,
        changedtick: 7,
        lines: ['remote', 'BBB'],
      },
    },
    Text.of(['AAA', 'BBB']),
  );
  assert.equal(failWithSnap.needsSubscribeResync, false);
  assert.deepEqual(failWithSnap.effect, {
    type: 'replace_doc',
    text: 'remote\nBBB',
    bufnr: 3,
    changedtick: 7,
  });

  // Foreign buffer notification is ignored
  const foreign = reconciler.applyNotification(
    {
      action: 'lines',
      bufnr: 99,
      changedtick: 1,
      first_line: 0,
      last_line: 1,
      new_last_line: 1,
      lines: ['x'],
    },
    Text.of(['remote', 'BBB']),
  );
  assert.deepEqual(foreign, { type: 'ignore', reason: 'bufnr_mismatch' });

  // Detach handling
  const wiped = reconciler.applyNotification(
    { action: 'detach', bufnr: 3, reason: 'buf_wipeout' },
    Text.of(['remote', 'BBB']),
  );
  assert.deepEqual(wiped, {
    type: 'detached',
    bufnr: 3,
    reason: 'buf_wipeout',
    shouldResubscribe: true,
  });

  // Failure without snapshot requests subscribe resync
  reconciler.applyNotification(
    { action: 'snapshot', bufnr: 4, changedtick: 1, lines: ['x'] },
    Text.of(['']),
  );
  reconciler.beginLocalChange([
    { start_row: 0, start_col: 0, end_row: 0, end_col: 1, replacement: ['y'] },
  ]);
  const failNoSnap = reconciler.finishApplyEditsFailure(
    2,
    { ok: false, bufnr: 4, changedtick: 1, resync: true, reason: 'stale_changedtick' },
    Text.of(['y']),
  );
  assert.equal(failNoSnap.needsSubscribeResync, true);
});

test('remoteSyncAnnotation marks remote CM6 transactions and leaves local ones unmarked', () => {
  const state = EditorState.create({ doc: 'hello' });
  const localTr = state.update({ changes: { from: 5, insert: '!' } });
  assert.equal(isRemoteSyncTransaction(localTr), false);

  const remoteTr = localTr.state.update({
    changes: { from: 0, to: 6, insert: 'world' },
    annotations: remoteSyncAnnotation.of(true),
  });
  assert.equal(isRemoteSyncTransaction(remoteTr), true);
});
