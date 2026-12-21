# HyperCode 品牌资产

> 设计语言:与 AwareLiquid 同源的**单色极简环形徽记**——细圆环 + 内部符号 + 环上节点,呼应"液体网络"家族感。

| 文件 | 用途 | 说明 |
|---|---|---|
| `hypercode-mark.svg` | HyperCode 主徽记(Code 面) | 环内 `</>` 代码符号 + 环上三节点 |
| `hyperwork-mark.svg` | HyperWork 徽记(Work 面) | 同环同节点,环内换为"增长柱条"(工作产出) |
| `hypercode-favicon.svg` | 网站 favicon / 安装器图标 | 简化版(无节点) |
| `hypercode-mark.png` / `hyperwork-mark.png` | 预览/直接使用 | 512px,Edge 无头渲染 |

**双态规则**:
- 深色背景 → 徽记用白色(`color="#ffffff"`)
- 浅色背景 → 徽记用黑色(`color="#0e0e10"`)
- 同一 SVG 通过 `currentColor` 控制,无需双份文件

**待办**:
- [x] SVG → PNG 多尺寸导出(favicon 180px、og-image 1200x630、安装器图标 256/512)
  - 安装器图标:`packages/desktop/scripts/generate-brand-icons.mjs`(源 `hypercode-mark.svg`)
  - 网页 favicon / PWA / og-image:`packages/ui/script/generate-favicon.mjs`(源 `hypercode-favicon.svg`)
  - 两者共用同一套纯 Node 光栅化器;`--verify` 校验 IHDR 尺寸、不透明比例、ICO 逐帧像素与"墨水覆盖率"(防全空白)
- [ ] 官网 hypercode.html 使用
- [ ] 安装器图标使用(Windows .ico / macOS .icns)

## 品牌影片源工程

- `brand-film-2026-12/`：HyperCode × Awareness 品牌影片（主片 60s / 预告 15s）源工程归档，含 `HyperCode_Source.zip`、解压后的 `HyperCode_Source/`（OTIO 时间线、1080p 分镜、48kHz 分轨音频、SRT、渲染脚本与 `SOURCES.md`）及 15 秒预告片原件 `HyperCode_Teaser_1280x720.mp4`。检查记录与 SHA-256 见该目录 `README.md`。
