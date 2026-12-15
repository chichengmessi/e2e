import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig, type Plugin } from 'vite';
import { viteSingleFile } from 'vite-plugin-singlefile';
import { PAYLOAD_PLACEHOLDER } from './src/payload.ts';

/**
 * Rewrites the inlined module script into a single classic `<script>` at the
 * end of `<body>`, carrying the payload placeholder right before the IIFE app.
 *
 * GitHub's `embedded_html` PR artifact sandbox (`viewscreen.githubusercontent.com`)
 * extracts inline scripts and runs them inside a classic `<script>` (no
 * `type="module"`), and strips `<script type="application/json">` from the body.
 * Emitting one classic `<script>` works both directly from disk and inside
 * GitHub's sandbox.
 */
function classicSingleFile(): Plugin {
  return {
    name: 'e2e-classic-singlefile',
    enforce: 'post',
    generateBundle: {
      order: 'post',
      handler(_options, bundle) {
        for (const asset of Object.values(bundle)) {
          if (asset.type !== 'asset' || !asset.fileName.endsWith('.html') || typeof asset.source !== 'string') continue;
          let scriptBody = '';
          const withoutScripts = asset.source.replace(/<script\b[^>]*>([\s\S]*?)<\/script>/gu, (_match, body: string) => {
            if (body.trim() !== '') scriptBody += `${body};\n`;
            return '';
          });
          if (scriptBody === '') throw new Error('expected vite-plugin-singlefile to inline the app script before rewriting');
          const cleanedStyles = withoutScripts.replace(/<style\b[^>]*>/gu, '<style>');
          const inlineScript = `<script>window.e2eReportPayload=${PAYLOAD_PLACEHOLDER};\n${scriptBody}</script>`;
          asset.source = cleanedStyles.replace('</body>', () => `${inlineScript}\n  </body>`);
        }
      },
    },
  };
}

/**
 * Builds the report page (`app/`) into one HTML file, scripts, styles, and
 * fonts inlined, at `dist/app/index.html`. The reporter fills its payload
 * placeholder per run, so the page needs no server and fetches nothing.
 */
export default defineConfig({
  root: 'app',
  plugins: [react(), tailwindcss(), viteSingleFile(), classicSingleFile()],
  build: {
    outDir: '../dist/app',
    emptyOutDir: true,
    rollupOptions: {
      output: {
        format: 'iife',
      },
    },
  },
});
