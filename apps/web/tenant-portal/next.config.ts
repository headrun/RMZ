import type { NextConfig } from 'next';
const config: NextConfig = {
  poweredByHeader: false,
  devIndicators: false,
  transpilePackages: ['@rmz/web-ui', '@rmz/design-tokens', '@rmz/contracts', '@rmz/api-clients', '@rmz/query-hooks'],
};
export default config;
