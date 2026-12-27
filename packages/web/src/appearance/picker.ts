import { dashboardThemes, fonts, names } from './choices.js';
import './picker.css';

type Theme = (typeof dashboardThemes)[number];

type Font = (typeof fonts)[number];

/** Native radio groups give both the standalone page and the dashboard arrow-key navigation. */
const choices = <Key extends Theme | Font>(
  title: string,
  keys: readonly Key[],
  select: (value: Key) => void,
) => {
  const group = document.createElement('fieldset');
  const legend = document.createElement('legend');
  legend.textContent = title;
  group.append(legend);

  for (const key of keys) {
    const label = document.createElement('label');
    const input = document.createElement('input');
    input.type = 'radio';
    input.name = title;
    input.value = key;
    input.onchange = () => select(key);
    label.dataset.sample = key;
    label.append(input, names[key]);
    group.append(label);
  }

  return group;
};

/** Keep the menu mounted when the selection changes so the reader can compare options in place. */
const createPicker = <Key extends Theme>(
  host: HTMLElement,
  themes: readonly Key[],
  onTheme: (theme: Key) => void,
  onFont: (font: Font) => void,
) => {
  const button = document.createElement('button');
  const menu = document.createElement('div');
  button.type = 'button';
  button.className = 'appearance-trigger';
  menu.className = 'appearance-panel';
  menu.popover = 'auto';
  button.popoverTargetElement = menu;
  menu.append(choices('Palette', themes, onTheme), choices('Typeface', fonts, onFont));
  host.replaceChildren(button, menu);

  return (theme: Key, font: Font) => {
    button.textContent = names[theme];
    button.setAttribute('aria-label', 'Appearance, ' + names[theme] + ', ' + names[font]);

    for (const input of menu.querySelectorAll('input')) {
      input.checked = input.value === theme || input.value === font;
    }
  };
};

export { createPicker };
