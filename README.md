# sehuatang-search-filter — 搜索页过滤油猴脚本（板块/关键字 + 跨页补位）

在 **sehuatang.org / sehuatang.net**（Discuz! X，98堂/原色花堂）搜索结果列表中，
按**板块**或**关键字**规则隐藏条目（默认内置：屏蔽「求片问答悬赏区」fid 143），
过滤后本页不足时可**自动读取后续分页补足条数**。规则保存在本机（GM 存储，回退
localStorage）；除同源 `search.php` 分页读取外**无任何网络请求**。

## 文件

| 文件 | 说明 |
|---|---|
| `sehuatang-search-filter.user.js` | 成品脚本（安装用这个） |
| `dev/serve.py` | 开发期本机注入服务（127.0.0.1:8765，仅调试用） |

## 安装（Tampermonkey）

1. Edge 打开 Tampermonkey 管理面板 →「添加新脚本」；
2. 全选删除模板内容，粘贴 `sehuatang-search-filter.user.js` 全文，`Ctrl+S` 保存。
   （或直接把该 `.user.js` 文件拖到 Tampermonkey 图标上导入。）
3. 打开/刷新 `sehuatang.org` 搜索页，页面右缘出现蓝色漏斗悬浮按钮即生效。

## 使用说明

- **悬浮按钮**（右缘中部）：漏斗图标；红色角标 = 本页被隐藏的条数；灰色 = 总开关关闭。
- 点击按钮展开**设置面板**：
  - 总开关「启用过滤」；
  - 当前规则列表：勾选=启用该条规则，「删除」移除；
  - 添加板块规则：从下拉选**本页出现过的板块**（自动带 fid），或手填 fid/板块名称；
  - 添加关键字规则：填关键字，匹配范围可选「仅标题」或「标题+简介」，命中即隐藏，大小写不敏感；
  - 「临时显示全部 / 恢复过滤」：仅当前浏览页临时豁免，翻页/刷新后恢复过滤。
- 结果列表上方提示条：`已隐藏 N 条`，附同样的临时全显链接。

### 跨页补位（v0.2.0）

- 触发：本页原始 N 条被过滤后可见数 < N，且补位开关打开 → 自动从下一页起逐页读取
  （仅同源 `search.php?...&page=M` fetch）。
- 补足目标：本页可见条数 = 原页数（克隆追加到列表末尾，带灰色`· 补位第M页`标记）。
- 补入条目**同样过全部规则**（不会漏进被屏蔽板块/关键字的条目）；按 tid 去重。
- 冷却自适应：常规间隔 4s（实测站点冷却窗口约 3s，被拒不重置窗口，≥4s 安全）；
  返回「刷新过于频繁，请 N 秒后再试」时自动等 N+1s 重试同页，连续被拒 >3 次停止；
  面板/列表下方状态行实时显示进度，可随时**停止/继续**。
- 读取上限：默认读满为止（0=不限，内部 200 页硬上限）；面板可调。
- 临时显示全部时补位自动暂停，恢复过滤后继续。

## 页面 DOM 关键事实（2026-11-29 实测）

- 结果容器 `div#threadlist`，每条 `li[id=<tid>]`；
- **板块链接有两种模板格式（登录失效 bug 根因，0.2.1 修复）**：
  游客态为 SEO 静态 `forum-<fid>-<page>.html`；**登录态为动态
  `forum.php?mod=forumdisplay&fid=<fid>`**（Discuz! 按登录状态/SEO 设置切换模板）。
  v0.2.0 只匹配前者 → 登录后板块全部解析为 null → 板块规则 0 命中（表现为"过滤失效"）。
  现 `BOARD_HREF_RES` 两格式并配（含 `&amp;` 转义兜底），实测登录态 30/30 可解析、分页 fetch 正常。
- 标题 `li h3 a`（`forum.php?mod=viewthread&tid=...`）；回复/查看数在 `p.xg1`；简介在其余 `p`；
- 板块链接：末行 `p` 内板块 `a`，形如上两种 → **fid=143**（求片问答悬赏区）；
- 匹配优先级：fid 精确 > 板块名称包含。
- 站点翻页冷却：错误页文案含剩余秒数（`请N秒后再试`），正则 `/请\s*(\d+)\s*秒后再试/` 可解析。
- 调试入口注意：直连构造的 search URL 会被 18 岁验证页拦截 / 旧 searchid 过期，
  需经页面搜索表单 POST（formhash）获得新 searchid。

## 架构与扩展接口

- **隐藏机制**：命中条目只打 `data-shf-hidden` 属性，由注入的 CSS
  `li[data-shf-hidden]{display:none!important}` 隐藏——不删 DOM，可逆、可重算、支持热重载。
- **规则引擎**：`RULE_TYPES` 注册表，每条规则 `{ id, type, enabled, ...类型字段 }`。
  新增类型（如按发帖人屏蔽）只需：
  1. 在 `RULE_TYPES` 加 `label(r)` / `match(li, r)`；
  2. 在 `normalize()` 补该类型字段校验；
  3. 在面板"添加区"补录入控件。
- **存储 schema**：键 `sehuatang-search-filter.settings.v1`，
  `{ version, enabled, rules[] }`；加载时 `normalize()` 清洗坏数据/未知类型。
- **ajax 兼容**：`MutationObserver` 监听 `#threadlist`，分页/追加内容自动重算。
- **多镜像**：`@match` 四行（org/net ± www）；GM 存储跨域共享，规则两边通用。
- 页面非搜索页时（无 `#threadlist`）静默等待后不挂载，零副作用。

## 调试循环（开发用）

```powershell
# 1) 起本机注入服务（后台）
python "C:\Users\OpenClaw\Documents\Scripts\sehuatang-search-filter\dev\serve.py"
```

2) browse 连真实 Edge，用户借出搜索页标签；在页面 eval：

```js
fetch('http://127.0.0.1:8765/sehuatang-search-filter.user.js', {cache:'no-store'})
  .then(r => r.text()).then(t => (0, eval)(t));
```

3) 脚本自带重复注入保护（先 `destroy()` 旧实例），改文件后重新执行第 2 步即可热更新；
   调试钩子：`window.__SHF.settings / setSettings() / countHidden() / boards() / destroy()`。
4) 收尾：`Stop-Process` 关掉 serve.py。

## 已确认设计决策（用户，2026-11-29）

域名 org+net；命中**直接隐藏**（非置灰）；右侧**悬浮按钮+面板**（不做独立设置页）；
流程 = 本机注入验证 → 用户手装正式版。
第二轮：脚本名不带"（纯本地）"；跨页补位默认开启、读满为止；间隔自适应冷却（常规 4s +
解析站点剩余秒数重试）；网络边界 = 仅同源 search.php 分页 fetch；发布渠道 **Sleazy Fork**
（用户注册后由 agent 上传，发布后脚本头补 `@downloadURL`/`@updateURL` 实现 TM 自动更新）。

## 升级渠道 / 版本源

- **版本控制唯一源**：本目录（私人 GitHub 仓库 `WuJerry9376/sehuatang-search-filter`）。每次改脚本先提交到这里。
- **发布到 Sleazy Fork**：由用户**手动**在已登录浏览器完成上传（agent 不代做账号操作）。
  发布后脚本页会给出 `@updateURL`/`@downloadURL`（指回脚本站公开 raw），届时把它们加进脚本头，
  终端用户即可用 Tampermonkey 自动检查更新。
- ⚠️ **私密 GitHub raw 不能用于 TM 自动更新**：`raw.githubusercontent.com` 的私密文件无 token 取不到，
  `@updateURL` 指向私密仓只会 404。所以自动更新必须走脚本站（Sleazy Fork 公开页），私密仓仅作源码/备份。
- 过渡期未发布前，更新 = 改本地 `.user.js` → Tampermonkey「实用程序/粘贴覆盖」。

## 版本

- **0.2.1**（2026-11-29）：**修复登录后过滤失效**（根因：登录态板块链接是
  `forum.php?mod=forumdisplay&fid=N` 动态格式，旧正则只匹配游客态 `forum-N-M.html`）；
  移除面板内两处防御性说明字样（网络边界/本机存储标注，仅保留在
  文档与代码注释中）；修复列表界面"继续"死链——补满/达上限/结果尽头等**终态不再显示该链接**，
  仅手动停止/连续冷却中止/读取失败三种**可续态**显示，且点击为**续读上次进度**（不再从头重数）；
  规则变更后自动补位同样从已读页续读，避免重复请求。
- **0.2.0**（2026-11-29）：脚本名去掉"（纯本地）"；新增**跨页补位**（自动读后续页补足本页，
  同源分页 fetch + 自适应站点冷却 + tid 去重 + 补位条目过规则 + 停止/继续控件）；
  设置新增 `refill` 字段（enabled/intervalMs/maxPages）。实测：30/30 全屏蔽场景下自动读 17 页
  补满 30 条，无漏网、无重复。
- **0.1.0**（2026-11-29）：首版。板块/关键字两类规则、默认屏蔽 fid 143、悬浮按钮+面板、
  临时全显、MutationObserver、GM/localStorage 双通道持久化。
