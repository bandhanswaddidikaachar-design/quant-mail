import { useId } from 'react';
import type { SuiteModule } from '@/lib/app-shell';

export const MODULE_LABEL: Record<SuiteModule, string> = {
  mail: 'Mail',
  calendar: 'Calendar',
  people: 'People',
  files: 'Files',
};

/**
 * Classic Royal Badge emblem for QuantMail.
 * Signature sapphire rounded-square seal holding a crisp folded white-and-azure envelope.
 */
export function QuantMailLogo({
  size = 24,
  className,
  animated: _animated = false,
}: {
  size?: number;
  className?: string;
  animated?: boolean;
}) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const tileId = `qm-tile-${uid}`;
  const bodyId = `qm-body-${uid}`;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      className={className}
      aria-hidden="true"
      focusable="false"
      fill="none"
    >
      <defs>
        <linearGradient id={tileId} x1="6" y1="6" x2="58" y2="58" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#3B82F6" />
          <stop offset="0.48" stopColor="#2563EB" />
          <stop offset="1" stopColor="#1E3A8A" />
        </linearGradient>
        <linearGradient id={bodyId} x1="14" y1="22" x2="50" y2="46" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#FFFFFF" />
          <stop offset="1" stopColor="#E0EEFF" />
        </linearGradient>
      </defs>
      <rect x="4" y="4" width="56" height="56" rx="15" fill={`url(#${tileId})`} />
      <rect
        x="4.75"
        y="4.75"
        width="54.5"
        height="54.5"
        rx="14.25"
        stroke="#93C5FD"
        strokeOpacity="0.3"
        strokeWidth="1.5"
      />
      <rect x="13" y="19" width="38" height="26" rx="5.5" fill={`url(#${bodyId})`} />
      <path
        d="M13 40L26 30.5L32 35L38 30.5L51 40V40.5C51 43 48.8 45 46 45H18C15.2 45 13 43 13 40.5V40Z"
        fill="#DBEAFE"
        fillOpacity="0.85"
      />
      <path
        d="M15.8 22.8L32 34.4L48.2 22.8"
        stroke="#1D4ED8"
        strokeWidth="3.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M27 30.8L32 34.4L37 30.8"
        stroke="#38BDF8"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeOpacity="0.7"
      />
    </svg>
  );
}

/**
 * Mystical Quanty celestial Q-orbit sigil inspired by Hermes / quanty-agent.
 * Pure vector code with hairline spinning astrolabe ring and ember-cyan star.
 */
export function QuantyMark({
  size = 20,
  className,
  animated = true,
}: {
  size?: number;
  className?: string;
  animated?: boolean;
}) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const ringId = `qy-ring-${uid}`;
  const slashId = `qy-slash-${uid}`;
  const starId = `qy-star-${uid}`;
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
        <linearGradient id={ringId} x1="96" y1="96" x2="392" y2="392" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#22D3EE" />
          <stop offset="0.52" stopColor="#818CF8" />
          <stop offset="1" stopColor="#C4B5FD" />
        </linearGradient>
        <linearGradient id={slashId} x1="290" y1="290" x2="404" y2="404" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#FDE68A" />
          <stop offset="0.5" stopColor="#FB923C" />
          <stop offset="1" stopColor="#F472B6" />
        </linearGradient>
        <linearGradient id={starId} x1="364" y1="68" x2="444" y2="148" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#FFFFFF" />
          <stop offset="1" stopColor="#67E8F9" />
        </linearGradient>
      </defs>
      <g className={animated ? 'qm-logo-orbit' : undefined}>
        <circle
          cx="256"
          cy="256"
          r="214"
          stroke={`url(#${ringId})`}
          strokeWidth="12"
          strokeDasharray="34 28"
          strokeOpacity="0.65"
        />
      </g>
      <path
        d="M262 364A120 120 0 1 1 364 268"
        stroke={`url(#${ringId})`}
        strokeWidth="44"
        strokeLinecap="round"
      />
      <path
        d="M300 300L392 392"
        stroke={`url(#${slashId})`}
        strokeWidth="44"
        strokeLinecap="round"
      />
      <path
        className={animated ? 'qm-quanty-star' : undefined}
        d="M404 68Q412 100 444 108Q412 116 404 148Q396 116 364 108Q396 100 404 68Z"
        fill={`url(#${starId})`}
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

export function SettingsIcon({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 20 20" aria-hidden focusable="false" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="10" cy="10" r="2.6" />
      <path d="M10 2.5v2M10 15.5v2M2.5 10h2M15.5 10h2M4.7 4.7l1.4 1.4M13.9 13.9l1.4 1.4M4.7 15.3l1.4-1.4M13.9 6.1l1.4-1.4" />
    </svg>
  );
}
