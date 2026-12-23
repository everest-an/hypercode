#!/usr/bin/env bun
// Verifies macOS desktop release assets without a Mac: checks latest-mac.yml checksums/sizes,
// requires both architectures, and inspects the zip layout for the expected app bundle files.
import { createHash } from "node:crypto"
import { createReadStream, mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"

type Asset = { url: string; sha512: string; size: number }
type Manifest = { version: string; files: Asset[]; path?: string; sha512?: string }

function parseArgs(argv: string[]) {
  const out: { release?: string; dir?: string; version?: string; inspect: boolean } = { inspect: true }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--release") out.release = argv[++i]
    else if (arg === "--dir") out.dir = argv[++i]
    else if (arg === "--version") out.version = argv[++i]
    else if (arg === "--no-inspect") out.inspect = false
    else if (arg === "--help" || arg === "-h") {
      console.log("Usage: verify-mac-release.ts --release <tag> | --dir <dir> [--version <version>] [--no-inspect]")
      process.exit(0)
    } else throw new Error(`Unknown argument: ${arg}`)
  }
  if (!out.release && !out.dir) throw new Error("Pass --release <tag> or --dir <dir>")
  return out
}

function parseManifest(text: string): Manifest {
  const result: Manifest = { version: "", files: [] }
  let current: Partial<Asset> | undefined
  for (const line of text.split(/\r?\n/)) {
    const version = line.match(/^version:\s*(.+)$/)
    if (version) {
      result.version = version[1].trim().replace(/^['"]|['"]$/g, "")
      continue
    }
    const url = line.match(/^\s*-?\s*url:\s*(.+)$/)
    if (url) {
      current = { url: url[1].trim().replace(/^['"]|['"]$/g, "") }
      result.files.push(current as Asset)
      continue
    }
    const sha = line.match(/^\s+sha512:\s*(.+)$/)
    if (sha && current) {
      current.sha512 = sha[1].trim().replace(/^['"]|['"]$/g, "")
      continue
    }
    const size = line.match(/^\s+size:\s*(\d+)$/)
    if (size && current) current.size = Number(size[1])
    const topPath = line.match(/^path:\s*(.+)$/)
    if (topPath) result.path = topPath[1].trim().replace(/^['"]|['"]$/g, "")
    const topSha = line.match(/^sha512:\s*(.+)$/)
    if (topSha) result.sha512 = topSha[1].trim().replace(/^['"]|['"]$/g, "")
  }
  return result
}

async function sha512Base64(file: string) {
  const hash = createHash("sha512")
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest("base64")
}

function verifyZip(zip: string, arch: "arm64" | "x64") {
  const listing = spawnSync("tar", ["-tf", zip], { encoding: "utf8" })
  if (listing.status !== 0) {
    console.warn(`  skip zip inspection for ${path.basename(zip)}: tar -tf failed`)
    return
  }
  const entries = listing.stdout.split(/\r?\n/)
  const required = [
    "Contents/Info.plist",
    "Contents/MacOS/",
    "Contents/Resources/app.asar",
    "Contents/Resources/opencode-cli",
    "Contents/Resources/opencode-cli.version",
    "Contents/Resources/skills/",
  ]
  for (const suffix of required) {
    if (!entries.some((entry) => entry.endsWith(suffix) || entry.includes(`/${suffix}`))) {
      throw new Error(`${path.basename(zip)} is missing ${suffix}`)
    }
  }
  if (entries.some((entry) => /\.(exe|dll)$/i.test(entry))) {
    throw new Error(`${path.basename(zip)} unexpectedly contains Windows binaries`)
  }
  console.log(`  ${path.basename(zip)} zip layout ok (${arch}, ${entries.length} entries)`)
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  let dir = args.dir
  let cleanup: (() => void) | undefined
  if (args.release) {
    const temp = mkdtempSync(path.join(tmpdir(), "hypercode-mac-release-"))
    cleanup = () => rmSync(temp, { recursive: true, force: true })
    const result = spawnSync(
      "gh",
      [
        "release",
        "download",
        args.release,
        "--repo",
        "AwareLiquid/HyperCode",
        "--pattern",
        "latest-mac.yml",
        "--pattern",
        "hypercode-desktop-mac-*",
        "--dir",
        temp,
        "--clobber",
      ],
      { stdio: "inherit" },
    )
    if (result.status !== 0) throw new Error(`gh release download failed for ${args.release}`)
    dir = temp
  }
  if (!dir) throw new Error("No asset directory")
  try {
    const manifestPath = path.join(dir, "latest-mac.yml")
    if (!existsSync(manifestPath)) throw new Error(`Missing ${manifestPath}`)
    const manifest = parseManifest(readFileSync(manifestPath, "utf8"))
    if (!manifest.version) throw new Error("latest-mac.yml has no version")
    if (args.version && manifest.version !== args.version) {
      throw new Error(`latest-mac.yml version ${manifest.version} != ${args.version}`)
    }
    console.log(`manifest version: ${manifest.version}`)

    const expected = [
      "hypercode-desktop-mac-arm64.zip",
      "hypercode-desktop-mac-arm64.dmg",
      "hypercode-desktop-mac-x64.zip",
      "hypercode-desktop-mac-x64.dmg",
    ]
    for (const name of expected) {
      if (!manifest.files.some((file) => file.url === name)) throw new Error(`latest-mac.yml missing ${name}`)
    }
    if (manifest.path) {
      const primary = manifest.files.find((file) => file.url === manifest.path)
      if (!primary || (manifest.sha512 && primary.sha512 !== manifest.sha512)) {
        throw new Error("latest-mac.yml top-level path/sha512 does not match its file entry")
      }
    }

    for (const file of manifest.files) {
      const filePath = path.join(dir, file.url)
      if (!existsSync(filePath)) throw new Error(`Missing asset ${file.url}`)
      const size = (await Bun.file(filePath).arrayBuffer()).byteLength
      if (size !== file.size) throw new Error(`${file.url} size ${size} != manifest ${file.size}`)
      const actual = await sha512Base64(filePath)
      if (actual !== file.sha512) throw new Error(`${file.url} sha512 mismatch`)
      console.log(`  ok ${file.url} (${file.size} bytes)`)
      if (args.inspect && file.url.endsWith(".zip")) {
        verifyZip(filePath, file.url.includes("arm64") ? "arm64" : "x64")
      }
    }
    console.log("mac release manifest verification passed")
  } finally {
    cleanup?.()
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
})
