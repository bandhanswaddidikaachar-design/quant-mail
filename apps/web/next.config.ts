import path from 'node:path';
import type { NextConfig } from 'next';

const apiOrigin = process.env.QUANTMAIL_API_ORIGIN ?? 'http://127.0.0.1:4200';

/**
 * sha256 of the THEME_BOOTSTRAP inline script in src/app/layout.tsx. Keep in sync: the test in
 * src/app/security-headers.test.ts recomputes it from layout.tsx and fails when they diverge.
 */
const THEME_BOOTSTRAP_SHA256 = 'sha256-gjRwfhTilriAoKRNj0UqmJqL+5zZsmwEqmfJ07XmpsU=';

const contentSecurityPolicy = [
  "default-src 'self'",
  `script-src 'self' '${THEME_BOOTSTRAP_SHA256}'`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "connect-src 'self' https://*.r2.cloudflarestorage.com",
  "frame-src 'self' blob:",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "object-src 'none'",
].join('; ');

const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  productionBrowserSourceMaps: false,
  compress: true,
  outputFileTracingRoot: path.resolve(process.cwd()),
  experimental: {
    optimizePackageImports: ['lucide-react'],
  },
  async redirects() {
    return [
      { source: '/login', destination: '/?auth=signin', permanent: false },
      { source: '/signup', destination: '/?auth=signup', permanent: false },
    ];
  },
  async rewrites() {
    return [
      {
        source: '/v1/:path*',
        destination: `${apiOrigin}/v1/:path*`,
      },
      {
        source: '/mcp',
        destination: `${apiOrigin}/mcp`,
      },
      {
        source: '/health',
        destination: `${apiOrigin}/health`,
      },
      {
        source: '/.well-known/mta-sts.txt',
        destination: `${apiOrigin}/.well-known/mta-sts.txt`,
      },
    ];
  },
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains' },
          {
            key: 'Permissions-Policy',
            value: 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()',
          },
          // Report-only: violations are logged in the browser console, nothing is blocked.
          // To enforce, rename this key to 'Content-Security-Policy' (see security-headers.test.ts).
          { key: 'Content-Security-Policy-Report-Only', value: contentSecurityPolicy },
        ],
      },
    ];
  },
};

export default nextConfig;
