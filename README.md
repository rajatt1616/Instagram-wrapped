# SocialRewind

https://github.com/user-attachments/assets/db61e726-a095-4a49-bb9f-6cd05148928a

Make 24 shareable 9:16 Pastel story cards from your Instagram JSON export. Everything runs inside your browser tab with zero uploads.

**[Try it live](https://instagram-wrapped-five.vercel.app/)**

## What it builds

- Whole Year Recap (13 cards): activity minutes, late-night habits, top people, streaks, favorite emojis, repeated words, and shared Reels.
- 1-on-1 Chat Recap (11 cards): first and last messages, reply speed, double-texts, longest nonstop chat, who makes who laugh, media split, slow replies, duo trophies, and a chat chemistry score.
- Full-bleed 9:16 PNG export: save or copy any card directly, copy the site link, or share to WhatsApp, X, or Instagram.

## Privacy

There is no backend or server. Your ZIP parses locally in your browser, enforced by `connect-src 'none'` in the Content Security Policy. You can disconnect Wi-Fi after the page loads and it still builds the full recap. Closing or refreshing the tab clears everything from memory.

## Run locally

```bash
npx serve
```

Open `http://localhost:3000` in your browser and drop your Instagram JSON export `.zip` (available in Meta Accounts Center under Your information and permissions).
