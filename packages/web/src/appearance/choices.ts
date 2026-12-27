const defaultTheme = 'night';

const defaultFont = 'geist';

const palettes = [
  defaultTheme,
  'juniper',
  'aubergine',
  'copper',
  'eclipse',
  'celadon',
  'delft',
  'garnet',
] as const;

const dashboardThemes = [...palettes, 'system', 'light', 'dark'] as const;

const fonts = [defaultFont, 'space', 'georgia', 'fraunces', 'besley', 'bodoni'] as const;

const names = {
  night: 'Night',
  juniper: 'Juniper',
  aubergine: 'Aubergine',
  copper: 'Copper',
  eclipse: 'Eclipse',
  celadon: 'Celadon',
  delft: 'Delft',
  garnet: 'Garnet',
  system: 'System',
  light: 'Light',
  dark: 'Dark',
  georgia: 'Georgia',
  fraunces: 'Fraunces',
  besley: 'Besley',
  bodoni: 'Bodoni Moda',
  geist: 'Geist',
  space: 'Space Grotesk',
};

export { defaultTheme, defaultFont, palettes, dashboardThemes, fonts, names };
