import dao from '@runerealm/orderbook/dao-ui/tailwind-preset';

/** @type {import('tailwindcss').Config} */
export default {
  // Colours, radii, fonts and animation come from the DAO UI's preset, so Yap and the module share one theme.
  presets: [dao],
  content: ['./index.html', './src/**/*.{ts,tsx}', './packages/orderbook/packages/dao-ui/src/**/*.{ts,tsx}'],
  theme: {
    container: { center: true, padding: '1rem', screens: { '2xl': '1200px' } },
  },
};
