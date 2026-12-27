import { useLayoutEffect, useRef, useState } from 'react';
import { createPicker } from '../appearance/picker.js';
import { dashboardThemes } from '../appearance/choices.js';
import {
  browserStorage,
  readTheme,
  writeTheme,
  readFont,
  writeFont,
  type ThemeMode,
  type Typeface,
} from './preferences.js';

/** Keep the shell, theme shortcut and native menu in sync, even without storage. */
const useTheme = () => {
  const [theme, setTheme] = useState(() => readTheme(browserStorage()));
  const [font, setFont] = useState(() => readFont(browserStorage()));
  const pickerRef = useRef<HTMLDivElement>(null);
  const sync = useRef<((theme: ThemeMode, font: Typeface) => void) | undefined>(undefined);

  useLayoutEffect(() => {
    const host = pickerRef.current;

    if (!host) return;
    sync.current = createPicker(
      host,
      dashboardThemes,
      (next) => {
        writeTheme(browserStorage(), next);
        setTheme(next);
      },
      (next) => {
        writeFont(browserStorage(), next);
        setFont(next);
      },
    );

    return () => {
      host.replaceChildren();
      sync.current = undefined;
    };
  }, []);
  useLayoutEffect(() => sync.current?.(theme, font), [theme, font]);

  const cycleTheme = () => {
    const next = dashboardThemes[dashboardThemes.indexOf(theme) + 1] ?? dashboardThemes[0];
    writeTheme(browserStorage(), next);
    setTheme(next);
  };

  return { theme, font, pickerRef, cycleTheme };
};

export { useTheme };
