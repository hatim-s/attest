const palettes = [
  'night',
  'juniper',
  'aubergine',
  'copper',
  'eclipse',
  'celadon',
  'delft',
  'garnet',
] as const;

const dashboardThemes = [...palettes, 'system', 'light', 'dark'] as const;

const fonts = ['georgia', 'fraunces', 'besley', 'bodoni', 'geist', 'space'] as const;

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

export { palettes, dashboardThemes, fonts, names };
