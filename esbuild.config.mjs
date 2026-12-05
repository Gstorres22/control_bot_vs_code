import * as esbuild from 'esbuild';

const isWatch = process.argv.includes('--watch');
const isProduction = process.argv.includes('--production') || process.env.NODE_ENV === 'production';

/** @type {import('esbuild').BuildOptions} */
const buildOptions = {
  entryPoints: ['src/extension.ts'],
  bundle: true,
  outfile: 'dist/extension.js',
  format: 'cjs',
  platform: 'node',
  target: 'node18',
  external: ['vscode', 'node-pty'],
  sourcemap: !isProduction,
  minify: isProduction,
  sourcesContent: false,
  logLevel: 'info',
  mainFields: ['module', 'main'],
};

async function main() {
  if (isWatch) {
    const ctx = await esbuild.context(buildOptions);
    await ctx.watch();
    console.log('[esbuild] Watching extension host sources...');
  } else {
    await esbuild.build(buildOptions);
  }
}

main().catch((error) => {
  console.error('[esbuild] Build failed:', error);
  process.exit(1);
});
