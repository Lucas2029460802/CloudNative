// Renders the report diagrams (docs/report-assets/diagrams/*.mmd) to PNG files beside them.
// Usage: bun run diagrams. Mermaid and the fonts come from node_modules, so nothing is fetched
// from the network and the output depends only on the locked dependency versions.
// bun run diagrams --check renders nothing; it fails when a diagram changed since its last render.
import { createHash } from "node:crypto"
import { readdir, readFile, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"

import {
  convertParsedSVG,
  iconToHTML,
  iconToSVG,
  parseSVGContent,
  type IconifyIcon,
} from "@iconify/utils"
import { chromium } from "@playwright/test"
import * as simpleIcons from "simple-icons"
import { optimize } from "svgo"

const root = resolve(import.meta.dirname, "..")
const folder = join(root, "docs/report-assets/diagrams")
// The page is served from a made-up origin; every request is answered from the repository.
const origin = "http://diagrams.local"

// Source Sans 3 has no CJK glyphs, so Chinese text falls back to Noto Sans SC.
// Single quotes: Mermaid copies the family into double-quoted style attributes.
const font = "'Source Sans 3', 'Noto Sans SC', sans-serif"
const config = {
  startOnLoad: false,
  maxTextSize: 1_000_000, // icon data URIs (see withIcons) make the sources long
  theme: "base",
  fontFamily: font,
  themeVariables: {
    fontFamily: font,
    fontSize: "15px",
    primaryColor: "#f6f8fb",
    primaryBorderColor: "#64748b",
    primaryTextColor: "#1e293b",
    lineColor: "#64748b",
    clusterBkg: "#fbfcfe",
    clusterBorder: "#94a3b8",
    edgeLabelBackground: "#ffffff",
    tertiaryColor: "#ffffff",
    noteBkgColor: "#fffbea",
    noteBorderColor: "#d9b44a",
  },
  flowchart: { wrappingWidth: 320, curve: "basis", padding: 12 },
  // Label icons (see withIcons below): inline and centred on the text. Mermaid gives every
  // label image an inline display: flex and width: 100%, hence the !important.
  themeCSS:
    ".icon { display: inline !important; width: auto !important; vertical-align: -4px }",
}

const page = `<!doctype html>
<meta charset="utf-8" />
<link rel="stylesheet" href="/node_modules/@fontsource/source-sans-3/400.css" />
<link rel="stylesheet" href="/node_modules/@fontsource/source-sans-3/600.css" />
<link rel="stylesheet" href="/node_modules/@fontsource/noto-sans-sc/400.css" />
<style>body { margin: 0; padding: 16px; background: #fff; font-family: ${font} }</style>
<span style="position: absolute; opacity: 0">Service 场地</span>
<pre class="mermaid"></pre>
<script type="module">
  import mermaid from "/node_modules/mermaid/dist/mermaid.esm.min.mjs"
  import elkLayouts from "/node_modules/@mermaid-js/layout-elk/dist/mermaid-layout-elk.esm.min.mjs"
  // Initialise before any await: with startOnLoad left on, Mermaid renders on page load
  // with its default font and then skips the diagram.
  mermaid.registerLayoutLoaders(elkLayouts) // diagrams opt in with "config: layout: elk" front matter
  mermaid.initialize(${JSON.stringify(config)})
  window.render = async (source) => {
    await document.fonts.ready // label widths are measured with the real fonts
    const node = document.querySelector(".mermaid")
    node.removeAttribute("data-processed")
    node.textContent = source
    await mermaid.run({ nodes: [node] })
    // A source with the comment "%% subgraph titles: left" gets its subgraph titles in the
    // top-left corner, or the top-right one where an arrow runs through the left, or centred
    // as Mermaid placed them where an arrow runs through both.
    if (source.includes("%% subgraph titles: left")) {
      const points = []
      for (const path of node.querySelectorAll("path.flowchart-link")) {
        const matrix = path.getScreenCTM()
        for (let at = 0; at <= path.getTotalLength(); at += 2)
          points.push(path.getPointAtLength(at).matrixTransform(matrix))
      }
      for (const cluster of node.querySelectorAll(".cluster")) {
        const box = cluster.querySelector(":scope > rect")
        const title = cluster.querySelector(":scope > .cluster-label")
        const { e: centre, f: top } = title.transform.baseVal[0].matrix
        const [x, width] = [box.x.baseVal.value, box.width.baseVal.value]
        const titleWidth = title.getBBox().width
        for (const left of [x + 10, x + width - 10 - titleWidth, centre]) {
          title.setAttribute("transform", "translate(" + left + ", " + top + ")")
          const r = title.getBoundingClientRect()
          const crossed = points.some(
            (p) => p.x > r.left - 6 && p.x < r.right + 6 && p.y > r.top && p.y < r.bottom,
          )
          if (!crossed) break
        }
      }
    }
  }
  document.body.dataset.ready = "1"
</script>`

const sources = (await readdir(folder)).filter((name) => name.endsWith(".mmd"))

// The PNG bytes differ from machine to machine, so they cannot show whether a PNG is up to date.
// diagrams.lock.json instead records a hash of what each one was rendered from: its source,
// this script and the Mermaid versions.
const lockPath = join(folder, "diagrams.lock.json")
const version = async (name: string) =>
  JSON.parse(
    await readFile(join(root, "node_modules", name, "package.json"), "utf8")
  ).version
const renderer = [
  await readFile(import.meta.filename, "utf8"),
  await version("mermaid"),
  await version("@mermaid-js/layout-elk"),
].join("\n")
const lock: Record<string, string> = {}
for (const name of sources)
  lock[name] = createHash("sha256")
    .update(renderer)
    .update(await readFile(join(folder, name), "utf8"))
    .digest("hex")
const lockText = `${JSON.stringify(lock, null, 2)}\n`

if (process.argv.includes("--check")) {
  const old = await readFile(lockPath, "utf8").catch(() => "{}")
  if (old !== lockText) {
    const recorded = JSON.parse(old) as Record<string, string>
    const names = new Set([...Object.keys(lock), ...Object.keys(recorded)])
    const stale = [...names].filter((name) => lock[name] !== recorded[name])
    console.error(
      `Not rendered since the last change: ${stale.join(", ")}. Run bun run diagrams.`
    )
    process.exit(1)
  }
  process.exit(0)
}

// Icon tokens in labels: ":si-<slug>:" is a simple-icons logo in its brand colour and
// ":k8s-<name>:" is the Kubernetes icon icons/k8s/<name>.svg. Each becomes an <img> with an SVG
// data URI, sized here so Mermaid measures the label correctly. Mermaid's own "fa:fa-<name>"
// syntax cannot be used: the ELK layout bundles its own copy of the label code, which never
// sees icon packs registered with mermaid.registerIconPacks.
const iconHeight = 18 // px, for the 15 px label font
const brands = new Map(
  Object.values(simpleIcons).map((icon) => [icon.slug, icon])
)
const k8sFolder = join(folder, "icons/k8s")
const icons = new Map<string, string>()
async function iconImage(kind: string, name: string) {
  const key = `${kind}-${name}`
  const cached = icons.get(key)
  if (cached) return cached
  let icon: IconifyIcon | undefined
  if (kind === "si") {
    const brand = brands.get(name)
    if (brand)
      icon = {
        body: `<path fill="#${brand.hex}" d="${brand.path}"/>`,
        width: 24,
        height: 24,
      }
  } else {
    const { data } = optimize(
      await readFile(join(k8sFolder, `${name}.svg`), "utf8")
    )
    const parsed = parseSVGContent(data)
    icon = parsed && convertParsedSVG(parsed)
  }
  if (!icon) throw new Error(`no icon for :${key}:`)
  const { attributes, body } = iconToSVG(icon, { height: iconHeight })
  const svg = Buffer.from(iconToHTML(body, attributes)).toString("base64")
  // Single quotes only: the tag sits inside a double-quoted Mermaid label.
  const image = `<img class='icon' width='${attributes.width}' height='${iconHeight}' src='data:image/svg+xml;base64,${svg}'>`
  icons.set(key, image)
  return image
}
async function withIcons(source: string) {
  const tokens = [...source.matchAll(/:(si|k8s)-([\w-]+):/g)]
  const images = await Promise.all(
    tokens.map(([, kind = "", name = ""]) => iconImage(kind, name))
  )
  return source.replace(/:(si|k8s)-([\w-]+):/g, () => images.shift() ?? "")
}

const browser = await chromium.launch()
try {
  const tab = await browser.newPage({ deviceScaleFactor: 2 })
  await tab.route(`${origin}/**`, async (route) => {
    const path = new URL(route.request().url()).pathname
    if (path === "/")
      return route.fulfill({ contentType: "text/html", body: page })
    const file = join(root, decodeURIComponent(path))
    if (!file.startsWith(join(root, "node_modules"))) return route.abort()
    // Playwright infers the content type from the file extension.
    return route.fulfill({ path: file })
  })
  tab.on("pageerror", (error) => console.error(error))
  await tab.goto(`${origin}/`)
  await tab.waitForSelector("body[data-ready]")

  for (const name of sources) {
    const source = await withIcons(await readFile(join(folder, name), "utf8"))
    await tab.evaluate((text) => window.render(text), source)
    const output = join(folder, name.replace(/\.mmd$/, ".png"))
    await tab.locator(".mermaid svg").screenshot({ path: output })
    console.log(`rendered ${name}`)
  }
  await writeFile(lockPath, lockText)
} finally {
  await browser.close()
}

declare global {
  interface Window {
    render(source: string): Promise<void>
  }
}
