/**
 * Tailwind preset for the DAO UI. Every colour is a `--yap-*` variable holding a
 * whole colour (theme.css), mixed for opacity, so a host may theme it in any
 * colour syntax. A host's tailwind `content` must include this package's src.
 */
import animate from 'tailwindcss-animate';

const color = (name) => `color-mix(in srgb, var(--yap-${name}) calc(<alpha-value> * 100%), transparent)`;
const pair = (name) => ({ DEFAULT: color(name), foreground: color(`${name}-foreground`) });

/** @type {import('tailwindcss').Config} */
export default {
  content: [],
  darkMode: ['class'],
  theme: {
    extend: {
      fontFamily: {
        sans: ['var(--yap-font-sans, Inter, ui-sans-serif, system-ui, sans-serif)'],
        display: ['var(--yap-font-display, "Bricolage Grotesque", Inter, ui-sans-serif, sans-serif)'],
        mono: ['var(--yap-font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace)'],
      },
      colors: {
        border: color('border'),
        input: color('input'),
        ring: color('ring'),
        background: color('background'),
        foreground: color('foreground'),
        primary: pair('primary'),
        secondary: pair('secondary'),
        destructive: pair('destructive'),
        muted: pair('muted'),
        accent: pair('accent'),
        popover: pair('popover'),
        card: pair('card'),
        coral: color('coral'),
        yes: color('yes'),
        no: color('no'),
        veto: color('veto'),
        abstain: color('abstain'),
      },
      borderRadius: {
        sm: 'calc(var(--yap-radius) - 8px)',
        md: 'calc(var(--yap-radius) - 4px)',
        lg: 'var(--yap-radius)',
        xl: 'var(--yap-radius-xl, 0.75rem)',
        '2xl': 'var(--yap-radius-2xl, 1rem)',
        '3xl': 'var(--yap-radius-3xl, 1.5rem)',
        full: 'var(--yap-radius-full, 9999px)',
      },
      boxShadow: {
        bubble: '0 1px 0 var(--yap-border), 0 8px 24px -12px color-mix(in srgb, var(--yap-primary) 25%, transparent)',
      },
    },
  },
  plugins: [animate],
};
