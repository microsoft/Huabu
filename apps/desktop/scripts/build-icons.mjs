// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Regenerate desktop icon binaries from `build-resources/logo.svg`.
 *
 * Outputs (all overwritten in place):
 *   apps/desktop/build-resources/icon.icns     multi-res ICNS, macOS shape
 *       - macOS .app bundle icon (electron-builder)
 *   apps/desktop/build-resources/icon-mac.png  512x512 PNG, macOS shape
 *       - Dock icon in dev on macOS (main.ts); not packaged
 *   apps/desktop/build-resources/icon.png      512x512 PNG, 10% margin
 *       - BrowserWindow icon at runtime on Linux (resolveIconPath in main.ts)
 *       - electron-builder picks this up as the Linux installer icon
 *   apps/desktop/build-resources/icon.ico      multi-res ICO, edge to edge
 *       - Windows exe, NSIS installer and uninstaller icon + BrowserWindow
 *         icon on Win32
 *   apps/web/public/favicon.png                256x256 PNG
 *       - Browser favicon fallback when SVG isn't supported
 *
 * Only the macOS outputs carry the macOS icon shape (see `renderMacPng`).
 * The others keep the logo's own rounded square.
 *
 * The SVG-encoded `favicon.svg` is the same artwork as `logo.svg` and is
 * already kept in sync by hand; this script does NOT touch it (writing it
 * would require an SVGO step we don't need).
 *
 * Run via:
 *   pnpm --filter @huabu/desktop run icons:build
 *
 * Pure JS — uses sharp (libvips, prebuilt) for SVG rasterisation and
 * png2icons for ICO/ICNS assembly. No native system tools required, so
 * the script runs identically on macOS / Linux / Windows / CI.
 */

import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import png2icons from 'png2icons';
import sharp from 'sharp';

const HERE = dirname(fileURLToPath(import.meta.url));
const RESOURCES = join(HERE, '..', 'build-resources');
const WEB_PUBLIC = join(HERE, '..', '..', 'web', 'public');
const SOURCE_SVG = join(RESOURCES, 'logo.svg');

/**
 * Rasterise the source SVG to a square PNG of the given pixel size.
 *
 * `density` controls libvips' SVG rendering DPI — bumping it well above the
 * default (72) avoids the soft / blurry edges you get when downscaling from
 * an under-sampled raster. We tie it to the requested size so even 1024px
 * exports have a sharp source.
 *
 * `pad` is the transparent margin on EACH side, expressed as a fraction of
 * `size` (so `0.10` = 10% margin per side, artwork fills the central 80%).
 */
async function renderPng(size, pad = 0) {
  const svg = await readFile(SOURCE_SVG);
  const inner = Math.max(1, Math.round(size * (1 - pad * 2)));

  const innerPng = await sharp(svg, { density: Math.max(384, inner) })
    .resize(inner, inner, {
      fit: 'contain',
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    })
    .png({ compressionLevel: 9 })
    .toBuffer();

  if (pad === 0) return innerPng;

  // Composite the artwork onto a transparent square so the margin
  // becomes the padding. `extract_area` / `extend` would also work;
  // `composite` keeps the alpha cleanest.
  const margin = Math.round((size - inner) / 2);
  return sharp({
    create: {
      width: size,
      height: size,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    },
  })
    .composite([{ input: innerPng, left: margin, top: margin }])
    .png({ compressionLevel: 9 })
    .toBuffer();
}

/**
 * The macOS icon body on a 1024 canvas: an 824x824 rounded square inset 100px
 * on every side, with the continuous ("squircle") corner macOS uses, radius
 * 185.4. The path is what SwiftUI returns for
 * `RoundedRectangle(cornerRadius: 185.4, style: .continuous)` in that rect,
 * and it matches the bundled system app icons on macOS 15 pixel for pixel.
 */
const MAC_CANVAS = 1024;
const MAC_BODY = { inset: 100, size: 824 };
const MAC_BODY_PATH =
  'M924 512V640.586C924 722.194 924 762.997 910.111 806.921C892.656 854.878 854.878 892.656 806.921 910.111C762.997 924 722.194 924 640.586 924H383.414C301.806 924 261.003 924 217.079 910.111C169.122 892.656 131.344 854.878 113.889 806.921C100 762.997 100 722.194 100 640.586V383.414C100 301.806 100 261.003 113.889 217.079C131.344 169.122 169.122 131.344 217.079 113.889C261.003 100 301.806 100 383.414 100H640.586C722.194 100 762.997 100 806.921 113.889C854.878 131.344 892.656 169.122 910.111 217.079C924 261.003 924 301.806 924 383.414Z';
/** Drop shadow under the body, measured from the same system icons. */
const MAC_SHADOW = { blur: 10, offsetY: 10, opacity: 0.3 };

/**
 * Rasterise the logo in the macOS app-icon shape.
 *
 * macOS up to 15 draws an app icon exactly as supplied: it adds no mask, no
 * margin and no shadow, so the icon itself has to carry the standard body
 * and shadow to sit level with other apps in the Dock. The logo is drawn
 * edge to edge inside the body and clipped to it, which swaps the logo's own
 * tighter corners for the system ones and leaves the artwork untouched.
 */
async function renderMacPng(size) {
  const { inset, size: body } = MAC_BODY;

  // Nest the logo as-is, only re-placing its root: the root's other
  // attributes (viewBox, default fill) still apply to the artwork.
  const logo = (await readFile(SOURCE_SVG, 'utf8')).replace(
    /<svg\b([^>]*)>/,
    (_, attrs) =>
      `<svg x="${inset}" y="${inset}" width="${body}" height="${body}"${attrs.replace(/\s(?:width|height)="[^"]*"/g, '')}>`,
  );

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${MAC_CANVAS} ${MAC_CANVAS}">
  <defs>
    <clipPath id="body"><path d="${MAC_BODY_PATH}"/></clipPath>
    <filter id="shadow" x="-20%" y="-20%" width="140%" height="140%">
      <feGaussianBlur stdDeviation="${MAC_SHADOW.blur}"/>
    </filter>
  </defs>
  <path d="${MAC_BODY_PATH}" transform="translate(0 ${MAC_SHADOW.offsetY})" fill="#000" fill-opacity="${MAC_SHADOW.opacity}" filter="url(#shadow)"/>
  <g clip-path="url(#body)">${logo}</g>
</svg>`;

  return sharp(Buffer.from(svg), { density: Math.max(384, size) })
    .resize(size, size)
    .png({ compressionLevel: 9 })
    .toBuffer();
}

async function main() {
  // The Linux icon keeps a 10% transparent margin around the logo's own
  // rounded square. The Windows ICO and the browser favicon stay
  // edge-to-edge: Windows draws an icon filling its canvas, and a margin
  // only shrinks the artwork in the small taskbar, Explorer and installer
  // slots.
  const ICON_PAD = 0.1;

  // 1024px masters used as input for ICNS / ICO so the embedded
  // 512px and 256px representations are still down-sampled from a
  // hi-res source rather than the 512px files we ship as PNG.
  const icoPng1024 = await renderPng(1024);
  const macPng1024 = await renderMacPng(1024);

  const png512 = await renderPng(512, ICON_PAD);
  await writeFile(join(RESOURCES, 'icon.png'), png512);
  console.log(`✓ build-resources/icon.png        (${png512.length} bytes)`);

  const macPng512 = await renderMacPng(512);
  await writeFile(join(RESOURCES, 'icon-mac.png'), macPng512);
  console.log(`✓ build-resources/icon-mac.png    (${macPng512.length} bytes)`);

  const png256 = await renderPng(256);
  await writeFile(join(WEB_PUBLIC, 'favicon.png'), png256);
  console.log(`✓ web/public/favicon.png          (${png256.length} bytes)`);

  // BILINEAR is the highest-quality resize option png2icons exposes;
  // the third arg (0) disables PNG re-compression (input is already
  // sharp's max compression). `false` for ICO = include all standard
  // Windows sizes (16/24/32/48/64/128/256), no Vista PNG-only mode.
  const icns = png2icons.createICNS(macPng1024, png2icons.BILINEAR, 0);
  if (!icns) throw new Error('png2icons.createICNS returned null');
  await writeFile(join(RESOURCES, 'icon.icns'), icns);
  console.log(`✓ build-resources/icon.icns       (${icns.length} bytes)`);

  const ico = png2icons.createICO(icoPng1024, png2icons.BILINEAR, 0, false);
  if (!ico) throw new Error('png2icons.createICO returned null');
  await writeFile(join(RESOURCES, 'icon.ico'), ico);
  console.log(`✓ build-resources/icon.ico        (${ico.length} bytes)`);
}

main().catch((err) => {
  console.error('[build-icons] failed:', err);
  process.exit(1);
});
