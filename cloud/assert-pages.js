#!/usr/bin/env node
/**
 * 页数断言（部署后 / 回归时用）
 * ==================================================================
 * 转换最隐蔽的回归不是"转失败"，而是"转成功但页数变了"——用户会以为文件坏了。
 * 部署完、换字体、升 LibreOffice 版本后，都拿基线样本跑一次：
 *
 *   node assert-pages.js /tmp/3.pdf 52
 *   node assert-pages.js /tmp/1档.pdf 76
 *
 * 基线（04 §2，Windows 实测；容器首次部署时务必重测并更新）：
 *   3.wps    → 52 页
 *   1档.wps  → 76 页
 *
 * 退出码：0 一致 / 1 不一致或读取失败 / 2 用法错误
 */
const fs = require('fs')
const { PDFDocument } = require('pdf-lib')

async function main() {
  const [file, expected] = process.argv.slice(2)
  if (!file) {
    console.error('用法: node assert-pages.js <pdf> [期望页数]')
    process.exit(2)
  }
  const doc = await PDFDocument.load(fs.readFileSync(file), {
    ignoreEncryption: true,
    updateMetadata: false,
  })
  const n = doc.getPageCount()
  if (expected === undefined) {
    console.log(`${file}: ${n} 页`)
    return
  }
  if (Number(expected) !== n) {
    console.error(`${file}: 期望 ${expected} 页，实际 ${n} 页`)
    process.exit(1)
  }
  console.log(`${file}: ${n} 页（与基线一致）`)
}

main().catch((e) => {
  console.error(e && e.message ? e.message : e)
  process.exit(1)
})
