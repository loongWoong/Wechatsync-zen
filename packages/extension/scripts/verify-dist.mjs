#!/usr/bin/env node
/**
 * 构建产物校验：确保 dist/ 真的能被 Chrome「加载已解压的扩展程序」接受。
 *
 * Chrome 拒绝加载时常见的两类原因：
 *  1. 顶层存在以 "_" 开头的文件/目录（如 __tests__），报
 *     "Cannot load extension with file or directory name ..."；
 *  2. manifest.json 里引用的文件不存在，或仍指向源码（.ts / 未构建的 html）。
 *
 * 校验失败时以非 0 退出，避免把一个无法加载的 dist 交给用户。
 */
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const distDir = resolve(pkgRoot, 'dist')

const errors = []
const warnings = []

function fail(msg) {
  errors.push(msg)
}

function warn(msg) {
  warnings.push(msg)
}

/** 把 manifest 里的 glob（只支持 * 和 ?）转成正则 */
function globToRegExp(glob) {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.')
  return new RegExp(`^${escaped}$`)
}

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walk(full, out)
    else out.push(full)
  }
  return out
}

if (!existsSync(distDir)) {
  console.error(`❌ 找不到构建产物目录：${distDir}\n   请先执行 pnpm build`)
  process.exit(1)
}

/* ---------- 1. 顶层 "_" 前缀检查（Chrome 保留名） ---------- */
for (const entry of readdirSync(distDir)) {
  if (entry.startsWith('_')) {
    fail(
      `dist/ 顶层存在以 "_" 开头的条目：${entry}\n` +
        `   Chrome 会直接报 "Cannot load extension with file or directory name ${entry}"，` +
        `把测试/源码目录排除在构建产物之外。`
    )
  }
}

/* ---------- 2. manifest 解析 ---------- */
const manifestPath = join(distDir, 'manifest.json')
if (!existsSync(manifestPath)) {
  console.error(`❌ dist/manifest.json 不存在，构建似乎没有完成。`)
  process.exit(1)
}

let manifest
try {
  manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
} catch (err) {
  console.error(`❌ dist/manifest.json 不是合法 JSON：${err.message}`)
  process.exit(1)
}

if (manifest.manifest_version !== 3) {
  warn(`manifest_version 为 ${manifest.manifest_version}，MV2 扩展已被 Chrome 停止支持。`)
}

/* ---------- 3. 收集 manifest 引用的所有文件 ---------- */
const refs = []

const add = (value, where) => {
  if (!value) return
  if (Array.isArray(value)) {
    value.forEach((v) => add(v, where))
    return
  }
  if (typeof value === 'object') {
    Object.values(value).forEach((v) => add(v, where))
    return
  }
  if (typeof value === 'string') refs.push({ path: value, where })
}

add(manifest.icons, 'icons')
if (manifest.action) {
  add(manifest.action.default_icon, 'action.default_icon')
  add(manifest.action.default_popup, 'action.default_popup')
}
if (manifest.background) {
  add(manifest.background.service_worker, 'background.service_worker')
  add(manifest.background.scripts, 'background.scripts')
}
for (const [i, cs] of (manifest.content_scripts || []).entries()) {
  add(cs.js, `content_scripts[${i}].js`)
  add(cs.css, `content_scripts[${i}].css`)
}
for (const [i, war] of (manifest.web_accessible_resources || []).entries()) {
  add(war.resources, `web_accessible_resources[${i}].resources`)
}
add(manifest.options_page, 'options_page')
add(manifest.options_ui?.page, 'options_ui.page')
add(manifest.devtools_page, 'devtools_page')
add(manifest.side_panel?.default_path, 'side_panel.default_path')
add(manifest.declarative_net_request?.rule_resources, 'declarative_net_request.rule_resources')
add(manifest.sandbox?.pages, 'sandbox.pages')
add(manifest.chrome_url_overrides, 'chrome_url_overrides')

/* 规则文件路径字段名为 path */
for (const rule of manifest.declarative_net_request?.rule_resources || []) {
  if (rule && typeof rule === 'object' && rule.path) {
    refs.push({ path: rule.path, where: 'declarative_net_request.rule_resources.path' })
  }
}

/* ---------- 4. 引用存在性检查 ---------- */
const allFiles = walk(distDir)
const relFiles = allFiles.map((f) => relative(distDir, f).split(sep).join('/'))

for (const { path: ref, where } of refs) {
  if (/[*?]/.test(ref)) {
    // glob：至少要命中一个文件
    const re = globToRegExp(ref)
    const hit = relFiles.filter((f) => re.test(f))
    if (hit.length === 0) fail(`${where} 引用的 "${ref}" 在 dist/ 中没有任何匹配文件`)
    continue
  }

  if (!existsSync(join(distDir, ref))) {
    fail(`${where} 引用的文件在 dist/ 中不存在：${ref}`)
  }
  if (/\.(ts|tsx|jsx)$/.test(ref)) {
    fail(
      `${where} 指向源码文件 "${ref}"。Chrome 只能加载构建后的 JS，` +
        `说明加载的可能是源码目录而不是 dist/。`
    )
  }
}

/* ---------- 5. 常见污染文件 ---------- */
for (const junk of ['.DS_Store']) {
  if (relFiles.includes(junk)) warn(`dist/ 中混入了 ${junk}（不影响加载，建议忽略/清理）`)
}

/* ---------- 输出 ---------- */
console.log(`\n📦 校验构建产物：${distDir}`)
console.log(`   manifest_version: ${manifest.manifest_version}`)
console.log(`   名称: ${manifest.name} 版本: ${manifest.version}`)
console.log(`   文件数: ${relFiles.length}，manifest 引用: ${refs.length}`)

for (const w of warnings) console.log(`⚠️  ${w}`)

if (errors.length) {
  console.error(`\n❌ 校验失败（${errors.length} 项），该目录无法被 Chrome 加载：`)
  for (const e of errors) console.error(`   - ${e}`)
  process.exit(1)
}

console.log(`✅ 通过：可在 Chrome 中「加载已解压的扩展程序」选择上述目录。`)
