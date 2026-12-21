import { useId } from 'react';
import type { SuiteModule } from '@/lib/app-shell';

export const MODULE_LABEL: Record<SuiteModule, string> = {
  mail: 'Mail',
  calendar: 'Calendar',
  people: 'People',
  files: 'Files',
};

/**
 * Bespoke Hermes-inspired celestial astrolabe emblem for QuantMail.
 * Pure vector geometry with subtle orbital rotation and polar star pulse
 * (disabled automatically under prefers-reduced-motion).
 */
export function QuantMailLogo({
  size = 24,
  className,
  animated = true,
}: {
  size?: number;
  className?: string;
  animated?: boolean;
}) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const metalId = `qm-metal-${uid}`;
  const wingId = `qm-wing-${uid}`;
  const starId = `qm-star-${uid}`;
  const auraId = `qm-aura-${uid}`;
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
        <radialGradient id={auraId} cx="50%" cy="46%" r="50%">
          <stop offset="0" stopColor="#60A5FA" stopOpacity="0.28" />
          <stop offset="0.65" stopColor="#A78BFA" stopOpacity="0.1" />
          <stop offset="1" stopColor="#22D3EE" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={metalId} x1="96" y1="64" x2="416" y2="448" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#FDE68A" />
          <stop offset="0.38" stopColor="#60A5FA" />
          <stop offset="0.72" stopColor="#38BDF8" />
          <stop offset="1" stopColor="#C4B5FD" />
        </linearGradient>
        <linearGradient id={wingId} x1="112" y1="184" x2="400" y2="336" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#93C5FD" />
          <stop offset="0.5" stopColor="#E0F2FE" />
          <stop offset="1" stopColor="#FDE68A" />
        </linearGradient>
        <linearGradient id={starId} x1="232" y1="54" x2="280" y2="118" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#FFFBEB" />
          <stop offset="1" stopColor="#67E8F9" />
        </linearGradient>
      </defs>

      {/* Soft ethereal halo (works transparently on dark & light chrome) */}
      <circle cx="256" cy="256" r="236" fill={`url(#${auraId})`} />

      {/* Outer rotating engraved astrolabe meridian ring & cardinal ticks */}
      <g className={animated ? 'qm-logo-orbit' : undefined}>
        <circle
          cx="256"
          cy="256"
          r="214"
          stroke={`url(#${metalId})`}
          strokeWidth="12"
          strokeOpacity="0.88"
        />
        <circle
          cx="256"
          cy="256"
          r="190"
          stroke={`url(#${metalId})`}
          strokeWidth="5"
          strokeOpacity="0.46"
          strokeDasharray="18 22"
        />
        <path
          d="M256 26v30M256 456v30M26 256h30M456 256h30M94 94l22 22M396 396l22 22M418 94l-22 22M116 396l-22 22"
          stroke={`url(#${metalId})`}
          strokeWidth="9"
          strokeLinecap="round"
          strokeOpacity="0.72"
        />
      </g>

      {/* Sacred octagonal / diamond inner seal */}
      <path
        d="M256 106L388 184L388 328L256 406L124 328L124 184Z"
        stroke={`url(#${metalId})`}
        strokeWidth="10"
        strokeLinejoin="round"
        strokeOpacity="0.62"
      />

      {/* Hermes twin winged dispatch sigil + architectural envelope */}
      <path
        d="M96 206C136 204 168 222 190 250L128 242C146 264 168 278 192 284L142 292C162 308 186 314 210 310"
        stroke={`url(#${wingId})`}
        strokeWidth="16"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M416 206C376 204 344 222 322 250L384 242C366 264 344 278 320 284L370 292C350 308 326 314 302 310"
        stroke={`url(#${wingId})`}
        strokeWidth="16"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M196 218H316C326 218 334 226 334 236V308C334 318 326 326 316 326H196C186 326 178 318 178 308V236C178 226 186 218 196 218Z"
        stroke={`url(#${metalId})`}
        strokeWidth="16"
        strokeLinejoin="round"
      />
      <path
        d="M188 232L256 284L324 232"
        stroke={`url(#${wingId})`}
        strokeWidth="16"
        strokeLinecap="round"
        strokeLinejoin="round"
      />

      {/* Luminous polar beacon star */}
      <path
        className={animated ? 'qm-logo-star' : undefined}
        d="M256 54Q264 82 292 90Q264 98 256 126Q248 98 220 90Q248 82 256 54Z"
        fill={`url(#${starId})`}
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
