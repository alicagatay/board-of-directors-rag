import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
	// Pin the workspace root to this folder. Next.js 15.5 otherwise walks up the
	// directory tree and uses the highest folder that contains a lockfile, which
	// can be far above the project (for example a stray lockfile in the home
	// directory). This value is also used as the Turbopack root.
	outputFileTracingRoot: __dirname,
};

export default nextConfig;
