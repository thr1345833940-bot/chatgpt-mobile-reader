# 源码研究与技术验证

核对日期为 2026-11-29（东京）。阅读了三项参考的默认分支源码、README、MIT 许可证、近期提交及问题记录。

## ChatGPT Audio Controls & Read Aloud

正式版 `v1.4.1` 为 `a9043f7`。上游默认分支仍是这个提交，`develop` 在 `a4e909f` 合并了 PR #29，其中 `aa66202` 和 `27f0d62` 分别修复原生请求和补充长流测试。

- `src/content/content.ts` 在页面上下文拦截 `fetch`、`URL.createObjectURL`、`HTMLMediaElement.play` 和 MSE 追加。原生媒体先播，克隆流用于暂停接管、重播和下载。`streaming-audio.ts` 以候选请求与前缀字节关联 MediaSource。
- `playback-session.ts` 在原生暂停可能销毁媒体源前保存位置和音频，恢复时用 Blob 或可用的 MSE 解码同一份音频。倍速、时间、seek 使用浏览器标准媒体属性。
- #30 记录 1.3.0 和 1.4.1 的约一分钟中断。旧版留存直接取消原生请求。PR #29 使用独立留存取消信号，每次收到数据重置空闲时限，并恢复调用方的取消语义。第一版移植修正后的留存思路与同一字节的 MSE 回退，限定到原生朗读路径。
- 已查的响应处理、音频缓冲和浏览器测试只提供媒体字节、容器时间和已缓冲范围。源码没有段落与音频对齐数据。服务端若返回一个可正常解码、传输完整但内容提前结束的文件，无法凭浏览器结束事件确认文义缺失。

[候选版源码](https://github.com/infoxica/chatgpt-audio-controls/tree/a4e909f9f6516845881350046fdcf13b3d6ab2b7/src/content) · [长流修复](https://github.com/infoxica/chatgpt-audio-controls/pull/29) · [问题 #30](https://github.com/infoxica/chatgpt-audio-controls/issues/30)

## Read Aloud Controls

核对 `d5ce305`，版本 0.4.0。`auto-read-aloud.js` 观察完成态后点击 `voice-play-turn-action-button`，结合请求和回答标识确认开始，正常结束后推进队列。它还会因当前 DOM 卸载丢弃队列项，问题 #4 有确定性复现。问题 #5 显示项目会话 URL 前缀会变化。Mobile Reader 使用对话 ID、可重挂载的队列项和启动许可，滚出视口本身不会清除正在使用的轨道。

[自动朗读源码](https://github.com/Tiffufu/chatgpt-read-aloud-controls/blob/d5ce3053ca7328553be0f4efc4dad7417ff7ffb6/src/js/auto-read-aloud.js) · [问题 #4](https://github.com/Tiffufu/chatgpt-read-aloud-controls/issues/4) · [问题 #5](https://github.com/Tiffufu/chatgpt-read-aloud-controls/issues/5)

## AI Chat TOC

核对 `ef667a7`，对应 1.9.3。新版 ChatGPT 使用 `data-turn-key`、搜索单元标识、虚拟窗口和 `column-reverse` 滚动容器。`store.js` 通过活动对话标识与可见容器排除转场旧 DOM。`virtual.js` 的 C6 缓存已见实例，C3 可按 `current_node → parent` 验证历史分支完整性，远距定位使用有上限的分页与重试。C3 主动取会话令牌并请求内部接口，Mobile Reader 使用页面已经发出的同源响应，未观察到完整映射时提供原生滚动加载和部分目录。#6 记录 DOM 范围问题，#10 及 1.9.3 提交记录改版后的远距跳转。

[适配和索引源码](https://github.com/harshmann10/AI-Chat-TOC/blob/ef667a7a69cc880298b3756b55df5182f570c38c/src/store.js) · [滚动实现](https://github.com/harshmann10/AI-Chat-TOC/commit/ef667a7) · [问题 #6](https://github.com/harshmann10/AI-Chat-TOC/issues/6) · [问题 #10](https://github.com/harshmann10/AI-Chat-TOC/issues/10)

## 验证范围

先用本地最小浏览器夹具验证原生按钮触发、播放结束推进、同一响应留存与虚拟窗口历史边界。Android SDK 的 ADB 当前未发现连接设备。桌面 Firefox 和触屏视口测试不包含 Android 音频焦点、进程回收及锁屏行为。

[Tampermonkey 页面上下文](https://www.tampermonkey.net/documentation.php#meta:sandbox) · [浏览器自动播放行为](https://developer.mozilla.org/en-US/docs/Web/Media/Guides/Autoplay)

最终浏览器验证覆盖原生触发、分块流、MSE 暂停恢复、消息分支、远距虚拟滚动和自动播放拒绝。125 轮用例由已发生的网页响应提供完整父链，50 轮用例仅依赖原生滚动加载。对齐功能采用加权估算。环境和结果见 [测试报告](TEST_REPORT.md)。

## 2026-11-30 长对话补充

AI Chat TOC 的实际站点记录指出，比较旧的内容会在滚动区停留于最早边界时逐页加载。页插入后，浏览器滚动锚定可能改变当前位置。搜索节点的回退编号会随挂载窗口移动。新版因此使用稳定身份连接相邻窗口，观察网页自己发出的 `/backend-api/conversations/<id>/messages` 分页，并以滚动与消息窗口变化作为等待信号。 [AI Chat TOC 站点调研](https://github.com/harshmann10/AI-Chat-TOC/blob/ef667a7a69cc880298b3756b55df5182f570c38c/FINDINGS.md)

## 2026-11-30 连续朗读补充

用 v0.4.0 在桌面 Firefox 复现两种停留在首条的场景。夹具让网页先清理已听完的音源，或只挂载结束的回答和远端窗口，导致索引缺少紧邻项。媒体事件捕获可在普通事件处理器之前读取终点和 `ended` 状态。后续靠原生滚动挂载下一条，并沿用现有分支校验和自动播放拒绝处理。两种场景来自本地夹具，手机实测中断的原因仍待核对。 [媒体结束事件](https://developer.mozilla.org/en-US/docs/Web/API/HTMLMediaElement/ended_event) · [自动播放指南](https://developer.mozilla.org/en-US/docs/Web/Media/Guides/Autoplay)
