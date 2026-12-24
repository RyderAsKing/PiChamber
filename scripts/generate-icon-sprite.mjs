/**
 * Writes the SVG icon sprite, packages/ui/src/components/icon/sprite.ts: the
 * custom marks below and every Remix icon that packages/ui/src names, with path
 * data read from the @remixicon/react bundle.
 *
 * Usage: bun run scripts/generate-icon-sprite.mjs
 */

import { readFileSync, readdirSync, writeFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const srcDir = resolve(repoRoot, "packages/ui/src")
const outPath = resolve(srcDir, "components/icon/sprite.ts")
const remixBundle = readFileSync(resolve(repoRoot, "node_modules/@remixicon/react/index.mjs"), "utf-8")

const customIcons = new Map([
  [
    "arch-linux",
    `<path fill="currentColor" d="M12 2.2c-1.06 2.6-1.7 4.3-2.88 6.82.72.76 1.6 1.65 3.04 2.66-1.55-.64-2.61-1.29-3.4-1.96-1.5 3.13-3.83 7.57-6.76 12.08 2.3-1.33 4.09-2.15 5.76-2.47-.08-.35-.13-.73-.12-1.13l.01-.08c.06-2.25 1.23-3.98 2.61-3.87 1.38.1 2.45 2 2.39 4.25-.01.39-.06.76-.14 1.1 1.66.33 3.44 1.15 5.72 2.47-1.16-1.8-2.22-3.62-3.16-5.35-.74-.57-1.51-1.3-2.95-2.04.99.26 1.7.57 2.25.92C13.03 13.04 12.2 11.05 12 10.4c-.2.65-1.03 2.64-2.37 5.2.55-.35 1.26-.66 2.25-.92-1.44.74-2.21 1.47-2.95 2.04A78.9 78.9 0 0 1 5.77 22.07c2.28-1.32 4.06-2.14 5.72-2.47-.08-.34-.13-.71-.14-1.1-.06-2.25 1.01-4.15 2.39-4.25 1.38-.11 2.55 1.62 2.61 3.87l.01.08c.01.4-.04.78-.12 1.13 1.67.32 3.46 1.14 5.76 2.47-2.93-4.51-5.26-8.95-6.76-12.08-.79.67-1.85 1.32-3.4 1.96 1.44-1.01 2.32-1.9 3.04-2.66C13.7 6.5 13.06 4.8 12 2.2Z"/>`,
  ],
  [
    "nixos",
    `<path fill="currentColor" d="m7.1 4.2 2.05 3.55-1.18 2.04L4.75 4.2H7.1Zm4.9-2.1 2.05 3.55h2.36L14.36 2.1H12Zm4.9 2.1-4.73 8.2h2.36l4.73-8.2H16.9Zm2.84 4.9h-4.1l-1.18 2.04h6.46l-1.18-2.04Zm-2.84 10.7-2.05-3.55 1.18-2.04 3.22 5.59H16.9ZM12 21.9l-2.05-3.55H7.59l2.05 3.55H12Zm-4.9-2.1 4.73-8.2H9.47l-4.73 8.2H7.1ZM4.26 14.9h4.1l1.18-2.04H3.08l1.18 2.04Z"/>`,
  ],
  [
    "fedora",
    `<path fill="currentColor" d="M12 2a10 10 0 1 0 10 10A10 10 0 0 0 12 2Zm2.9 5.2h-1.35c-.83 0-1.5.67-1.5 1.5v1.35h2.35v2h-2.35v4.15a2.8 2.8 0 0 1-2.8 2.8 2.8 2.8 0 0 1-2.8-2.8c0-1.55 1.25-2.8 2.8-2.8h.8v2h-.8a.8.8 0 1 0 .8.8V8.7a3.5 3.5 0 0 1 3.5-3.5h1.35v2Z"/>`,
  ],
  [
    "debian",
    `<path fill="currentColor" d="M13.7 3.1c-2.8-.8-6.2.2-7.7 2.4 1.9-1.5 4.6-2 6.7-1.2 2.9 1.1 4.3 4.1 3.2 6.8-.9 2.2-3.1 3.6-5.3 3.4-1.8-.1-3.3-1.2-3.8-2.7-.5-1.4 0-2.9 1.2-3.7 1-.7 2.4-.7 3.3.1.7.6.9 1.6.5 2.4-.3.6-.9 1-1.5.9-.5 0-.9-.4-1-.8-.1-.4.1-.8.4-1 .3-.2.6-.1.8.1-.1-.5-.7-.8-1.2-.6-.7.2-1.1.9-1 1.6.1 1 1 1.7 2 1.8 1.2.1 2.4-.6 2.9-1.7.7-1.5.2-3.3-1.1-4.3-1.6-1.3-4-1.3-5.7-.1-2.1 1.5-2.9 4.2-2 6.6 1 2.7 3.6 4.5 6.6 4.7 3.8.2 7.4-2.1 8.8-5.6 1.7-4.2-.6-7.8-4.1-9.1Z"/>`,
  ],
  [
    "docker",
    `<path fill="currentColor" d="M13.98 11.08h2.12v-1.9h-2.12v1.9Zm-2.53 0h2.12v-1.9h-2.12v1.9Zm-2.53 0h2.12v-1.9H8.92v1.9Zm-2.53 0h2.12v-1.9H6.39v1.9Zm5.06-2.3h2.12v-1.9h-2.12v1.9Zm-2.53 0h2.12v-1.9H8.92v1.9Zm-2.53 0h2.12v-1.9H6.39v1.9Zm2.53-2.3h2.12v-1.9H8.92v1.9ZM3.86 11.08h2.12v-1.9H3.86v1.9Zm17.9-.13c-.46-.3-1.52-.42-2.31-.27-.1-.78-.54-1.46-1.34-2.08l-.46-.3-.31.45c-.62.93-.79 2.46-.12 3.47-.3.16-.89.38-1.68.36H2.11c-.27 1.57.18 3.63 1.36 5.05 1.15 1.38 2.88 2.08 5.15 2.08 4.92 0 8.57-2.27 10.28-6.39.67.01 2.11 0 2.85-1.42.05-.09.23-.46.3-.61l-.29-.34Z"/>`,
  ],
  // Actual PiChamber brand mark (faceted hex chamber + pi), matching
  // PiChamberLogo and packages/electron/resources/icons/app-icon-glyph.svg.
  // Artwork is authored in a 100-unit space; scale it into the shared 24-unit
  // sprite grid with 1px padding. Stays currentColor so nav/selection theming
  // behaves like every other sprite glyph.
  [
    "pichamber",
    `<g transform="translate(12 12) scale(0.22) translate(-50 -50)"><path d="M50 3 91 27 50 51 9 27Z" fill="currentColor" fill-opacity="0.08"/><path d="M9 27 50 51V97L9 73Z" fill="currentColor" fill-opacity="0.15"/><path d="M50 51 91 27V73L50 97Z" fill="currentColor" fill-opacity="0.24"/><path d="M50 3 91 27V73L50 97 9 73V27Z" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/><path d="M28 31H72 M38 31V68 M62 31V55C62 64 67 68 75 68" fill="none" stroke="currentColor" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"/></g>`,
  ],
])

// --- Read the Remix bundle ---

// Each icon is a minified component, `X=({color:...})=>...createElement("path",{d:"..."})`,
// and the export list at the end maps `X as RiAddLine`.
const pathsByVariable = new Map()
for (const component of remixBundle.split(/(?=(?:[,;]const |\),)[\w$]{1,4}=\({color:)/)) {
  const variable = /^(?:[,;]const |\),)([\w$]+)=/.exec(component)?.[1]
  if (!variable) continue
  const paths = Array.from(component.matchAll(/createElement\("path",{d:"([^"]*)"/g), ([, d]) => d)
  pathsByVariable.set(variable, paths)
}

const exportList = /export{([^}]+)}/.exec(remixBundle)?.[1]
if (!exportList) throw new Error("Could not find the export list in the Remix icon bundle")
const variableByRemixName = new Map(
  Array.from(exportList.matchAll(/([\w$]+) as (\w+)/g), ([, variable, name]) => [name, variable]),
)

// RiArrowDownSLine is "arrow-down-s"; the filled variant keeps its suffix, as in "github-fill".
const toSpriteName = (remixName) => remixName
  .replace(/^Ri/, "")
  .replace(/Line$/, "")
  .replace(/([a-z])([A-Z0-9])/g, "$1-$2")
  .replace(/([0-9])([A-Z])/g, "$1-$2")
  .toLowerCase()

// Two icons can share a sprite name. One without a variant suffix wins, then the outlined one.
const variantRank = (remixName) => {
  if (remixName.endsWith("Line")) return 1
  return remixName.endsWith("Fill") ? 2 : 0
}
const remixNameBySpriteName = new Map()
for (const remixName of variableByRemixName.keys()) {
  const spriteName = toSpriteName(remixName)
  const current = remixNameBySpriteName.get(spriteName)
  if (!current || variantRank(remixName) < variantRank(current)) remixNameBySpriteName.set(spriteName, remixName)
}

// --- Find the icons the source names ---

const NAME = `["']([a-z][a-z0-9-]*)["']`
/** A name an expression comes to: the whole of it, or a branch of `? :` or `??`. */
const RESULT = `(?:^|\\?\\?|[?:])\\s*${NAME}`

/** The text of each brace block that `opening`, a pattern ending in "{", starts. */
const blocksAfter = (content, opening) => Array.from(content.matchAll(opening), (match) => {
  const start = match.index + match[0].length
  // Braces inside comments and strings do not count.
  const tokens = /\/\/.*|\/\*[^]*?\*\/|(["'`])(?:\\[^]|(?!\1)[^])*\1|[{}]/g
  tokens.lastIndex = start
  let depth = 1
  for (let token; depth > 0 && (token = tokens.exec(content));) {
    if (token[0] === "{") depth += 1
    if (token[0] === "}") depth -= 1
  }
  return depth === 0 ? content.slice(start, tokens.lastIndex - 1) : ""
})

const namesIn = (content) => {
  const texts = [
    // <Icon name="x">, icon="x" and icon: "x"
    [content, `(?:<Icon\\b[^>]*\\bname|\\b[Ii]con)=${NAME}`],
    [content, `\\b[Ii]con:\\s*${NAME}`],
    // The same with an expression: name={condition ? "x" : "y"}
    ...blocksAfter(content, /(?:<Icon\b[^>]*\bname|\b[Ii]con)={/g).map((body) => [body, RESULT]),
    ...Array.from(content.matchAll(/\b[Ii]con:\s*([^,;{\n]*)/g), ([, value]) => [value, RESULT]),
    // Functions that return an IconName, and records that hold them
    ...blocksAfter(content, /function\s+\w+\s*\([^)]*\)\s*:\s*IconName(?:\s*\|\s*null)?\s*{/g)
      .map((body) => [body, `\\breturn\\s+${NAME}`]),
    ...blocksAfter(content, /:\s*Record<[^={]*\bIconName\b[^={]*>\s*=\s*{/g).map((body) => [body, NAME]),
  ]
  // const iconName = condition ? "x" : "y"
  if (/<Icon\b/.test(content)) {
    for (const [, initializer] of content.matchAll(/\b(?:const|let|var)\s+\w*IconName\b[^=]*=\s*([^]*?);/g)) {
      texts.push([initializer, RESULT])
    }
  }
  return texts.flatMap(([text, pattern]) => Array.from(text.matchAll(new RegExp(pattern, "g")), ([, name]) => name))
}

const findRemixName = (name) => {
  const shared = remixNameBySpriteName.get(name)
  if (shared && variantRank(shared) === 0) return shared
  const base = "Ri" + name.split("-").map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join("")
  return ["Line", "Fill", ""].map((suffix) => base + suffix).find((remixName) => variableByRemixName.has(remixName)) ?? shared
}

const sprites = new Map()
for (const entry of readdirSync(srcDir, { recursive: true, withFileTypes: true })) {
  const file = resolve(entry.parentPath, entry.name)
  if (!entry.isFile() || !/\.tsx?$/.test(file) || file === outPath) continue
  for (const name of namesIn(readFileSync(file, "utf-8"))) {
    if (customIcons.has(name)) {
      sprites.set(name, customIcons.get(name))
      continue
    }
    const remixName = findRemixName(name)
    if (!remixName) continue
    const paths = pathsByVariable.get(variableByRemixName.get(remixName))
    if (!paths?.length) {
      console.warn(`No path data for ${remixName}`)
      continue
    }
    sprites.set(toSpriteName(remixName), paths.map((d) => `<path d="${d}" fill="currentColor"/>`).join(""))
  }
}

const lines = [...sprites]
  .sort(([left], [right]) => left.localeCompare(right))
  .map(([name, content]) => `  "${name}": \`${content}\`,`)

writeFileSync(outPath, `// This file is auto-generated by scripts/generate-icon-sprite.mjs
// Do not edit manually. Run the script to update.

export const iconSpriteData = {
${lines.join("\n")}
} as const satisfies Record<string, string>;
`)
console.log(`Wrote ${sprites.size} icons to ${outPath}`)
