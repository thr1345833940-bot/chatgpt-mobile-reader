# ChatGPT Mobile Reader

[简体中文](README.md) · [Install v0.4.0](https://github.com/thr1345833940-bot/chatgpt-mobile-reader/releases/download/v0.4.0/chatgpt-mobile-reader.user.js) · [Release notes](https://github.com/thr1345833940-bot/chatgpt-mobile-reader/releases/tag/v0.4.0)

**Listen to long ChatGPT conversations on your phone.**

Start at an earlier response and keep listening through the current branch. The userscript adds a bottom player, a scrollable conversation outline, and a reading inbox to the ChatGPT website. Playback uses ChatGPT's own read-aloud audio.

<p>
  <img src="docs/images/player-zh-CN.png" alt="Expanded player in Simplified Chinese" width="253">
  <img src="docs/images/contents-en.png" alt="Conversation contents in English, with dark mode" width="253">
</p>

Screenshots use a sample conversation.

- **Pick up where you left off.** Play responses in order, pause, seek, skip by 10 seconds, change speed from 0.5× to 3×, and retry from the saved position. Download the original audio when the full response is available.
- **Browse while listening.** Use Jump to go to the previous question, next question, start, or end. The outline keeps previously seen turns, and Scan history restores your reading position after loading. Follow by response or approximate paragraph and return to the current audio position when you're ready.
- **Save a thought for later.** Capture a selection or an audio timestamp, add notes, and copy questions or append them to the ChatGPT draft. You choose when to send it.
- **Set a sleep timer.** Pause as soon as the time is up, or finish the response playing at that moment.
- **Choose the interface language and text size.** English, Simplified Chinese, Traditional Chinese, and Japanese are available. The interface follows your browser by default. Text size can go down to 50%, with more compact controls and rows.

## Install

1. Install Tampermonkey in Firefox. Firefox for Android is the primary target. [Tampermonkey for Firefox Android](https://addons.mozilla.org/en-US/android/addon/tampermonkey/)
2. Disable other scripts or extensions that take over ChatGPT read-aloud. Open the [userscript](https://github.com/thr1345833940-bot/chatgpt-mobile-reader/releases/download/v0.4.0/chatgpt-mobile-reader.user.js), or paste the entire file into a new Tampermonkey script and save.
3. Refresh a ChatGPT conversation. Expand the bottom player to switch playback mode, follow mode, or interface language.

This is a public prerelease. Desktop Firefox and Chromium tests use local fixtures and mobile-size views. Real Android sessions, background playback, screen lock, and headset controls still need device testing. The outline labels its coverage when ChatGPT makes only part of the history available. Paragraph positions are approximate. [Test report](TEST_REPORT.md) · [Android checklist](MOBILE_CHECKLIST.md)

Notes, settings, and the last position are stored in the current browser. Audio is requested by ChatGPT's native read-aloud control. Source code is MIT licensed. [Architecture](ARCHITECTURE.md) · [Upstream attribution](THIRD_PARTY_NOTICES.md)
