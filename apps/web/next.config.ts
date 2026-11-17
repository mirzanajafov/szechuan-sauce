import type { NextConfig } from 'next'

const config: NextConfig = {
  transpilePackages: ['@szechuan/pow'],
  poweredByHeader: false,
}

export default config
