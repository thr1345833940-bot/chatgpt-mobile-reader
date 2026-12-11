# ChatGPT Mobile Reader

[v0.7.0-beta.3 foreground preview](docs/release-v0.7.0-beta.3.md) · [Install preview](https://raw.githubusercontent.com/thr1345833940-bot/chatgpt-mobile-reader/work/immersive-reading/dist/chatgpt-mobile-reader.user.js)

[简体中文](README.md) · [Install v0.5.0](https://github.com/thr1345833940-bot/chatgpt-mobile-reader/releases/download/v0.5.0/chatgpt-mobile-reader.user.js) · [Release notes](https://github.com/thr1345833940-bot/chatgpt-mobile-reader/releases/tag/v0.5.0)

**Listen to long ChatGPT conversations on your phone.**

Start at an earlier response and keep listening through the current branch. Playback uses ChatGPT's own read-aloud audio. Touch immersion keeps a floating button. One tap opens vertical quick actions beside it; More settings opens a card at the same position. The outline and reading inbox open from the bottom.

<p>
  <img src="docs/images/player-zh-CN.png" alt="Player at the top, in Simplified Chinese" width="253">
  <img src="docs/images/ball-zh-CN.png" alt="Player minimized to a floating button on the right edge" width="253">
  <img src="docs/images/contents-en.png" alt="Conversation contents in English, with dark mode" width="253">
</p>

Screenshots use a sample conversation.

- **Pick up where you left off.** Play responses in order, pause, seek, skip by 10 seconds, change speed from 0.5× to 3×, and retry from the saved position. Download the original audio when the full response is available. If autoplay is blocked, tap to continue with the next response.
- **Make room for the conversation.** Tap “−” to minimize the player. Drag the floating button to either edge or a different height. Tap it for quick actions. Scrolling does not open the menu.
- **Browse while listening.** Use Jump to go to the previous question, next question, start, or end. The outline keeps previously seen turns, and Scan history restores your reading position after loading. Follow by response or approximate paragraph and return to the current audio position when you're ready.
- **Save a thought for later.** Capture a selection or an audio timestamp, add notes, and copy questions or append them to the ChatGPT draft. You choose when to send it.
- **Set a sleep timer.** Pause as soon as the time is up, or finish the response playing at that moment.
- **Choose the interface language and text size.** English, Simplified Chinese, Traditional Chinese, and Japanese are available. The interface follows your browser by default. Text size can go down to 50%, with more compact controls and rows.

## Install

1. Install Tampermonkey in Firefox. Firefox for Android is the primary target. [Tampermonkey for Firefox Android](https://addons.mozilla.org/en-US/android/addon/tampermonkey/)
2. Disable other scripts or extensions that take over ChatGPT read-aloud. Open the userscript, or paste the entire file into a new Tampermonkey script and save. [Download the userscript](https://github.com/thr1345833940-bot/chatgpt-mobile-reader/releases/download/v0.5.0/chatgpt-mobile-reader.user.js)
3. Refresh a ChatGPT conversation. Tap the floating button and More settings to switch playback mode, follow mode, or interface language.

This is a public prerelease. Desktop Firefox and Chromium tests use local fixtures and mobile-size views. Real Android sessions, background playback, screen lock, and headset controls still need device testing. The outline labels its coverage when ChatGPT makes only part of the history available. Paragraph positions are approximate. [Test report](TEST_REPORT.md) · [Android checklist](MOBILE_CHECKLIST.md)

Notes, settings, and the last position are stored in the current browser. Audio is requested by ChatGPT's native read-aloud control. Source code is MIT licensed. [Architecture](ARCHITECTURE.md) · [Upstream attribution](THIRD_PARTY_NOTICES.md)
