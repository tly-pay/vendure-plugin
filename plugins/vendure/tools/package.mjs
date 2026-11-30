// Builds the plugin, stages it with the generated release constants and packs the npm package into dist/.
import { execFileSync } from "node:child_process"
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const pluginDir = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const packageJson = JSON.parse(readFileSync(join(pluginDir, "package.json"), "utf8"))
const { name, version } = packageJson
if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error("invalid package version")

function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    return entry.isDirectory() ? walk(path) : [path]
  })
}

function scan(root, files) {
  for (const path of files) {
    const text = readFileSync(path, "utf8")
    if (/whsec_[A-Za-z0-9_-]{26,}|tly_(live|test)_[A-Za-z0-9_-]{20,}/.test(text)
      || /(?:\/home\/|\/Users\/|[A-Za-z]:\\\\)/.test(text)) {
      throw new Error(`unsafe value in ${relative(root, path)}`)
    }
  }
}

// The authoring-tool words live in the private repository's release/authoring-markers.json, outside the
// public source tree; a checkout of the public tree has no such file and skips that part of the scan.
const markersFile = resolve(pluginDir, "../../release/authoring-markers.json")
const authoringMarkers = existsSync(markersFile)
  ? new RegExp(JSON.parse(readFileSync(markersFile, "utf8")).pattern, "i")
  : null

/** Published files are English only and name no authoring tool (Chinese notes stay in sources). */
function scanPublished(root, files) {
  for (const path of files) {
    const text = readFileSync(path, "utf8")
    if (/[\u3000-\u303f\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/u.test(text)) {
      throw new Error(`CJK characters in ${relative(root, path)}`)
    }
    if (authoringMarkers?.test(text)) {
      throw new Error(`authoring tool named in ${relative(root, path)}`)
    }
  }
}

const GENERATED = "dist/release-config.json"
const mode = process.argv[2]
if (mode === "--require-generated") {
  // prepack guard: only the staged copy built by `npm run package` carries the release constants.
  if (!existsSync(join(process.cwd(), GENERATED))) {
    throw new Error(`${GENERATED} is missing. Build release packages with npm run package.`)
  }
  process.exit(0)
}
scan(pluginDir, [...walk(join(pluginDir, "src")), ...walk(join(pluginDir, "dashboard"))]
  .filter((path) => /\.(m?ts|tsx)$/.test(path)))
if (mode === "--check") {
  let packed = true
  try {
    execFileSync("npm", ["pack", "--dry-run", "--json"], { cwd: pluginDir, stdio: "pipe" })
  } catch {
    packed = false
  }
  if (packed) throw new Error("npm pack from the source directory must be rejected")
  process.exit(0)
}

// A clean build: no output of removed sources and no source maps of sources that are not shipped.
rmSync(join(pluginDir, "dist"), { recursive: true, force: true })
execFileSync(process.execPath, [join(pluginDir, "node_modules/typescript/bin/tsc"), "-p", "tsconfig.json",
  "--sourceMap", "false"], { cwd: pluginDir, stdio: "inherit" })
const stage = join(pluginDir, "../../.tmp", `vendure-package-${process.pid}`)
const packageRoot = join(stage, "package")
const distDir = join(pluginDir, `../../dist/vendure/${version}`)
try {
  mkdirSync(packageRoot, { recursive: true })
  for (const file of ["LICENSE", "CHANGELOG.md"]) cpSync(join(pluginDir, file), join(packageRoot, file))
  // The npm page shows the merchant README; the directory's README.md is the maintainer note.
  cpSync(join(pluginDir, "PACKAGE_README.md"), join(packageRoot, "README.md"))
  const { prepack, ...scripts } = packageJson.scripts
  writeFileSync(join(packageRoot, "package.json"), JSON.stringify({ ...packageJson, scripts }, null, 2) + "\n")
  for (const dir of ["dist", "dashboard", "assets"]) {
    cpSync(join(pluginDir, dir), join(packageRoot, dir), { recursive: true })
  }
  execFileSync(process.execPath, [join(pluginDir, "tools/write-release-config.mjs"), packageRoot], { stdio: "inherit" })
  const files = walk(packageRoot)
  scan(packageRoot, files)
  scanPublished(packageRoot, files)
  const readmes = files.filter((path) => /\/README\.md$/i.test(path))
  if (readmes.length !== 1 || readmes[0] !== join(packageRoot, "README.md")
    || readFileSync(readmes[0], "utf8") !== readFileSync(join(pluginDir, "PACKAGE_README.md"), "utf8")) {
    throw new Error("the package README must be PACKAGE_README.md; README.md is the maintainer note")
  }
  for (const required of ["dist/index.js", "dist/storefront/checkout.mjs", GENERATED, "dashboard/index.tsx",
    "dashboard/i18n/en.po",
    "assets/tly-pay-mark.svg", "assets/coins/coin.svg"]) {
    if (!existsSync(join(packageRoot, required))) throw new Error(`missing package file: ${required}`)
  }
  mkdirSync(distDir, { recursive: true })
  const archive = join(distDir, `${name.replace(/^@/, "").replace("/", "-")}-${version}.tgz`)
  rmSync(archive, { force: true })
  execFileSync("npm", ["pack", "--ignore-scripts", "--pack-destination", distDir],
    { cwd: packageRoot, stdio: ["ignore", "ignore", "inherit"] })
  if (!existsSync(archive)) throw new Error(`npm pack did not write ${archive}`)
  const digest = execFileSync("sha256sum", [archive], { encoding: "utf8" }).split(/\s+/)[0]
  writeFileSync(`${archive}.sha256`, `${digest}  ${archive.split("/").pop()}\n`)
  console.log(archive)
} finally {
  rmSync(stage, { recursive: true, force: true })
}
