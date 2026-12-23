import type { SuiteModule } from '@/lib/app-shell';

/**
 * Phones (<= 767px) only have a folder drawer in Mail. Files, People and Calendar have no drawer
 * (the native app has none either), so the top-bar navigation button is hidden there. The bottom tab
 * bar switches modules. Tablets and desktop keep the button in every module.
 */
export function navToggleShownOnPhone(module: SuiteModule): boolean {
  return module === 'mail';
}
