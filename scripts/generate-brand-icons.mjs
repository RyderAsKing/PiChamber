#!/usr/bin/env node
/**
 * Draws the packaged PNG, ICO and ICNS brand images for desktop, web and
 * mobile from the PiChamber brand SVGs.
 * Usage: bun scripts/generate-brand-icons.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const electronIcons = path.join(root, 'packages/electron/resources/icons');
const webPublic = path.join(root, 'packages/web/public');
const mobileAssets = path.join(root, 'packages/mobile/assets');
const androidRes = path.join(root, 'packages/mobile/android/app/src/main/res');
const iosAssets = path.join(root, 'packages/mobile/ios/App/App/Assets.xcassets');

const BACKGROUND = '#141414';

const readSvg = (dir, file) => fs.readFileSync(path.join(dir, file));
const recolor = (svg, color) => Buffer.from(String(svg).replaceAll('currentColor', color));

const png = (svg, size, { background } = {}) => {
  const image = background ? sharp(svg).flatten({ background }) : sharp(svg);
  return image.resize(size, size, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer();
};

/** A plain brand-dark image, with the white glyph in its centre when it has a size. */
const tile = async (width, height, glyphSize) => {
  const image = sharp({ create: { width, height, channels: 4, background: BACKGROUND } });
  if (glyphSize) image.composite([{ input: await png(whiteGlyph, glyphSize), gravity: 'centre' }]);
  return image.png().toBuffer();
};

const ico = async (svg, sizes) => {
  const images = await Promise.all(sizes.map((size) => png(svg, size)));
  const header = Buffer.alloc(6 + 16 * images.length);
  header.writeUInt16LE(1, 2); // an icon, not a cursor
  header.writeUInt16LE(images.length, 4);
  let offset = header.length;
  images.forEach((image, index) => {
    const entry = 6 + 16 * index;
    const size = sizes[index] % 256; // 256 is written as 0
    header.writeUInt8(size, entry);
    header.writeUInt8(size, entry + 1);
    header.writeUInt16LE(1, entry + 4); // colour planes
    header.writeUInt16LE(32, entry + 6); // bits per pixel
    header.writeUInt32LE(image.length, entry + 8);
    header.writeUInt32LE(offset, entry + 12);
    offset += image.length;
  });
  return Buffer.concat([header, ...images]);
};

const icnsChunk = (type, data) => {
  const header = Buffer.alloc(8);
  header.write(type, 'ascii');
  header.writeUInt32BE(data.length + 8, 4);
  return Buffer.concat([header, data]);
};

const write = (dir, file, data) => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), data);
  console.log(`wrote ${path.relative(root, path.join(dir, file))}`);
};

const appIcon = readSvg(electronIcons, 'app-icon.svg');
const glyph = readSvg(electronIcons, 'app-icon-glyph.svg');
const whiteGlyph = recolor(glyph, '#ffffff');

// --- Desktop ---

for (const file of ['icon.png', 'dev-icon.png']) write(electronIcons, file, await png(appIcon, 1024));
write(electronIcons, 'app-icon.png', await png(appIcon, 512));
for (const size of [16, 24, 32, 48, 64, 128, 256, 512, 1024]) {
  write(electronIcons, `linux/${size}x${size}.png`, await png(appIcon, size));
}

// The Windows app icon (exe, installer, taskbar, window) is a dark tile: an
// .ico cannot follow the system theme, and a bare glyph vanishes on light or
// dark surfaces.
write(electronIcons, 'icon.ico', await ico(readSvg(electronIcons, 'icon-win.svg'), [16, 24, 32, 48, 64, 128, 256]));

const icnsImages = [];
for (const [type, size] of [
  ['icp4', 16], ['icp5', 32], ['icp6', 64],
  ['ic07', 128], ['ic08', 256], ['ic09', 512], ['ic10', 1024],
  ['ic11', 32], ['ic12', 64], ['ic13', 256], ['ic14', 512],
]) {
  icnsImages.push(icnsChunk(type, await png(appIcon, size)));
}
const icns = icnsChunk('icns', Buffer.concat(icnsImages));
for (const file of ['icon.icns', 'dev-icon.icns']) write(electronIcons, file, icns);

write(electronIcons, 'AppIcon.icon/Assets/app-icon-glyph-dark 4.png', await png(whiteGlyph, 1024));
write(electronIcons, 'AppIcon.icon/Assets/app-icon-glyph-light 2.png', await png(recolor(glyph, '#000000'), 1024));

// Windows notification-area glyphs: tray.mjs swaps between them by the
// taskbar theme (white on a dark taskbar, dark on a light one). Sizes cover
// 100%-400% display scaling of the 16 px small icon.
const winTray = readSvg(electronIcons, 'tray/tray-glyph-win.svg');
for (const [taskbar, color] of [['dark', '#ffffff'], ['light', '#1c1917']]) {
  write(electronIcons, `tray/tray-win-on-${taskbar}.ico`, await ico(recolor(winTray, color), [16, 20, 24, 32, 40, 48, 64]));
}
const tray = readSvg(electronIcons, 'tray/tray-glyph.svg');
write(electronIcons, 'tray/trayTemplate-idle.png', await png(tray, 18));
write(electronIcons, 'tray/trayTemplate-idle@2x.png', await png(tray, 36));

// --- Web ---

const favicon = readSvg(webPublic, 'favicon.svg');
const appleIcon = readSvg(webPublic, 'apple-touch-icon.svg');
const darkLogo = readSvg(webPublic, 'logo-dark-512x512.svg');
const lightLogo = readSvg(webPublic, 'logo-light-512x512.svg');

write(webPublic, 'favicon-16.png', await png(favicon, 16));
write(webPublic, 'favicon-32.png', await png(favicon, 32));
write(webPublic, 'favicon.png', await png(favicon, 48));
for (const size of [120, 152, 167, 180]) {
  write(webPublic, `apple-touch-icon-${size}x${size}.png`, await png(appleIcon, size));
}
write(webPublic, 'apple-touch-icon.png', await png(appleIcon, 180));
write(webPublic, 'logo-dark-192x192.png', await png(darkLogo, 192));
write(webPublic, 'logo-light-192x192.png', await png(lightLogo, 192));
for (const size of [192, 512]) {
  write(webPublic, `pwa-${size}.png`, await png(darkLogo, size));
  write(webPublic, `pwa-maskable-${size}.png`, await png(darkLogo, size, { background: BACKGROUND }));
}

// --- Mobile ---

const mobileIcon = await tile(1024, 1024, 680);
write(mobileAssets, 'icon-foreground.png', await png(whiteGlyph, 1024));
write(mobileAssets, 'icon-background.png', await tile(1024, 1024));
write(mobileAssets, 'icon-only.png', mobileIcon);
write(iosAssets, 'AppIcon.appiconset/AppIcon-512@2x.png', mobileIcon);

for (const [density, size] of Object.entries({ ldpi: 36, mdpi: 48, hdpi: 72, xhdpi: 96, xxhdpi: 144, xxxhdpi: 192 })) {
  const launcher = await tile(size, size, Math.round(size * 0.66));
  write(androidRes, `mipmap-${density}/ic_launcher.png`, launcher);
  write(androidRes, `mipmap-${density}/ic_launcher_round.png`, launcher);
  write(androidRes, `mipmap-${density}/ic_launcher_foreground.png`, await png(whiteGlyph, size));
  write(androidRes, `mipmap-${density}/ic_launcher_background.png`, await tile(size, size));
}

const splash = (long, short, landscape) => tile(landscape ? long : short, landscape ? short : long, Math.round(short * 0.28));
write(androidRes, 'drawable/splash.png', await splash(480, 320, true));
for (const [density, long, short] of [
  ['mdpi', 480, 320], ['hdpi', 800, 480], ['xhdpi', 1280, 720], ['xxhdpi', 1600, 960], ['xxxhdpi', 1920, 1280],
]) {
  write(androidRes, `drawable-port-${density}/splash.png`, await splash(long, short, false));
  write(androidRes, `drawable-land-${density}/splash.png`, await splash(long, short, true));
}

const iosSplash = await tile(2732, 2732, 760);
for (const copy of ['', '-1', '-2']) write(iosAssets, `Splash.imageset/splash-2732x2732${copy}.png`, iosSplash);
