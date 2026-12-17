/**
 * AudioContext lifecycle: the context runs only while audio can actually be heard (in a room, page
 * visible, audio enabled, or briefly after a click elsewhere) and is suspended otherwise, without
 * races, duplicate contexts, dropped first sounds or lost preferences.
 */
import { audioLog, FakeAudioContext, gesture, setHidden, storage } from './fakeBrowser';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const settings = await import('../src/services/settings');
const audio = await import('../src/services/audio');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ctx = () => FakeAudioContext.instances[0];
const state = () => audio.audioDebug().context;

/** Same op twice in a row would mean a redundant call (the guard failed). */
function noRepeatedOps(ops: string[]): boolean {
  return ops.every((op, i) => i === 0 || op !== ops[i - 1]);
}

test('outside a room: a click unlocks audio, then the context is suspended once idle', async () => {
  storage.clear();
  settings.reloadSettings();
  audio.unlockAudio(); // e.g. "Create room" / settings button on the home page
  assert.equal(audioLog.contexts, 1);
  assert.equal(state(), 'running');
  assert.equal(audio.audioDebug().musicPlaying, false, 'no music outside a room');
  audio.sfx.click();
  assert.equal(audio.audioDebug().sfxPlayed, 1, 'the click itself is heard');
  await sleep(1000);
  assert.equal(state(), 'running', 'still awake during the grace period');
  await sleep(1200);
  assert.equal(state(), 'suspended', 'suspended after ~2 s of silence');
  assert.equal(audio.audioDebug().suspends, 1);
});

test('outside a room: taps elsewhere do not wake the context', async () => {
  const resumes = audio.audioDebug().resumes;
  gesture();
  gesture();
  await sleep(10);
  assert.equal(state(), 'suspended');
  assert.equal(audio.audioDebug().resumes, resumes);
});

test('entering a room resumes the same context and starts one music loop; it stays awake', async () => {
  audio.setMusicWanted(true);
  assert.equal(state(), 'running');
  assert.equal(audio.audioDebug().musicPlaying, true);
  assert.equal(FakeAudioContext.instances.length, 1, 'context reused');
  await sleep(2300);
  assert.equal(state(), 'running', 'never idle-suspended inside a room');
  const before = audio.audioDebug().sfxPlayed;
  audio.sfx.dash();
  assert.equal(audio.audioDebug().sfxPlayed, before + 1, 'in-room sounds play instantly');
});

test('leaving the room: music stops at once, context suspends shortly after (fade finishes first)', async () => {
  const stops = audio.audioDebug().musicStops;
  audio.setMusicWanted(false);
  assert.equal(audio.audioDebug().musicPlaying, false);
  assert.equal(audio.audioDebug().musicStops, stops + 1);
  assert.equal(state(), 'running', 'kept running for the 80 ms fade-out');
  await sleep(500);
  assert.equal(state(), 'suspended');
});

test('re-entering a room works again with one context and one fresh loop', async () => {
  const starts = audio.audioDebug().musicStarts;
  audio.setMusicWanted(true);
  audio.setMusicWanted(true);
  assert.equal(state(), 'running');
  assert.equal(audio.audioDebug().musicStarts, starts + 1);
  assert.equal(FakeAudioContext.instances.length, 1);
});

test('hidden tab suspends immediately; visible again resumes and restarts music', async () => {
  setHidden(true);
  assert.equal(audio.audioDebug().musicPlaying, false);
  assert.equal(state(), 'suspended');
  setHidden(false);
  assert.equal(state(), 'running');
  assert.equal(audio.audioDebug().musicPlaying, true);
});

test('both channels off suspends; preferences are kept; switching music on resumes', async () => {
  settings.updateSettings({ music: false, sfx: false });
  assert.equal(state(), 'suspended');
  assert.equal(audio.audioDebug().musicPlaying, false);
  settings.reloadSettings(); // as after a reload: preferences persisted
  assert.deepEqual([settings.getSettings().music, settings.getSettings().sfx], [false, false]);
  settings.updateSettings({ music: true });
  assert.equal(state(), 'running');
  assert.equal(audio.audioDebug().musicPlaying, true);
  settings.updateSettings({ sfx: true });
});

test('races: rapid hide/show and leave/enter with slow resume/suspend end in the right state', async () => {
  FakeAudioContext.delayMs = 40;
  try {
    const c = ctx();
    c.ops.length = 0;
    // in room, visible, running. Flip quickly while calls are still in flight.
    setHidden(true);
    setHidden(false);
    setHidden(true);
    setHidden(false);
    audio.setMusicWanted(false);
    audio.setMusicWanted(true);
    await sleep(200);
    assert.equal(state(), 'running', 'last wish (visible, in room) wins');
    assert.equal(audio.audioDebug().musicPlaying, true);
    assert.ok(noRepeatedOps(c.ops), `no redundant calls: ${c.ops.join(',')}`);

    c.ops.length = 0;
    setHidden(false); // no change wanted → no call
    audio.setMusicWanted(true);
    await sleep(60);
    assert.deepEqual(c.ops, [], 'nothing issued when already in the wanted state');

    setHidden(true);
    setHidden(false);
    setHidden(true);
    await sleep(200);
    assert.equal(state(), 'suspended', 'ends hidden → suspended');
    assert.equal(audio.audioDebug().musicPlaying, false);
    setHidden(false);
    await sleep(100);
    assert.equal(state(), 'running');
    assert.equal(audio.audioDebug().musicPlaying, true, 'exactly one loop running again');
    assert.equal(FakeAudioContext.instances.length, 1);
  } finally {
    FakeAudioContext.delayMs = 0;
  }
});

test('first sound after unlock is not lost while resume() is still settling', async () => {
  audio.setMusicWanted(false);
  await sleep(500);
  assert.equal(state(), 'suspended');
  FakeAudioContext.delayMs = 60;
  try {
    const before = audio.audioDebug().sfxPlayed;
    audio.unlockAudio(); // the settings toggle click
    audio.sfx.click(); // same click, resume still in flight
    assert.equal(audio.audioDebug().sfxPlayed, before + 1, 'queued, plays when the context runs');
    await sleep(100);
    assert.equal(state(), 'running');
  } finally {
    FakeAudioContext.delayMs = 0;
  }
  await sleep(2200);
  assert.equal(state(), 'suspended', 'and goes back to sleep afterwards');
});

test('a refused resume drops queued sounds, does not retry in a loop, and the next gesture retries', async () => {
  FakeAudioContext.rejectResume = true;
  const c = ctx();
  try {
    audio.setMusicWanted(true); // e.g. iOS refusing a resume outside a gesture
    const disconnects = audioLog.disconnects;
    audio.sfx.countdown(); // scheduled behind the failing resume
    await sleep(20);
    assert.ok(audioLog.disconnects > disconnects, 'queued effects discarded with their bus');
    const ops = c.ops.length;
    await sleep(300);
    assert.equal(c.ops.length, ops, 'no automatic retry loop');
    assert.equal(state(), 'suspended');
    assert.equal(audio.audioDebug().musicPlaying, false);
  } finally {
    FakeAudioContext.rejectResume = false;
  }
  gesture(); // a tap inside the room
  await sleep(10);
  assert.equal(state(), 'running');
  assert.equal(audio.audioDebug().musicPlaying, true);
  const before = audio.audioDebug().sfxPlayed;
  audio.sfx.countdown();
  assert.equal(audio.audioDebug().sfxPlayed, before + 1, 'effects work on the fresh bus');
  assert.equal(FakeAudioContext.instances.length, 1);
  audio.setMusicWanted(false);
  await sleep(450);
});
