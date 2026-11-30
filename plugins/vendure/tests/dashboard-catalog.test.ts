import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import ts from "typescript"

/**
 * A production Dashboard build strips the source text from Lingui macros and looks every message up by
 * its id in the catalogs it compiles, including the plugin's `dashboard/i18n/*.po`. A message missing
 * from `dashboard/i18n/en.po` therefore renders as its hash id ("dXfH+L") in a merchant's Dashboard.
 * This check finds every `t` template and `<Trans>` text of the extension and requires a catalog entry
 * that contains its literal parts in order. Regenerate the catalog with Lingui 5.9 (the version of
 * @vendure/dashboard 3.8) as described in the README.
 */
const dashboardDir = join(__dirname, "..", "dashboard")

function catalogIds(): string[] {
  const po = readFileSync(join(dashboardDir, "i18n", "en.po"), "utf8")
  const ids: string[] = []
  for (const match of po.matchAll(/^msgid ((?:"(?:[^"\\]|\\.)*"\s*)+)$/gm)) {
    const id = [...match[1]!.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((part) => JSON.parse(`"${part[1]}"`)).join("")
    if (id !== "") ids.push(id)
  }
  return ids
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: "\u00a0" }
const decodeEntities = (text: string) => text.replace(/&(amp|lt|gt|quot|apos|nbsp);/g, (_, name: string) => ENTITIES[name]!)

/** The literal parts of each message, in order; expressions and nested elements become gaps. */
function messages(): { file: string; parts: string[] }[] {
  const found: { file: string; parts: string[] }[] = []
  for (const name of readdirSync(dashboardDir).filter((file) => /\.tsx?$/.test(file))) {
    const source = ts.createSourceFile(name, readFileSync(join(dashboardDir, name), "utf8"), ts.ScriptTarget.Latest,
      true, ts.ScriptKind.TSX)
    const visit = (node: ts.Node) => {
      if (ts.isTaggedTemplateExpression(node) && ts.isIdentifier(node.tag) && node.tag.text === "t") {
        const template = node.template
        const parts = ts.isNoSubstitutionTemplateLiteral(template) ? [template.text]
          : [template.head.text, ...template.templateSpans.map((span) => span.literal.text)]
        found.push({ file: name, parts })
      }
      if (ts.isJsxElement(node) && node.openingElement.tagName.getText(source) === "Trans") {
        const parts: string[] = []
        const collect = (child: ts.Node) => {
          if (ts.isJsxText(child)) parts.push(decodeEntities(child.text.replace(/\s+/g, " ")))
          else if (ts.isJsxElement(child)) child.children.forEach(collect)
          else parts.push("")
        }
        node.children.forEach(collect)
        found.push({ file: name, parts })
      }
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "t"
        && node.arguments[0] && ts.isObjectLiteralExpression(node.arguments[0])) {
        const message = node.arguments[0].properties.find((property) =>
          ts.isPropertyAssignment(property) && property.name.getText(source) === "message")
        if (message && ts.isPropertyAssignment(message) && ts.isStringLiteralLike(message.initializer)) {
          found.push({ file: name, parts: [message.initializer.text] })
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  return found
}

const containsInOrder = (id: string, parts: string[]) => {
  let at = 0
  for (const part of parts.map((value) => value.trim()).filter(Boolean)) {
    const next = id.indexOf(part, at)
    if (next < 0) return false
    at = next + part.length
  }
  return true
}

test("every Dashboard message of the extension has an entry in dashboard/i18n/en.po", () => {
  const ids = catalogIds()
  const found = messages()
  assert.ok(found.length > 150, `only ${found.length} messages found; the scan is broken`)
  const missing = found.filter(({ parts }) => !ids.some((id) => containsInOrder(id, parts)))
  assert.deepEqual(missing.map(({ file, parts }) => `${file}: ${parts.join("…")}`), [],
    "Add these messages to dashboard/i18n/en.po: regenerate it with lingui extract (see README, Dashboard catalog).")
})
