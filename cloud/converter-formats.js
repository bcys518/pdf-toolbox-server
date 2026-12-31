/**
 * 格式常量（无依赖）
 * ==================================================================
 * 从 converter.js 抽出来的原因（2026-12-07 拆服务）：
 * 轻镜像 `pdf2img` 里**没有 LibreOffice**，所以不能 require converter.js
 * （它虽然不会立刻调 soffice，但把 LibreOffice 相关的整条链都拖进来，
 *  也容易让人误以为这个服务能转 Office）。
 * 而 /healthz 要回报「支持哪些格式」，只需要这两个集合。
 *
 * ⚠️ 这两个集合**不是对外承诺**：真正的闸门是 `server.js` 的 `ALLOWED`。
 *    2026-12-14 已把模板格式 `.ett/.dpt/.wpt` 从闸门移除（空模板必转空白页）；
 *    这里的集合只用来决定「两步式还是直接转」，留着它们不影响可用范围。
 */
const WORD_EXT = new Set(['.doc', '.wps', '.rtf', '.odt', '.wpt'])

// 表格与演示一步转（不需要两段式）
const SHEET_SLIDE_EXT = new Set(['.xls', '.xlsx', '.et', '.ppt', '.pptx', '.dps', '.ett', '.dpt'])

module.exports = { WORD_EXT, SHEET_SLIDE_EXT }
