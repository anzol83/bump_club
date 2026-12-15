import { audioLog, FakeAudioContext, gesture, setHidden, storage } from './fakeBrowser';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const settings = await import('../src/services/settings');
const audio = await import('../src/services/audio');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Oscillators+sources created over a short window — i.e. is anything still being scheduled? */
async function activity(ms = 220): Promise<number> {
  const before = audioLog.oscillators + audioLog.sources;
  await sleep(ms);
  return audioLog.oscillators + audioLog.sources - before;
}

test('nothing is created before a user gesture (autoplay rules)', async () => {
  storage.clear();
  settings.reloadSettings();
  audio.setMusicWanted(true);
  audio.sfx.dash();
  assert.equal(audioLog.contexts, 0);
  assert.equal(audio.audioDebug().musicPlaying, false);
  assert.equal(await activity(120), 0);
});

test('first gesture unlocks one context and starts exactly one music loop', async () => {
  gesture();
  await sleep(10);
  assert.equal(audioLog.contexts, 1);
  assert.equal(audio.audioDebug().context, 'running');
  assert.equal(audio.audioDebug().musicPlaying, true);
  assert.equal(audio.audioDebug().musicStarts, 1);
  // Further gestures / unlocks / wants never stack a second loop.
  gesture();
  audio.unlockAudio();
  audio.setMusicWanted(true);
  assert.equal(FakeAudioContext.instances.length, 1);
  assert.equal(audio.audioDebug().musicStarts, 1);
  assert.ok((await activity()) > 0, 'music is scheduling notes');
});

test('music off stops immediately and releases the music output; sfx still play', async () => {
  const sfxBefore = audio.audioDebug().sfxPlayed;
  const disconnectsBefore = audioLog.disconnects;
  settings.updateSettings({ music: false });
  assert.equal(audio.audioDebug().musicPlaying, false);
  await sleep(260);
  assert.ok(audioLog.disconnects > disconnectsBefore, 'music bus disconnected');
  assert.equal(await activity(), 0, 'no more notes scheduled');
  audio.sfx.dash();
  assert.equal(audio.audioDebug().sfxPlayed, sfxBefore + 1, 'sound effects unaffected');
});

test('sound effects off: effects are silent while music keeps playing', async () => {
  settings.updateSettings({ music: true, sfx: false });
  assert.equal(audio.audioDebug().musicPlaying, true);
  const before = audio.audioDebug().sfxPlayed;
  audio.sfx.dash();
  audio.sfx.hit(900);
  audio.sfx.winner();
  audio.sfx.point();
  assert.equal(audio.audioDebug().sfxPlayed, before, 'no effect was played');
  settings.updateSettings({ sfx: true });
});

test('both off: nothing plays at all', async () => {
  settings.updateSettings({ music: false, sfx: false });
  const before = audio.audioDebug().sfxPlayed;
  audio.sfx.countdown();
  assert.equal(audio.audioDebug().sfxPlayed, before);
  await sleep(250);
  assert.equal(await activity(), 0);
  settings.updateSettings({ music: true, sfx: true });
});

test('leaving the room stops music and cleans up; re-entering starts one fresh loop', async () => {
  assert.equal(audio.audioDebug().musicPlaying, true);
  const starts = audio.audioDebug().musicStarts;
  audio.setMusicWanted(false); // RoomPage unmount
  assert.equal(audio.audioDebug().musicPlaying, false);
  await sleep(260);
  assert.equal(await activity(), 0, 'scheduler cleared after leaving');
  audio.setMusicWanted(true); // back into a room
  audio.setMusicWanted(true);
  assert.equal(audio.audioDebug().musicStarts, starts + 1, 'exactly one new loop');
  assert.equal(FakeAudioContext.instances.length, 1, 'context is reused, never duplicated');
});

test('music pauses while the tab is hidden and resumes when visible', async () => {
  setHidden(true);
  assert.equal(audio.audioDebug().musicPlaying, false);
  await sleep(260);
  assert.equal(await activity(), 0);
  setHidden(false);
  assert.equal(audio.audioDebug().musicPlaying, true);
  audio.setMusicWanted(false);
});
