import { useEffect, useState } from 'react';
import { isSoundEnabled, onSoundChange, setSoundEnabled } from '../services/audio';

export function useSound(): [boolean, (on: boolean) => void] {
  const [on, setOn] = useState(isSoundEnabled());
  useEffect(() => onSoundChange(setOn), []);
  return [on, setSoundEnabled];
}
