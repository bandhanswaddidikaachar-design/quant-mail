'use client';

import { useEffect, useState } from 'react';
import { DRAWER_MODAL_QUERY } from './nav-drawer';

/**
 * True while the folder drawer is an off-canvas modal sheet (viewport 1023px and below).
 * False on the server and on first render, then follows the media query.
 */
export function useDrawerModal(): boolean {
  const [modal, setModal] = useState(false);
  useEffect(() => {
    const query = window.matchMedia(DRAWER_MODAL_QUERY);
    const update = () => setModal(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  return modal;
}
