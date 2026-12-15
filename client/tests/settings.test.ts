import { storage } from './fakeBrowser';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const settings = await import('../src/services/settings');
const { DEFAULT_SETTINGS, STORAGE_KEY, LEGACY_SOUND_KEY, getSettings, updateSettings, resetControls, reloadSettings, loadSettings, sanitize } = settings;

test('defaults: music + sfx on, medium joystick, full opacity', () => {
  storage.clear();
  assert.deepEqual(reloadSettings(), { music: true, sfx: true, joystickSize: 'medium', joystickOpacity: 1 });
});

test('music and sound effects are independent', () => {
  storage.clear();
  reloadSettings();
  updateSettings({ music: false });
  assert.equal(getSettings().music, false);
  assert.equal(getSettings().sfx, true);
  updateSettings({ sfx: false, music: true });
  assert.equal(getSettings().music, true);
  assert.equal(getSettings().sfx, false);
});

test('preferences persist across a refresh', () => {
  storage.clear();
  reloadSettings();
  updateSettings({ music: false, sfx: true, joystickSize: 'large', joystickOpacity: 0.55 });
  assert.ok(storage.getItem(STORAGE_KEY));
  // "Refresh": throw away in-memory state and read storage again.
  const after = reloadSettings();
  assert.deepEqual(after, { music: false, sfx: true, joystickSize: 'large', joystickOpacity: 0.55 });
});

test('reset controls restores joystick defaults but keeps audio choices', () => {
  storage.clear();
  reloadSettings();
  updateSettings({ music: false, sfx: false, joystickSize: 'small', joystickOpacity: 0.4 });
  const s = resetControls();
  assert.equal(s.joystickSize, DEFAULT_SETTINGS.joystickSize);
  assert.equal(s.joystickOpacity, DEFAULT_SETTINGS.joystickOpacity);
  assert.equal(s.music, false);
  assert.equal(s.sfx, false);
  assert.deepEqual(reloadSettings(), s, 'reset is persisted too');
});

test('corrupt or out-of-range values fall back safely', () => {
  storage.clear();
  storage.setItem(STORAGE_KEY, '{not json');
  assert.deepEqual(loadSettings(storage), { ...DEFAULT_SETTINGS });
  assert.deepEqual(sanitize({ music: 'yes', sfx: 0, joystickSize: 'huge', joystickOpacity: 7 }), { music: true, sfx: true, joystickSize: 'medium', joystickOpacity: 1 });
  assert.equal(sanitize({ joystickOpacity: 0.01 }).joystickOpacity, 0.3);
});

test('the old single sound switch is migrated once (off → music and sfx off)', () => {
  storage.clear();
  storage.setItem(LEGACY_SOUND_KEY, 'off');
  assert.deepEqual(loadSettings(storage), { ...DEFAULT_SETTINGS, music: false, sfx: false });
  storage.setItem(STORAGE_KEY, JSON.stringify({ ...DEFAULT_SETTINGS }));
  assert.deepEqual(loadSettings(storage), { ...DEFAULT_SETTINGS }, 'new settings win once saved');
});
