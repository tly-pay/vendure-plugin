// Writes the public release constants into <packageRoot>/dist: the standard site and limits from the
// packaging environment, the shared test site from the fixed release/test-site.json of the repository,
// all validated by the same compiled rule the runtime uses.
import { createRequire } from "node:module"
import { readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const { RELEASE_CONFIG_FILE, RELEASE_ENV, TEST_SITE_KEYS, invalidReleaseKey } = createRequire(import.meta.url)("../dist/release-config.js")

const root = process.argv[2]
if (!root) throw new Error("usage: write-release-config.mjs <packageRoot> [test-site.json]")
const testSiteFile = process.argv[3] ?? resolve(dirname(fileURLToPath(import.meta.url)), "../../../release/test-site.json")
const testSiteErr = "release/test-site.json must define exactly api_origin, console_origin and widget_origin as "
  + "HTTPS DNS Origins without a port or path."
let testSite
try { testSite = JSON.parse(readFileSync(testSiteFile, "utf8")) } catch { throw new Error(testSiteErr) }
if (testSite === null || typeof testSite !== "object" || Array.isArray(testSite)
  || Object.keys(testSite).sort().join() !== Object.values(TEST_SITE_KEYS).sort().join()) {
  throw new Error(testSiteErr)
}
const config = Object.fromEntries(Object.entries(RELEASE_ENV).map(([key, name]) => {
  const value = process.env[name]
  return [key, key.endsWith("Origin") ? value : /^[1-9][0-9]*$/.test(value ?? "") ? Number(value) : value]
}))
for (const [key, name] of Object.entries(TEST_SITE_KEYS)) config[key] = testSite[name]
const invalid = invalidReleaseKey(config)
if (invalid !== null) {
  if (invalid in TEST_SITE_KEYS) throw new Error(testSiteErr)
  throw new Error(`${RELEASE_ENV[invalid] ?? "Release constants"} is missing or invalid. Origins must be `
    + "HTTPS DNS Origins without a port or path; numbers must be integers in the documented range.")
}
writeFileSync(join(root, "dist", RELEASE_CONFIG_FILE), JSON.stringify(config, null, 2) + "\n")
