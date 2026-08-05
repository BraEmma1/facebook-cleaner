/**
 * Tailwind CSS configuration.
 *
 * The palette is a single dark theme built around a desaturated slate base with
 * a cyan accent. Semantic names (`surface`, `elevated`, `hairline`) are used
 * instead of raw numeric scales so components never hard-code a shade.
 *
 * @type {import('tailwindcss').Config}
 */
export default {
  content: ['./src/index.html', './src/**/*.{js,jsx}'],
  theme: {
    extend: {
      colors: {
        canvas: '#0b0f14',
        surface: '#111823',
        elevated: '#182231',
        hairline: '#243040',
        accent: {
          DEFAULT: '#22d3ee',
          muted: '#0e7490',
          soft: 'rgba(34, 211, 238, 0.12)',
        },
        danger: {
          DEFAULT: '#f43f5e',
          soft: 'rgba(244, 63, 94, 0.12)',
        },
        warn: {
          DEFAULT: '#f59e0b',
          soft: 'rgba(245, 158, 11, 0.12)',
        },
        ok: {
          DEFAULT: '#34d399',
          soft: 'rgba(52, 211, 153, 0.12)',
        },
        ink: {
          DEFAULT: '#e6edf6',
          muted: '#8fa0b6',
          faint: '#5b6b81',
        },
      },
      fontFamily: {
        sans: ['Inter', 'Segoe UI', 'system-ui', '-apple-system', 'sans-serif'],
        mono: ['JetBrains Mono', 'Cascadia Code', 'Consolas', 'monospace'],
      },
      borderRadius: {
        card: '14px',
      },
      keyframes: {
        'fade-up': {
          from: { opacity: '0', transform: 'translateY(6px)' },
          to: { opacity: '1', transform: 'translateY(0)' },
        },
        shimmer: {
          '0%': { backgroundPosition: '-480px 0' },
          '100%': { backgroundPosition: '480px 0' },
        },
        'pulse-ring': {
          '0%': { transform: 'scale(0.85)', opacity: '0.7' },
          '70%': { transform: 'scale(1.6)', opacity: '0' },
          '100%': { transform: 'scale(1.6)', opacity: '0' },
        },
      },
      animation: {
        'fade-up': 'fade-up 220ms cubic-bezier(0.22, 1, 0.36, 1)',
        shimmer: 'shimmer 1.6s linear infinite',
        'pulse-ring': 'pulse-ring 1.8s cubic-bezier(0.4, 0, 0.6, 1) infinite',
      },
    },
  },
  plugins: [],
};
