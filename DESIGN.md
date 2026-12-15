# 前端设计规范

前端采用 Arc 视觉语言，所有设计令牌集中定义在 `frontend/src/styles/tokens.css`，主题状态由 `frontend/src/styles/theme.ts` 管理，默认深色主题并支持完整的浅色主题切换。

## 1. 布局与信息层级

- 扁平层级优先：主图表与主表格直接铺在页面背景上，使用 1px 分隔线划分；次级内容可使用纯底色卡片，不同时加描边，禁止大框套小框与嵌套卡片。
- 页面内容使用 `.mp-container` 统一列线（最大宽度 1920px，左右边距 `--page-x`），区块间距遵循 `.mp-dashboard` 的统一节奏。
- 使用排版、字号、字重与留白表达层级，不使用标语、副标题和解释性描述文字。
- 主指标使用去框 `.mp-kpi-strip` 指标带，主图表/主表格使用无描边 `.mp-panel`；次级信息使用纯底色 `.mp-card` / `.mp-card-tight`。
- 后台页面铺满宽度，桌面宽屏为主要设计目标。

## 2. 色彩与主题

- 深色优先：`:root` 与 `[data-theme="dark"]` 定义深色主题，`[data-theme="light"]` 定义浅色主题，组件只消费语义变量，不直接硬编码颜色。
- 中性色承担绝大部分表面与文字；单一强调色（Arc 蓝，`--blue-600` / `--blue-500` / `--blue-200`）仅用于主操作、关键数据与状态强调。
- 语义色固定：`--success`、`--warning`、`--danger`，通过 `--ok-soft`、`--warn-soft`、`--danger-soft` 等淡色底与 `.mp-tag` / `.mp-tag-accent` / `.mp-tag-ok` / `.mp-tag-warn` / `.mp-tag-danger` 徽标表达状态。
- 禁止渐变色、高饱和霓虹色与复杂阴影卡片。
- 主题切换默认通过 View Transitions 做 220ms 柔和过渡；不支持时直接切换。

## 3. 字体与栅格

- 无衬线字体：`MiSans` / `HarmonyOS Sans SC` / `Geist Variable`，按系统回退；等宽字体：`JetBrains Mono` / `Geist Mono`；衬线字体：`Instrument Serif`。
- 正文基准 15px，行高 1.65；数值使用等宽数字（`.num`）。
- 标题使用 `.mp-page-title`（带 Arc 标志的蓝色句号）、`.mp-title`、`.mp-card-title` 等等级类，避免在组件中零散定义字号。
- 元数据标签使用 `.mp-meta`（等宽、11px、弱化色）。
- 间距严格取 4px 的整数倍：`--sp-1/2/3/4/6/8/12/16`。
- 圆角：控件使用 8px（`--radius`），卡片、菜单与弹窗使用 12px（`--radius-lg`）。

## 4. 核心组件约定

- **按钮**：`.mp-btn` / `.mp-btn-primary` / `.mp-btn-ghost` / `.mp-btn-danger` / `.mp-btn-active`，高度 36px，按压有轻微缩放反馈。
- **输入与选择**：`.mp-input`、`.mp-select` 高度 36px；分段筛选使用 `.mp-seg` 明度差底面，不额外描边。
- **表格**：`.mp-table` 表头吸顶，仅保留水平分隔线；容器宽度小于 560px 时自动转为卡片式堆叠布局。
- **弹窗与抽屉**：使用原生 `<dialog>`（`.mp-dialog`、`.mp-drawer`），带进入/退出过渡与背景遮罩。
- **菜单与浮层**：使用原生 Popover（`.mp-popover-menu`），多级菜单实现开启/关闭延时与安全三角区，鼠标移向子菜单途中不误切换。
- **顶栏**：`.mp-topbar` 高度 64px，滚动时支持 `scroll-state` 自动收起，聚焦时恢复显示。
- **意图显隐**：次要操作位于 `.intent-host` 内，默认仅悬停、聚焦或触屏设备可见。
- **打标工作台**：`.mp-workbench` 内禁用所有动画、过渡与按压缩放，保证高频指针操作零延迟干扰。

## 5. 动效与可访问性

- 动效曲线与时长使用令牌：`--ease`、`--ease-out`、`--ease-drawer`、`--dur-fast` (150ms)、`--dur` (300ms)、`--dur-slow` (700ms)，避免在组件中定义零散动画值。
- 遵循 `prefers-reduced-motion: reduce`：移除位移与缩放，仅保留轻柔淡入。
- 可交互元素保持清晰的 `:focus-visible` 状态；悬停效果仅在精细指针设备（`hover: hover` 且 `pointer: fine`）启用。
- 图标使用 Reicon（`reicon-react`），本体 18px、线宽 1.5px，置于 24px × 24px 外框内。

## 6. 渲染验收

- 以浏览器真实视觉渲染结果为准，不以代码计算属性值为准；完成界面改动后必须检查真实画面中的对齐、换行、留白与遮挡，并验证深色、浅色两套主题。
