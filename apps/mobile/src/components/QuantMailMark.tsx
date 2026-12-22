/**
 * QuantMail emblem for native screens. Same Royal Badge geometry as QuantMailLogo in
 * apps/web/src/components/shell/icons.tsx (sapphire rounded-square seal holding a crisp
 * folded white-and-azure envelope) so it reads cleanly on both light and dark surfaces.
 * Decorative: the wordmark beside it carries the name.
 */

import React, { useRef } from 'react';
import { View } from 'react-native';
import Svg, { Defs, LinearGradient, Path, Rect, Stop } from 'react-native-svg';

let nextMarkId = 1;

export function QuantMailMark({ size = 32 }: { size?: number }): React.ReactNode {
  const idRef = useRef<number>(0);
  if (idRef.current === 0) {
    idRef.current = nextMarkId++;
  }
  const tileId = `qm-tile-${idRef.current}`;
  const bodyId = `qm-body-${idRef.current}`;

  return (
    <View
      accessible={false}
      importantForAccessibility="no-hide-descendants"
      accessibilityElementsHidden
      style={{ width: size, height: size }}
    >
      <Svg width={size} height={size} viewBox="0 0 64 64" fill="none">
        <Defs>
          <LinearGradient id={tileId} x1="6" y1="6" x2="58" y2="58" gradientUnits="userSpaceOnUse">
            <Stop offset="0" stopColor="#3B82F6" />
            <Stop offset="0.48" stopColor="#2563EB" />
            <Stop offset="1" stopColor="#1E3A8A" />
          </LinearGradient>
          <LinearGradient id={bodyId} x1="14" y1="22" x2="50" y2="46" gradientUnits="userSpaceOnUse">
            <Stop offset="0" stopColor="#FFFFFF" />
            <Stop offset="1" stopColor="#E0EEFF" />
          </LinearGradient>
        </Defs>
        <Rect x="4" y="4" width="56" height="56" rx="15" fill={`url(#${tileId})`} />
        <Rect
          x="4.75"
          y="4.75"
          width="54.5"
          height="54.5"
          rx="14.25"
          stroke="#93C5FD"
          strokeOpacity="0.3"
          strokeWidth="1.5"
        />
        <Rect x="13" y="19" width="38" height="26" rx="5.5" fill={`url(#${bodyId})`} />
        <Path
          d="M13 40L26 30.5L32 35L38 30.5L51 40V40.5C51 43 48.8 45 46 45H18C15.2 45 13 43 13 40.5V40Z"
          fill="#DBEAFE"
          fillOpacity="0.85"
        />
        <Path
          d="M15.8 22.8L32 34.4L48.2 22.8"
          stroke="#1D4ED8"
          strokeWidth="3.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <Path
          d="M27 30.8L32 34.4L37 30.8"
          stroke="#38BDF8"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeOpacity="0.7"
        />
      </Svg>
    </View>
  );
}
