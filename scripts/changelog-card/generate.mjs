// Draws a changelog card for social posts.
//
//   bun run changelog-card "v0.42.0" \
//     "Sessions now *stream responses* token-by-token across every device." \
//     --bg plate.png [--out card.png]
//
// The title is a short heading, typically a version. The sentence wraps to the
// card width, and a phrase in *asterisks* takes the site's serif-italic accent.
// Without --out the card is ./changelog-<title>.png.
//
// The accent font is fetched once into ./.fonts (gitignored). Other text uses
// the system sans font.

import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const FONT_URL = 'https://cdn.jsdelivr.net/fontsource/fonts/instrument-serif@latest/latin-400-italic.ttf';

// The palette of pichamber.dev.
const CREAM = '#F4ECE0';
const AMBER = '#E8C98A';
const INK = '#07070A';

/** Pango, which draws the text, finds fonts through a fontconfig file. */
const prepareFont = async () => {
  const fontsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '.fonts');
  const fontFile = path.join(fontsDir, 'InstrumentSerif-Italic.ttf');
  const configFile = path.join(fontsDir, 'fonts.conf');
  await mkdir(fontsDir, { recursive: true });
  if (!existsSync(fontFile)) {
    const response = await fetch(FONT_URL);
    if (!response.ok) throw new Error(`Failed to fetch ${FONT_URL}: ${response.status}`);
    await writeFile(fontFile, Buffer.from(await response.arrayBuffer()));
  }
  await writeFile(configFile, `<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "fonts.dtd">
<fontconfig>
  <dir>${fontsDir}</dir>
  <cachedir>${path.join(fontsDir, '.fc-cache')}</cachedir>
</fontconfig>
`);
  process.env.FONTCONFIG_FILE = configFile;
};

const escapeMarkup = (text) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

const sentenceMarkup = (sentence) => {
  const highlighted = escapeMarkup(sentence).replace(
    /\*([^*]+)\*/g,
    `<span foreground="${AMBER}" font_family="Instrument Serif" font_style="italic">$1</span>`,
  );
  return `<span foreground="${CREAM}">${highlighted}</span>`;
};

/** Darkens the plate towards the bottom, so the text reads on any picture. */
const scrimSvg = (width, height) => `<svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="0" y2="1">
      <stop offset="18%" stop-color="${INK}" stop-opacity="0.04"/>
      <stop offset="38%" stop-color="${INK}" stop-opacity="0.32"/>
      <stop offset="62%" stop-color="${INK}" stop-opacity="0.56"/>
      <stop offset="100%" stop-color="${INK}" stop-opacity="0.72"/>
    </linearGradient>
  </defs>
  <rect width="${width}" height="${height}" fill="url(#g)"/>
</svg>`;

const { positionals: [title, sentence], values } = parseArgs({
  allowPositionals: true,
  options: { bg: { type: 'string' }, out: { type: 'string' } },
});
if (!title || !sentence || !values.bg) {
  console.error('Usage: generate.mjs "<title>" "<sentence>" --bg plate.png [--out file.png]\nWrap a phrase in *asterisks* to highlight it.');
  process.exit(1);
}

await prepareFont();
// Loaded late: it reads FONTCONFIG_FILE on load.
const { default: sharp } = await import('sharp');

const plate = sharp(path.resolve(values.bg));
const { width, height } = await plate.metadata();
const marginX = Math.round(width * 0.077);

const drawText = (options) => sharp({ text: { rgba: true, align: 'left', ...options } })
  .png().toBuffer({ resolveWithObject: true });
const titleImage = await drawText({
  text: `<span foreground="${AMBER}" letter_spacing="2048">${escapeMarkup(title)}</span>`,
  font: 'system-ui 64',
});
const sentenceImage = await drawText({
  text: sentenceMarkup(sentence),
  font: 'system-ui 92',
  width: width - marginX * 2,
  wrap: 'word',
  spacing: 18,
});

// The title and sentence sit in the middle of the plate as one block.
const gap = Math.round(height * 0.028);
const top = Math.round((height - titleImage.info.height - gap - sentenceImage.info.height) / 2);
const outPath = path.resolve(values.out ?? `changelog-${title.replace(/[^\w.-]+/g, '-')}.png`);

await plate
  .composite([
    { input: Buffer.from(scrimSvg(width, height)), top: 0, left: 0 },
    { input: titleImage.data, top, left: marginX },
    { input: sentenceImage.data, top: top + titleImage.info.height + gap, left: marginX },
  ])
  .png({ compressionLevel: 9 })
  .toFile(outPath);

console.log(`wrote ${outPath} (${width}x${height})`);
