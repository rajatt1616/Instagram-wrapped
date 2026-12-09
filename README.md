# SocialRewind

Turn your Instagram JSON data export into shareable 9:16 story cards for your whole year or 1-on-1 chats, running 100% locally in your browser.

[![SocialRewind Demo](./assets/demo/socialrewind-poster.jpg)](https://github.com/rajatt1616/Instagram-wrapped/blob/main/assets/demo/socialrewind-demo.mp4)

**[Watch demo video (20s MP4)](https://github.com/rajatt1616/Instagram-wrapped/blob/main/assets/demo/socialrewind-demo.mp4)** · **[Try it live (GitHub Pages)](https://rajatt1616.github.io/Instagram-wrapped/)**

## What it builds

- **Whole Year Recap:** Total activity minutes, after-hours habits, top people, streaks, favorite emojis, most-repeated words, and shared Reels.
- **1-on-1 Chat Recap (11 cards):** First & last message, reply speed, who double-texts more, longest nonstop marathon chat, who makes who laugh, media split, ghosting stats, duo trophies, and a chat chemistry score.
- **Shareable 9:16 PNGs:** Export any card in 4 poster themes (`Showbill`, `Midnight`, `Sunset`, `Receipt`) with one-click **Save PNG**, **Copy image**, **Copy link**, **WhatsApp**, **Post on X**, and **Instagram**.

## Privacy

- **Zero uploads:** No backend or server. Everything parses and renders locally in your browser tab.
- **Blocked network:** Enforced with `connect-src 'none'` in the Content Security Policy.
- **Works offline:** Disconnect Wi-Fi after loading the page and your ZIP still generates your full recap.
- **Gone on refresh:** Closing or reloading the tab clears everything from memory.

## Run locally

```bash
npx serve
```

Then open `http://localhost:3000` in your browser and drop your Instagram JSON export `.zip` (available in Accounts Center -> Your information and permissions).
