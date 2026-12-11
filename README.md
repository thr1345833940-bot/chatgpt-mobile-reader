# ChatGPT Mobile Reader

[v0.7.0-beta.3 前台试用](docs/release-v0.7.0-beta.3.md) · [安装试用脚本](https://raw.githubusercontent.com/thr1345833940-bot/chatgpt-mobile-reader/work/immersive-reading/dist/chatgpt-mobile-reader.user.js)

[English](README.en.md) · [安装 v0.5.0](https://github.com/thr1345833940-bot/chatgpt-mobile-reader/releases/download/v0.5.0/chatgpt-mobile-reader.user.js) · [版本记录](CHANGELOG.md)

**在手机上，把长篇 ChatGPT 对话当作有声书来听。**

从一条历史回答开始，继续听同一分支的后续回答。阅读器使用 ChatGPT 的原生朗读音频。触屏沉浸阅读保留贴边悬浮球，点球原地展开竖向快捷菜单，详细设置从「更多设置」进入。对话目录和阅读暂存从底部打开。

<p>
  <img src="docs/images/player-zh-CN.png" alt="浅色模式下的顶部播放器" width="253">
  <img src="docs/images/ball-zh-CN.png" alt="收起后贴在右侧的悬浮球" width="253">
  <img src="docs/images/contents-en.png" alt="深色模式下的对话目录" width="253">
</p>

截图使用测试对话。

## 为长对话设计

- **接着听。** 连续朗读、暂停续播、±10 秒、0.5–3 倍速、原位置重试。完整音频可用时可按原格式下载。若浏览器拦下自动接播，点「继续」即可播放下一条。
- **腾出阅读空间。** 沉浸时上下翻页保持正文；点悬浮球展开竖向快捷菜单。拖动可改变高度或换边，点正文收起菜单。
- **快速找到提问。** 播放器的「定位」提供上一问、下一问、开头和末尾。它按当前阅读位置滚动，朗读可以继续。
- **补齐长对话目录。** 目录保留滚动时已见的问答，并利用网页加载的历史分页。打开目录可点「扫描历史」，扫完回到原阅读位置。
- **边听边读。** 可按回答或估算段落跟随。手动浏览会暂停跟随，声音继续。点「回到朗读」即可恢复。
- **先记下，再继续。** 暂存选中文字或音频时间点，稍后补批注、复制问题，或填入当前草稿。发送由你操作。
- **听完再睡。** 睡眠定时可自定义分钟数。到点可立即暂停，或播完当时的回复再停止。
- **用熟悉的语言和字号。** 界面支持简体中文、繁體中文、English 和日本語。默认跟随浏览器。展开播放器可切换语言，界面字号可调到 50%，面板和目录行也会收紧。

## 安装

建议从 Firefox Android 和 Tampermonkey 开始。已启用其他 ChatGPT 音频接管脚本时，先在脚本管理器中停用它。安装后刷新对话页，点悬浮球和「更多设置」，可切换「连续朗读」和界面语言。 [安装脚本](https://github.com/thr1345833940-bot/chatgpt-mobile-reader/releases/download/v0.5.0/chatgpt-mobile-reader.user.js) · [中文安装与操作](INSTALL_ZH.md)

## 已知限制

v0.5.0 是公开预发行版。现有验证使用桌面 Firefox 和 Chromium 的触屏视口，Android 真机的真实会话、后台、锁屏与耳机控制仍待验收。段落定位是估算。页面只提供部分历史时，目录会标明当前覆盖范围。 [测试报告](TEST_REPORT.md) · [Android 验收清单](MOBILE_CHECKLIST.md)

## 数据与项目

暂存、设置和最近播放位置保存在当前浏览器的 ChatGPT 站点数据中。播放沿用 ChatGPT 网页发出的原生请求。项目使用 MIT 许可，音频留存和 MSE 回退改编自 ChatGPT Audio Controls。 [许可和上游引用](THIRD_PARTY_NOTICES.md) · [技术架构](ARCHITECTURE.md)

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm exec playwright install firefox chromium
pnpm check
```

需要 Node.js 24 和 pnpm。构建文件位于 `dist/chatgpt-mobile-reader.user.js`。 [需求](REQUIREMENTS.md) · [源码研究](RESEARCH.md) · [工程进度](DEV_PROGRESS.md)
