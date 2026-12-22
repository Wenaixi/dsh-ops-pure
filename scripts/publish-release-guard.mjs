#!/usr/bin/env node
/**
 * 发布前字节守门：严格解析 SHA256SUMS，校验 dist 自洽、已有 Release 资产与 npm 已发 tarball。
 *
 * 只使用 Node 标准库，不联网、不发布、不上传。被 release.yml、pure-publish.yml 与
 * scripts/lib/build/check.js 共用，避免多个发布入口对“已存在字节”采用不同标准。
 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'

const CHECKSUM_LINE = /^([0-9a-f]{64}) {2}([^/\\\0]+)$/u

/**
 * 计算文件 SHA-256。
 * @param {string} file - 文件路径。
 * @returns {string} 十六进制摘要。
 */
export function sha256File(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

/**
 * 严格解析 SHA256SUMS：仅接受小写 64 位 hex、两个空格和纯文件名。
 * @param {string} text - 清单文本。
 * @param {string} [label] - 报错标签。
 * @returns {Map<string, string>} 文件名到摘要的映射。
 */
export function parseChecksums(text, label = 'SHA256SUMS') {
  const lines = String(text).split(/\r?\n/)
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  if (lines.length === 0) throw new Error(`${label}: empty manifest`)
  const entries = new Map()
  for (const [index, line] of lines.entries()) {
    const match = CHECKSUM_LINE.exec(line)
    if (match === null) throw new Error(`${label}: malformed checksum line ${index + 1}`)
    const [, hash, name] = match
    if (entries.has(name)) throw new Error(`${label}: duplicate checksum entry for ${name}`)
    entries.set(name, hash)
  }
  return entries
}

/** 读取并严格校验 dist 的 SHA256SUMS。 */
function checksumEntries(distDir) {
  const file = path.join(distDir, 'SHA256SUMS')
  if (!fs.existsSync(file)) throw new Error(`SHA256SUMS: missing manifest at ${file}`)
  return parseChecksums(fs.readFileSync(file, 'utf8'))
}

/**
 * 校验本轮 dist 的清单与每个产物字节，并把 SHA256SUMS 自身也纳入期望资产集合。
 * @param {string} distDir - 本轮发布目录。
 * @returns {Map<string, { path: string, sha256: string }>} 完整期望资产。
 */
function expectedAssets(distDir) {
  const entries = checksumEntries(distDir)
  const expected = new Map()
  for (const [name, hash] of entries) {
    const file = path.join(distDir, name)
    if (!fs.existsSync(file)) throw new Error(`SHA256SUMS: listed asset ${name} is missing`)
    const actual = sha256File(file)
    if (actual !== hash) throw new Error(`SHA256SUMS: ${name} hashes to ${actual}, expected ${hash}`)
    expected.set(name, { path: file, sha256: actual })
  }
  const tarballs = fs.readdirSync(distDir).filter(name => name.endsWith('.tgz')).sort()
  if (tarballs.length === 0) throw new Error('SHA256SUMS: no release tarball in dist')
  const unlisted = tarballs.filter(name => !expected.has(name))
  if (unlisted.length > 0) throw new Error(`SHA256SUMS: unlisted tarball(s): ${unlisted.join(', ')}`)
  const sums = path.join(distDir, 'SHA256SUMS')
  expected.set('SHA256SUMS', { path: sums, sha256: sha256File(sums) })
  return expected
}

/**
 * 校验本轮 dist 自洽：清单严格合法、列出的文件存在且摘要一致、所有 tgz 均被登记。
 * @param {string} distDir - 本轮发布目录。
 * @returns {Map<string, string>} 清单登记的产物摘要（不含 SHA256SUMS 自身）。
 */
export function verifyDist(distDir) {
  const assets = expectedAssets(distDir)
  const manifest = new Map()
  for (const [name, asset] of assets) {
    if (name !== 'SHA256SUMS') manifest.set(name, asset.sha256)
  }
  return manifest
}

/**
 * 校验已有 Release 的每个资产与本轮 dist 逐字节一致，返回本轮缺失的资产名。
 * 已有资产不在本轮清单中、摘要不同或清单本身不同都会失败。
 * @param {string} distDir - 本轮发布目录。
 * @param {string} existingDir - 已下载的已有 Release 资产目录。
 * @returns {string[]} 需要补传的资产名，按名称排序。
 */
export function verifyReleaseAssets(distDir, existingDir) {
  const expected = expectedAssets(distDir)
  if (!fs.existsSync(existingDir) || !fs.statSync(existingDir).isDirectory()) {
    throw new Error(`existing release directory is missing: ${existingDir}`)
  }
  const existing = new Set()
  for (const entry of fs.readdirSync(existingDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue
    const name = entry.name
    existing.add(name)
    const local = expected.get(name)
    if (local === undefined) throw new Error(`existing release asset ${name} is not produced by this dist`)
    const actual = sha256File(path.join(existingDir, name))
    if (actual !== local.sha256) {
      throw new Error(`existing release asset ${name} differs from this dist (${actual} != ${local.sha256})`)
    }
  }
  return [...expected.keys()].filter(name => !existing.has(name)).sort()
}

/**
 * 比较已下载的 npm 已发 tarball 与本轮 dist 同名产物，字节不一致立即失败。
 * @param {string} distDir - 本轮发布目录。
 * @param {string} tarballName - 本轮精确 tarball 文件名。
 * @param {string} downloaded - 从 registry 下载的 tarball 路径。
 * @returns {string} 一致的 SHA-256。
 */
export function verifyNpmTarball(distDir, tarballName, downloaded) {
  const expected = expectedAssets(distDir)
  const local = expected.get(tarballName)
  if (local === undefined || tarballName === 'SHA256SUMS') {
    throw new Error(`npm preflight: ${tarballName} is not a manifest-listed release tarball`)
  }
  if (!fs.existsSync(downloaded)) throw new Error(`npm preflight: published tarball was not downloaded: ${downloaded}`)
  const published = sha256File(downloaded)
  if (published !== local.sha256) {
    throw new Error(`npm preflight: ${tarballName} already published with different bytes (${published} != ${local.sha256}); publish a new version instead of overwriting`)
  }
  return published
}

function runCli(args) {
  const [command, ...rest] = args
  if (command === 'dist' && rest.length === 1) {
    verifyDist(rest[0])
    console.log('release guard: dist checksums and assets verified')
    return
  }
  if (command === 'release' && rest.length === 2) {
    for (const name of verifyReleaseAssets(rest[0], rest[1])) console.log(name)
    return
  }
  if (command === 'match-npm' && rest.length === 3) {
    const digest = verifyNpmTarball(rest[0], rest[1], rest[2])
    console.log(`npm preflight: ${rest[1]} matches published bytes (${digest})`)
    return
  }
  throw new Error('usage: publish-release-guard.mjs dist <dist> | release <dist> <existing> | match-npm <dist> <tarball> <downloaded>')
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    runCli(process.argv.slice(2))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
}
