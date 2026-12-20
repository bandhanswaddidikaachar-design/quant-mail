import { useId } from 'react';
import type { SuiteModule } from '@/lib/app-shell';

export const MODULE_LABEL: Record<SuiteModule, string> = {
  mail: 'Mail',
  calendar: 'Calendar',
  people: 'People',
  files: 'Files',
};

/** Unified flagship QuantMail squircle mark: sapphire Q-orbit wrapping a precision envelope. */
export function QuantMailLogo({ size = 24, className }: { size?: number; className?: string }) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const bgId = `qm-bg-${uid}`;
  const orbitId = `qm-orbit-${uid}`;
  const glowId = `qm-glow-${uid}`;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 512 512"
      className={className}
      aria-hidden="true"
      focusable="false"
      fill="none"
    >
      <defs>
        <radialGradient id={bgId} cx="50%" cy="18%" r="82%">
          <stop offset="0" stopColor="#1A3260" />
          <stop offset="0.58" stopColor="#0E1729" />
          <stop offset="1" stopColor="#080B12" />
        </radialGradient>
        <linearGradient id={orbitId} x1="88" y1="88" x2="424" y2="424" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#60A5FA" />
          <stop offset="0.48" stopColor="#3B82F6" />
          <stop offset="1" stopColor="#22D3EE" />
        </linearGradient>
        <linearGradient id={glowId} x1="160" y1="184" x2="352" y2="316" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#FFFFFF" />
          <stop offset="1" stopColor="#DBEAFE" />
        </linearGradient>
      </defs>
      <rect width="512" height="512" rx="116" fill={`url(#${bgId})`} />
      <rect
        x="12"
        y="12"
        width="488"
        height="488"
        rx="104"
        stroke="#FFFFFF"
        strokeOpacity="0.12"
        strokeWidth="6"
      />
      <circle cx="252" cy="240" r="132" stroke={`url(#${orbitId})`} strokeWidth="38" />
      <path d="M332 320L396 388" stroke={`url(#${orbitId})`} strokeWidth="42" strokeLinecap="round" />
      <circle cx="360" cy="120" r="18" fill="#22D3EE" />
      <rect
        x="176"
        y="190"
        width="152"
        height="100"
        rx="20"
        fill="#0A0F1C"
        stroke={`url(#${glowId})`}
        strokeWidth="18"
      />
      <path
        d="M190 208L252 254L314 208"
        stroke={`url(#${glowId})`}
        strokeWidth="18"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function ModuleIcon({ module, size = 20 }: { module: SuiteModule; size?: number }) {
  const common = {
    width: size,
    height: size,
    viewBox: '0 0 20 20',
    'aria-hidden': true,
    focusable: false,
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.5,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
  };
  switch (module) {
    case 'mail':
      return (
        <svg {...common}>
          <rect x="2.5" y="4.5" width="15" height="11" rx="2" />
          <path d="m3.5 6 6.5 5 6.5-5" />
        </svg>
      );
    case 'calendar':
      return (
        <svg {...common}>
          <rect x="2.5" y="3.75" width="15" height="13" rx="2" />
          <path d="M2.5 8h15M6.5 2.5v2.5M13.5 2.5v2.5" />
          <path d="M6 11h1.5M9.25 11h1.5M12.5 11H14M6 13.75h1.5M9.25 13.75h1.5" />
        </svg>
      );
    case 'people':
      return (
        <svg {...common}>
          <circle cx="8" cy="7" r="3" />
          <path d="M2.75 16.25a5.25 5.25 0 0 1 10.5 0" />
          <path d="M13.5 4.25a2.75 2.75 0 0 1 0 5.5M15.25 12.25a4.5 4.5 0 0 1 2 4" />
        </svg>
      );
    case 'files':
      return (
        <svg {...common}>
          <path d="M2.5 5.5a2 2 0 0 1 2-2h3.25l2 2h5.75a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-11a2 2 0 0 1-2-2Z" />
        </svg>
      );
    default:
      return null;
  }
}

export function ComposeIcon({ size = 20 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 20 20"
      aria-hidden
      focusable={false}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M13.5 3.5 16.5 6.5 8 15H5v-3Z" />
      <path d="M3 17.5h14" />
    </svg>
  );
}
