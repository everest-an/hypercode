import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"

const root = path.join(import.meta.dir, "..", "icons")

describe("desktop app icons", () => {
  test("prod Icon Composer artwork uses the same HyperCode mark as the icns and dock images", () => {
    const prod = path.join(root, "prod")
    const icon = readFileSync(path.join(prod, "icon.icon", "Assets", "icon.png"))
    expect(icon.equals(readFileSync(path.join(prod, "icon-1024.png")))).toBe(true)
    expect(JSON.parse(readFileSync(path.join(prod, "icon.icon", "icon.json"), "utf8")).groups[0].name).toBe("HyperCode")
  })

  test("macOS dock and channel icons are present", () => {
    for (const channel of ["prod", "beta", "dev"]) {
      for (const name of ["icon.icns", "icon.png", "dock.png", "icon-1024.png"]) {
        expect(readFileSync(path.join(root, channel, name)).length).toBeGreaterThan(0)
      }
    }
  })
})
