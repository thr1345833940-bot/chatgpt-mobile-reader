# v0.7.0-beta.2 沉浸修正版

[安装脚本](https://raw.githubusercontent.com/thr1345833940-bot/chatgpt-mobile-reader/work/immersive-reading/dist/chatgpt-mobile-reader.user.js)

手指向上轻滑收起网页控件，向下轻滑显示。沉浸状态清除正文及有限外层的渐变蒙版，并隐藏空顶部渐变装饰。

手动开启「沉浸阅读」会请求浏览器全屏以收起地址栏。已处于沉浸状态、刷新或系统退出全屏后，可展开阅读器点「全屏阅读」。点「退出全屏」恢复浏览器界面。浏览器拒绝请求时会提示，页面沉浸继续可用。

本次双浏览器检查包括实际标准全屏的进出、音频不重启，以及受控拒绝、迟到取消和遮罩恢复。Android Firefox 地址栏、系统返回键及虚拟键盘待真机复测。

通过类型检查、17 项单测、构建和 118 项桌面触屏配置浏览器用例。

工作分支保留安装脚本，GitHub Release 仍待发布。完整结果见 [测试报告](../TEST_REPORT.md)。
