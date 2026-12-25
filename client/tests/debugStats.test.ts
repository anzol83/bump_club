/** ?debug=1 readout: off costs nothing; on, the numbers mean what the overlay says. */
import './fakeBrowser';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DebugStats } from '../src/game/debugStats';

test('off by default: records nothing', () => {
  const d = new DebugStats(false);
  for (let i = 0; i < 100; i++) d.frame(i * 16.7, 2, true);
  d.snapshot(10);
  const s = d.summary(2000);
  assert.equal(s.fps, 0);
  assert.equal(s.staleFramesPct, 0);
  assert.equal(s.snapGapLastMs, null);
});

test('smooth 60 fps with perfect snapshots', () => {
  const d = new DebugStats(true);
  for (let i = 0; i < 300; i++) d.frame(1000 + i * 16.67, 3, false);
  for (let i = 0; i < 150; i++) d.snapshot(1000 + i * 33.3);
  const s = d.summary(1000 + 300 * 16.67);
  assert.ok(s.fps >= 59 && s.fps <= 61, `fps ${s.fps}`);
  assert.ok(s.frameP95Ms < 17);
  assert.equal(s.longFramesPct, 0);
  assert.equal(s.staleFramesPct, 0);
  assert.ok(s.snapGapP95Ms! < 34 && s.snapGapMaxMs! < 34);
});

test('dropped frames, frozen frames and a snapshot stall all show up', () => {
  const d = new DebugStats(true);
  let t = 1000;
  for (let i = 0; i < 100; i++) {
    t += i % 10 === 0 ? 50 : 16.67; // every 10th frame late: 10% dropped
    d.frame(t, i % 10 === 0 ? 20 : 3, i % 20 === 0); // 5% frozen
  }
  for (let i = 0, s = 1000; i < 30; i++) {
    s += i === 15 ? 180 : 33; // one 180 ms stall
    d.snapshot(s);
  }
  d.bufferAhead(-12);
  const s = d.summary(t);
  assert.equal(s.longFramesPct, 9.1); // 9 late intervals out of 99 (the first frame has no previous one)
  assert.equal(s.staleFramesPct, 5);
  assert.equal(s.snapGapMaxMs, 180);
  assert.equal(s.bufferAheadMs, -12);
  assert.ok(s.drawP95Ms >= 3);
});

test('the window is the last 10 s', () => {
  const d = new DebugStats(true);
  for (let i = 0; i < 100; i++) d.frame(1000 + i * 16.67, 1, true); // old frozen frames
  for (let i = 0; i < 700; i++) d.frame(20_000 + i * 16.67, 1, false);
  assert.equal(d.summary(20_000 + 700 * 16.67).staleFramesPct, 0);
});
