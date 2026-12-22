import path from 'node:path';
import type { NextConfig } from 'next';

const apiOrigin = process.env.QUANTMAIL_API_ORIGIN ?? 'http://127.0.0.1:4200';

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
        ],
      },
    ];
  },
};

export default nextConfig;
