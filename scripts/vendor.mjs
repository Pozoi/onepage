// Copies runtime dependencies from node_modules into src/vendor so the
// frontend can be served as plain static files (no bundler).
import { cpSync, existsSync, rmSync, writeFileSync } from 'node:fs';

const out = 'src/vendor';
if (!existsSync('node_modules/jszip')) process.exit(0);
rmSync(out, { recursive: true, force: true });
cpSync('node_modules/jszip/dist/jszip.min.js', `${out}/jszip.min.js`);

// Book typefaces, plus Inter for the app's own interface.
const bookStyles = ['400', '400-italic', '700', '700-italic'];
const fonts = {
  'eb-garamond': bookStyles,
  literata: bookStyles,
  'crimson-pro': bookStyles,
  'libre-baskerville': bookStyles,
  inter: ['400', '500', '600'],
};
const imports = [];
for (const [font, styles] of Object.entries(fonts)) {
  const from = `node_modules/@fontsource/${font}`;
  for (const style of styles) {
    cpSync(`${from}/${style}.css`, `${out}/${font}/${style}.css`);
    imports.push(`@import url("${font}/${style}.css");`);
  }
  cpSync(`${from}/files`, `${out}/${font}/files`, {
    recursive: true,
    // Keep only the woff2 files for the weights/styles listed above.
    filter: (src) => {
      const m = src.match(/-(\d{3})-(normal|italic)\.woff2$/);
      if (!m) return !/\.woff2?$/.test(src);   // directories pass, other font files don't
      return styles.includes(m[2] === 'italic' ? `${m[1]}-italic` : m[1]);
    },
  });
}
writeFileSync(`${out}/fonts.css`, imports.join('\n') + '\n');
