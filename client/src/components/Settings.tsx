import { Music, RotateCcw, Settings as SettingsIcon, Volume2 } from 'lucide-react';
import { useId, useState, type ReactNode } from 'react';
import { JOYSTICK_GEOMETRY } from '../game/joystick';
import { useSettings } from '../hooks/useSettings';
import { sfx, unlockAudio } from '../services/audio';
import { DEFAULT_SETTINGS, JOYSTICK_SIZES, MAX_OPACITY, MIN_OPACITY, resetControls, updateSettings, type JoystickSize } from '../services/settings';
import { Modal } from './Modal';

const SIZE_LABEL: Record<JoystickSize, string> = { small: 'Small', medium: 'Medium', large: 'Large' };

/** Gear button that opens the settings sheet. `onOpenChange` lets the game pause input while it is open. */
export function SettingsButton({ className = '', onOpenChange }: { className?: string; onOpenChange?: (open: boolean) => void }) {
  const [open, setOpen] = useState(false);
  const set = (v: boolean) => {
    setOpen(v);
    onOpenChange?.(v);
  };
  return (
    <>
      <button
        type="button"
        onClick={() => {
          unlockAudio();
          set(true);
        }}
        aria-label="Settings"
        aria-haspopup="dialog"
        title="Settings"
        className={`grid size-10 shrink-0 place-items-center rounded-full text-muted transition-colors hover:bg-surface hover:text-ink ${className}`}
      >
        <SettingsIcon size={18} />
      </button>
      {open && (
        <Modal title="Settings" labelledBy="settings-title" onClose={() => set(false)}>
          <SettingsPanel />
        </Modal>
      )}
    </>
  );
}

export function SettingsPanel() {
  const s = useSettings();
  const opacityId = useId();
  const sizeLabelId = useId();
  const g = JOYSTICK_GEOMETRY[s.joystickSize];
  const controlsDefault = s.joystickSize === DEFAULT_SETTINGS.joystickSize && s.joystickOpacity === DEFAULT_SETTINGS.joystickOpacity;

  return (
    <div className="-mt-1 flex flex-col gap-6">
      <section aria-labelledby="settings-audio">
        <h3 id="settings-audio" className="mb-2 text-xs font-semibold tracking-[0.16em] text-muted uppercase">
          Audio
        </h3>
        <div className="divide-y divide-line/60 rounded-lg border border-line/70">
          <SwitchRow
            icon={<Music size={17} aria-hidden="true" />}
            label="Music"
            hint="Original soundtrack, plays in rooms"
            checked={s.music}
            onChange={(v) => {
              updateSettings({ music: v });
              if (v) unlockAudio(); // this click is the gesture browsers require
            }}
          />
          <SwitchRow
            icon={<Volume2 size={17} aria-hidden="true" />}
            label="Sound effects"
            hint="Bumps, dashes, countdown"
            checked={s.sfx}
            onChange={(v) => {
              updateSettings({ sfx: v });
              if (v) {
                unlockAudio();
                sfx.click();
              }
            }}
          />
        </div>
      </section>

      <section aria-labelledby="settings-controls">
        <h3 id="settings-controls" className="mb-2 text-xs font-semibold tracking-[0.16em] text-muted uppercase">
          Touch controls
        </h3>
        <div className="rounded-lg border border-line/70 p-4">
          <div className="flex gap-4">
            <div className="min-w-0 flex-1">
              <p id={sizeLabelId} className="text-sm font-bold">
                Joystick size
              </p>
              <div role="radiogroup" aria-labelledby={sizeLabelId} className="mt-2 grid grid-cols-3 gap-1 rounded-lg bg-bg p-1">
                {JOYSTICK_SIZES.map((size) => {
                  const on = s.joystickSize === size;
                  return (
                    <button
                      key={size}
                      type="button"
                      role="radio"
                      aria-checked={on}
                      onClick={() => updateSettings({ joystickSize: size })}
                      className={`h-9 rounded-md text-[11px] font-bold tracking-[0.02em] uppercase transition-colors ${on ? 'bg-accent text-bg' : 'text-muted hover:text-ink'}`}
                    >
                      {SIZE_LABEL[size]}
                    </button>
                  );
                })}
              </div>

              <div className="mt-4 flex items-baseline justify-between">
                <label htmlFor={opacityId} className="text-sm font-bold">
                  Joystick opacity
                </label>
                <span className="font-mono text-xs text-muted tabular" aria-hidden="true">
                  {Math.round(s.joystickOpacity * 100)}%
                </span>
              </div>
              <input
                id={opacityId}
                type="range"
                min={MIN_OPACITY * 100}
                max={MAX_OPACITY * 100}
                step={5}
                value={Math.round(s.joystickOpacity * 100)}
                aria-valuetext={`${Math.round(s.joystickOpacity * 100)} percent`}
                onChange={(e) => updateSettings({ joystickOpacity: Number(e.target.value) / 100 })}
                className="settings-range mt-2 w-full"
              />
            </div>

            {/* Live preview (drawn at 84% so Large fits beside the controls) */}
            <div className="grid w-[148px] shrink-0 place-items-center rounded-lg bg-bg/70" aria-hidden="true">
              <div
                data-testid="joystick-preview"
                data-size={s.joystickSize}
                className="relative rounded-full border-2 border-line bg-surface/50 transition-[width,height,opacity] duration-150"
                style={{ width: g.ring * 0.84, height: g.ring * 0.84, opacity: s.joystickOpacity }}
              >
                <div
                  className="absolute rounded-full border border-ink/20 bg-ink/85 shadow-lg transition-[width,height] duration-150"
                  style={{ width: g.knob * 0.84, height: g.knob * 0.84, left: `calc(62% - ${(g.knob * 0.84) / 2}px)`, top: `calc(40% - ${(g.knob * 0.84) / 2}px)` }}
                />
              </div>
            </div>
          </div>

          <p className="mt-4 text-xs leading-relaxed text-muted">
            Size only changes how big the stick looks and how far your thumb moves. Speed and dash are the same at every size.
          </p>
          <button
            type="button"
            onClick={resetControls}
            disabled={controlsDefault}
            className="mt-3 inline-flex items-center gap-1.5 rounded-md px-1 py-1 text-xs font-bold tracking-[0.06em] text-muted uppercase hover:text-ink disabled:opacity-40 disabled:hover:text-muted"
          >
            <RotateCcw size={13} aria-hidden="true" /> Reset controls to default
          </button>
        </div>
      </section>
      <p className="-mt-2 text-center text-[11px] text-muted">Settings are saved on this device.</p>
    </div>
  );
}

function SwitchRow({ icon, label, hint, checked, onChange }: { icon: ReactNode; label: string; hint: string; checked: boolean; onChange: (v: boolean) => void }) {
  const id = useId();
  return (
    <div className="flex items-center gap-3 px-4 py-3">
      <span className={checked ? 'text-accent' : 'text-muted'}>{icon}</span>
      <div className="min-w-0 flex-1">
        <p id={`${id}-label`} className="text-sm font-bold">
          {label}
        </p>
        <p id={`${id}-hint`} className="text-xs text-muted">
          {hint}
        </p>
      </div>
      <span className={`text-[11px] font-bold tracking-[0.1em] ${checked ? 'text-accent' : 'text-muted'}`} aria-hidden="true">
        {checked ? 'ON' : 'OFF'}
      </span>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-labelledby={`${id}-label`}
        aria-describedby={`${id}-hint`}
        onClick={() => onChange(!checked)}
        className={`relative h-7 w-12 shrink-0 rounded-full border transition-colors ${checked ? 'border-accent bg-accent' : 'border-line bg-bg'}`}
      >
        <span className={`absolute top-0.5 size-[22px] rounded-full transition-[left,background-color] duration-150 ${checked ? 'left-[22px] bg-bg' : 'left-0.5 bg-muted'}`} />
      </button>
    </div>
  );
}
