'use strict';

// Read only the small directory and supported JSON members, even if the ZIP contains large media files.
const InstagramRecap = (() => {
  const MiB = 1024 * 1024;
  const MAX_DIRECTORY = 32 * MiB;
  const MAX_ENTRY = 32 * MiB;
  const MAX_LIKES = 256 * MiB;
  const MAX_JSON = 512 * MiB;
  const MAX_ROWS = 2000000;
  const utf8 = new TextDecoder('utf-8', { fatal: true });
  const filenameDecoder = new TextDecoder();
  const messagesPath = /(?:^|\/)messages\/(?:[^/]+\/)?[^/]+\/(?:message_\d+)\.json$/i;
  const likesPath = /(?:^|\/)liked_posts(?:_\d+)?\.json$/i;
  const profilePath = /(?:^|\/)personal_information\/(?:personal_information\/)?personal_information\.json$/i;
  const recordedPath = /(?:^|\/)(post_comments|posts_viewed|reels_watched|stories_viewed|stories_watched|videos_watched)(?:_\d+)?\.json$/i;
  const recordedKeys = {
    post_comments: ['comments_media_comments', 'post_comments'],
    posts_viewed: ['impressions_history_posts_viewed', 'posts_viewed'],
    reels_watched: ['impressions_history_reels_watched', 'reels_watched'],
    stories_viewed: ['impressions_history_stories_viewed', 'stories_viewed'],
    stories_watched: ['impressions_history_stories_watched', 'stories_watched'],
    videos_watched: ['impressions_history_videos_watched', 'videos_watched']
  };
  const htmlPath = /(?:^|\/)(?:messages\/.*\/message_\d+|liked_posts(?:_\d+)?)\.html$/i;
  const emojiPattern = /\p{Emoji_Presentation}|\p{Regional_Indicator}|[#*0-9]\uFE0F?\u20E3|\p{Extended_Pictographic}\uFE0F/u;
  const laughPattern = /\b(?:ha(?:ha)+|he(?:he)+|lol+|lmao+|lmfao+|rofl+|huhu+)\b|[😂🤣💀😭]/iu;
  const linkPattern = /https?:\/\/|\bwww\./i;
  const twoLettersPattern = /\p{L}.*\p{L}/u;
  function countWords(text) {
    let n = 0, inWord = false;
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      const ws = c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 160;
      if (ws) inWord = false;
      else if (!inWord) { inWord = true; n++; }
    }
    return n || 1;
  }
  const segmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;
  const crcTable = Uint32Array.from({ length: 256 }, (_, i) => {
    for (let j = 0; j < 8; j++) i = (i >>> 1) ^ ((i & 1) ? 0xedb88320 : 0);
    return i >>> 0;
  });
  function updateCrc(crc, bytes) {
    for (let i = 0; i < bytes.length; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ bytes[i]) & 255];
    return crc;
  }

  class ImportError extends Error {}
  const fail = message => { throw new ImportError(message); };
  const invalidZip = reason => fail(`This ZIP appears to be incomplete or damaged${reason ? ` (${reason})` : ''}. Download the Instagram export again.`);
  const tooMuchData = () => fail('This export contains more activity than this browser import can handle. Request a shorter date range in Instagram.');
  const view = bytes => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const read = async (zip, from, to) => new Uint8Array(await zip.slice(from, to).arrayBuffer());

  function checkAbort(signal) { signal?.throwIfAborted(); }

  async function directory(zip) {
    const tailStart = Math.max(0, zip.size - 65557);
    const tail = view(await read(zip, tailStart, zip.size));
    let end = tail.byteLength - 22;
    for (; end >= 0; end--) {
      if (tail.getUint32(end, true) === 0x06054b50 && end + 22 + tail.getUint16(end + 20, true) === tail.byteLength) break;
    }
    if (end < 0) invalidZip('no-eocd');
    let count = tail.getUint16(end + 10, true);
    let size = tail.getUint32(end + 12, true);
    let offset = tail.getUint32(end + 16, true);
    const endOffset = tailStart + end;
    let directoryEnd = endOffset;
    const disk = tail.getUint16(end + 4, true);
    const cdDisk = tail.getUint16(end + 6, true);
    const diskCount = tail.getUint16(end + 8, true);
    if ((disk !== 0 && disk !== 0xffff) || (cdDisk !== 0 && cdDisk !== 0xffff) || (diskCount !== count && diskCount !== 0xffff && count !== 0xffff)) {
      fail('This ZIP is split across multiple files. Choose a complete Instagram ZIP.');
    }
    if (count === 0xffff || size === 0xffffffff || offset === 0xffffffff || disk === 0xffff || cdDisk === 0xffff) {
      if (endOffset < 20) invalidZip('zip64-locator');
      const locator = view(await read(zip, endOffset - 20, endOffset));
      if (locator.getUint32(0, true) !== 0x07064b50 || locator.getUint32(4, true) || locator.getUint32(16, true) > 1) invalidZip('zip64-locator');
      directoryEnd = Number(locator.getBigUint64(8, true));
      if (!Number.isSafeInteger(directoryEnd) || directoryEnd + 56 > endOffset - 20) invalidZip('zip64-offset');
      const record = view(await read(zip, directoryEnd, directoryEnd + 56));
      if (record.getUint32(0, true) !== 0x06064b50 || record.getUint32(16, true) || record.getUint32(20, true) || record.getBigUint64(24, true) !== record.getBigUint64(32, true)) invalidZip('zip64-record');
      count = Number(record.getBigUint64(32, true));
      size = Number(record.getBigUint64(40, true));
      offset = Number(record.getBigUint64(48, true));
    }
    if (size > MAX_DIRECTORY || count > 250000) tooMuchData();
    if (!Number.isSafeInteger(offset) || offset + size > directoryEnd || count * 46 > size) invalidZip('cd-bounds');
    const bytes = await read(zip, offset, offset + size);
    const data = view(bytes);
    const entries = [];
    const paths = new Set();
    let hasHtml = false;
    let total = 0;
    for (let pos = 0, i = 0; i < count; i++) {
      if (pos + 46 > size || data.getUint32(pos, true) !== 0x02014b50) invalidZip('cd-sig');
      const nameEnd = pos + 46 + data.getUint16(pos + 28, true);
      const extraEnd = nameEnd + data.getUint16(pos + 30, true);
      const next = extraEnd + data.getUint16(pos + 32, true);
      if (next > size) invalidZip('cd-entry');
      const path = filenameDecoder.decode(bytes.subarray(pos + 46, nameEnd)).replaceAll('\\', '/');
      const recorded = recordedPath.exec(path)?.[1].toLowerCase();
      const kind = messagesPath.test(path) ? 'dm' : likesPath.test(path) ? 'likes' : profilePath.test(path) ? 'profile' : recorded ? 'recorded' : null;
      if (htmlPath.test(path)) hasHtml = true;
      if (kind) {
        if (paths.has(path)) fail('This ZIP contains duplicate activity files. Choose the original ZIP from Instagram.');
        paths.add(path);
        const entry = { path, kind, flags: data.getUint16(pos + 8, true), method: data.getUint16(pos + 10, true), crc: data.getUint32(pos + 16, true) };
        const fields = { size: data.getUint32(pos + 24, true), compressed: data.getUint32(pos + 20, true), offset: data.getUint32(pos + 42, true) };
        const zip64Fields = Object.keys(fields).filter(key => fields[key] === 0xffffffff);
        if (zip64Fields.length) {
          let found = false;
          for (let extra = nameEnd; extra + 4 <= extraEnd;) {
            const length = data.getUint16(extra + 2, true);
            const end = extra + 4 + length;
            if (end > extraEnd) invalidZip('zip64-extra');
            if (data.getUint16(extra, true) === 1) {
              if (length < zip64Fields.length * 8) invalidZip('zip64-extra');
              if (length >= 24) {
                const slot = { size: 4, compressed: 12, offset: 20 };
                zip64Fields.forEach(key => { fields[key] = Number(data.getBigUint64(extra + slot[key], true)); });
              } else {
                zip64Fields.forEach((key, i) => { fields[key] = Number(data.getBigUint64(extra + 4 + i * 8, true)); });
              }
              found = true;
              break;
            }
            extra = end;
          }
          if (!found) invalidZip('zip64-extra');
        }
        if (entry.flags & 1) fail('This ZIP is password-protected. Choose the original export from Instagram.');
        if (entry.method !== 0 && entry.method !== 8) fail('This ZIP uses unsupported compression. Choose the original export from Instagram.');
        const limit = entry.kind === 'likes' ? MAX_LIKES : MAX_ENTRY;
        if (fields.size > limit || fields.compressed > limit + MiB || (total += fields.size) > MAX_JSON) tooMuchData();
        if (!Number.isSafeInteger(fields.offset) || fields.offset + 30 > offset || fields.offset + 30 + fields.compressed > offset) invalidZip('entry-offset');
        entries.push({ ...entry, ...fields, recorded });
      }
      pos = next;
    }
    if (!entries.some(entry => entry.kind !== 'profile')) {
      if (hasHtml) fail('This is an HTML export. Request the export again in JSON format.');
      fail('No supported activity files were found. Request a JSON export with messages, likes, comments, or viewing activity.');
    }
    return { entries, offset };
  }

  async function openEntryStream(zip, entry, directoryOffset, signal) {
    checkAbort(signal);
    const header = view(await read(zip, entry.offset, entry.offset + 30));
    if (header.byteLength < 30) invalidZip(`local-short-${header.byteLength}@${entry.offset}`);
    const sig = header.getUint32(0, true);
    if (sig !== 0x04034b50) invalidZip(`local-sig-${sig.toString(16)}@${entry.offset}`);
    const method = header.getUint16(8, true);
    if (method !== entry.method) invalidZip(`local-method-${method}v${entry.method}@${entry.offset}`);
    if (header.getUint16(6, true) & 1) fail('This ZIP is password-protected. Choose the original export from Instagram.');
    const start = entry.offset + 30 + header.getUint16(26, true) + header.getUint16(28, true);
    if (start + entry.compressed > directoryOffset) invalidZip('entry-bounds');
    let stream = zip.slice(start, start + entry.compressed).stream();
    if (entry.method === 8) {
      try { stream = stream.pipeThrough(new DecompressionStream('deflate-raw')); }
      catch { fail('This browser can’t open compressed ZIPs. Try a current version of Chrome, Edge, Firefox, or Safari.'); }
    }
    return stream.getReader();
  }

  async function readJSON(zip, entry, directoryOffset, signal) {
    const reader = await openEntryStream(zip, entry, directoryOffset, signal);
    const bytes = new Uint8Array(entry.size);
    let pos = 0;
    let crc = 0xffffffff;
    try {
      for (;;) {
        checkAbort(signal);
        const { value, done } = await reader.read();
        if (done) break;
        if (pos + value.length > bytes.length) invalidZip('entry-size');
        bytes.set(value, pos);
        pos += value.length;
        crc = updateCrc(crc, value);
      }
    } catch (error) {
      await reader.cancel().catch(() => {});
      checkAbort(signal);
      if (error instanceof ImportError) throw error;
      invalidZip('deflate');
    } finally { reader.releaseLock(); }
    if (pos !== bytes.length || ((crc ^ 0xffffffff) >>> 0) !== entry.crc) invalidZip('crc');
    try { return JSON.parse(utf8.decode(bytes)); }
    catch { fail('One of the activity files contains invalid JSON. Download a fresh JSON export from Instagram.'); }
  }

  async function scanLikes(zip, entry, directoryOffset, signal, onLike) {
    const reader = await openEntryStream(zip, entry, directoryOffset, signal);
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const badJSON = 'One of the activity files contains invalid JSON. Download a fresh JSON export from Instagram.';
    let crc = 0xffffffff;
    let total = 0;
    let record = '';
    let depth = 0, recordDepth = 0, quoted = false, escaped = false;
    let found = 0;
    let marker = false;
    let tail = '';
    let sinceYield = 0;
    const maybeYield = makeYielder();
    const stack = [];
    const consume = text => {
      let start = recordDepth ? 0 : -1;
      for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (quoted) {
          if (escaped) escaped = false;
          else if (c === '\\') escaped = true;
          else if (c === '"') quoted = false;
        } else if (c === '"') quoted = true;
        else if (c === '{' || c === '[') {
          if (c === '{' && depth <= 2 && stack[depth - 1] === '[' && !recordDepth) {
            start = i;
            recordDepth = depth + 1;
          }
          stack[depth++] = c;
        } else if (c === '}' || c === ']') {
          if (stack[depth - 1] !== (c === '}' ? '{' : '[')) fail(badJSON);
          if (depth-- === recordDepth && recordDepth) {
            const row = JSON.parse(record + text.slice(start, i + 1));
            const datedItems = items => Array.isArray(items) ? items.filter(item => Number.isSafeInteger(item?.timestamp)) : [];
            const items = datedItems(row.string_list_data);
            if (!items.length) items.push(...datedItems(row.label_values));
            const fields = row.string_map_data;
            const link = row.href ?? row.url ?? fields?.Media?.href ?? fields?.Media?.value ?? fields?.Link?.href ?? fields?.Link?.value;
            if (!items.length) items.push({ timestamp: row.timestamp ?? fields?.Time?.timestamp ?? fields?.Timestamp?.timestamp, href: link });
            for (const item of items) {
              if (!Number.isSafeInteger(item?.timestamp)) continue;
              const href = item.href ?? item.url ?? link;
              const account = likedAccount(row, item, href);
              onLike(item.timestamp, account, href);
              found++;
              sinceYield++;
            }
            record = '';
            recordDepth = 0;
            start = -1;
          }
        }
      }
      if (start !== -1) record += text.slice(start);
      if (record.length > 1024 * 1024) tooMuchData();
    };
    try {
      for (;;) {
        checkAbort(signal);
        const { value, done } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > entry.size) invalidZip('likes-size');
        crc = updateCrc(crc, value);
        try {
          const text = decoder.decode(value, { stream: true });
          const windowText = tail + text;
          marker ||= windowText.includes('"likes_media_likes"') || windowText.includes('"label_values"');
          tail = text.slice(-24);
          consume(text);
        }
        catch (error) { if (error instanceof ImportError) throw error; fail(badJSON); }
        if (sinceYield >= 4096) { sinceYield = 0; await maybeYield(signal); }
      }
      try { consume(decoder.decode()); if (depth || quoted) fail(badJSON); }
      catch (error) { if (error instanceof ImportError) throw error; fail(badJSON); }
    } catch (error) {
      await reader.cancel().catch(() => {});
      checkAbort(signal);
      if (error instanceof ImportError) throw error;
      invalidZip('likes-stream');
    } finally { reader.releaseLock(); }
    if (total !== entry.size || ((crc ^ 0xffffffff) >>> 0) !== entry.crc) invalidZip('likes-crc');
    return { found, marker };
  }

  function decodeMeta(text) {
    return text.replace(/[\u00c2-\u00df][\u0080-\u00bf]|[\u00e0-\u00ef][\u0080-\u00bf]{2}|[\u00f0-\u00f4][\u0080-\u00bf]{3}/g, sequence => {
      try { return utf8.decode(Uint8Array.from(sequence, char => char.charCodeAt(0))); }
      catch { return sequence; }
    });
  }

  const nameOf = value => typeof value === 'string' ? decodeMeta(value).trim().normalize('NFC') : '';
  function likedAccount(row, item, href) {
    const fields = row.string_map_data;
    const handle = raw => {
      const name = nameOf(raw).replace(/^@/, '').toLowerCase();
      return /^(?=.*[a-z0-9])[a-z0-9._]{1,30}$/.test(name) ? name : '';
    };
    for (const candidate of [item.username, item.author?.username, item.author, row.username, row.author?.username, row.author,
      fields?.Username?.value, fields?.Author?.value, fields?.Account?.value]) {
      const name = handle(candidate);
      if (name) return name;
    }
    const mediaMatch = typeof href === 'string' && igMediaUrl.exec(href);
    if (mediaMatch && mediaMatch[1].toLowerCase() === 'https' && mediaMatch[2]) {
      const name = handle(mediaMatch[2]);
      if (name) return name;
    }
    return handle(row.title);
  }
  const countOne = (map, key) => map.set(key, (map.get(key) ?? 0) + 1);
  function countBounded(map, key, limit) {
    if (map.has(key)) { map.set(key, map.get(key) + 1); return; }
    if (map.size >= limit) {
      for (const [k, v] of map) if (v === 1) map.delete(k);
      if (map.size >= limit) {
        let min = Infinity;
        for (const v of map.values()) if (v < min) min = v;
        for (const [k, v] of map) if (v <= min) map.delete(k);
      }
    }
    map.set(key, 1);
  }
  const stopWords = new Set('a about after all also am an and any are as at be because been before being but by can could did do does doing for from had has have he her here hers him his how i if in into is it its just like me more most my no not now of off on once only or other our out over own same she should so some such than that the their them then there these they this those through to too under until up very was we were what when where which while who why will with would you your'.split(' '));
  const hinglishStopWords = new Set('toh tho hai hain haii ho hu hun h ha haa haan han tha thi nahi nahin nhi ni nai na naa nahiin bhi bhee kya kyaa kyu kyun kyon ki ka ke ko se par pe aur ya ye yeh wo woh vo mai mein main mere meri mera mujhe muje mujko mujhko hum ham humko tum tu tere teri tera tujhe tujhko apna apne apni kuch koi koyi isko usko iska uska inka unka isme usme ab tab jab jo agar magar lekin bas fir phir ek sab wala wali wale tak liye gaya gayi gaye raha rahi rahe kar karo kare karke karna kr krna rha rhi rhe नहीं भी क्या कि का के की को से पर और या ये यह वो वह है हैं था थी थे मैं में तुम हम जो तो'.split(' '));
  const wordPattern = /[\p{L}\p{M}\p{N}]+(?:['’-][\p{L}\p{M}\p{N}]+)*/gu;
  const nonAscii = /[^\x00-\x7f]/;
  function* wordTokens(text) {
    const normalized = nonAscii.test(text) ? text.normalize('NFKC') : text;
    for (const [token] of normalized.toLowerCase().matchAll(wordPattern)) {
      if (token.length <= 24 && /\p{L}/u.test(token)) yield token.replaceAll('’', "'");
    }
  }
  const isFiller = word => stopWords.has(word) || hinglishStopWords.has(word) || !/^(?:[^\p{L}]*\p{L}){3}/u.test(word);
  // Instagram writes these notices into DM content for media and interactions. They are not words anyone typed.
  const stubMedia = /^(?:you\s+)?(?:sent|shared)(?:\s+(?:me\s+)?(?:an?|the|\d+))?\s+(?:attachment|photo|video|audio|reel|post|story|link|gif|voice\s+(?:message|note)|live\s+video|profile|sticker|contact|location|file|document)s?\b/i;
  const stubInteraction = /^(?:you\s+)?(?:liked|reacted(?:\s+.*?)?\s+to)\s+(?:a|an|the|your)\s+(?:message|image|photo|video|reel|post|story)s?\b|^(?:you\s+)?unsent\s+(?:a\s+)?message\b|^(?:this\s+)?message\s+(?:was\s+|has\s+been\s+)?(?:deleted|removed|unsent)\b|^(?:you\s+)?(?:removed|deleted)\s+(?:a\s+)?message\b|^message\s+sent\b/i;
  const isStubText = text => stubMedia.test(text) || stubInteraction.test(text);
  function wordsIn(text, hasLink = true) {
    return wordTokens(hasLink ? text.replace(/(?:https?:\/\/|www\.)\S+/gi, ' ') : text);
  }
  const most = map => {
    let best = null;
    for (const [key, count] of map) if (!best || count > best.count || (count === best.count && key < best.key)) best = { key, count };
    return best;
  };
  const pad2 = value => String(value).padStart(2, '0');
  const calendarDayOf = date => Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY_MS;
  const dayString = day => {
    const date = new Date(day * DAY_MS);
    return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`;
  };
  const formatDayEntry = entry => entry ? { key: dayString(entry.key), count: entry.count } : null;
  const localMidnight = day => {
    const date = new Date(day * DAY_MS);
    return new Date(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()).getTime();
  };
  const topN = (map, n) => [...map]
    .map(([key, count]) => ({ key, count }))
    .sort((a, b) => b.count - a.count || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .slice(0, n);
  const dateOf = ms => Number.isSafeInteger(ms) && ms >= Date.UTC(2004, 0, 1) && ms <= 8640000000000000 ? new Date(ms) : null;
  const yieldToPage = () => new Promise(resolve => setTimeout(resolve, 0));
  const now = () => typeof performance === 'object' ? performance.now() : Date.now();
  function makeYielder() {
    let last = now();
    return async signal => {
      if (now() - last < 16) return;
      await yieldToPage();
      checkAbort(signal);
      last = now();
    };
  }
  const CHAT_GAP_MS = 6 * 60 * 60 * 1000;
  const DAY_MS = 86400000;
  const ACTIVITY_GAP_MS = 5 * 60 * 1000;
  const bins = (map, size) => Array.from({ length: size }, (_, i) => map.get(i) ?? 0);

  function activityTime(times) {
    times.sort((a, b) => a - b);
    let total = 0;
    for (let i = 1; i < times.length; i++) {
      const gap = times[i] - times[i - 1];
      if (gap <= ACTIVITY_GAP_MS) total += gap;
    }
    return total;
  }

  function messagingTime(times, threads) {
    const order = Array.from(times.keys()).sort((a, b) => times[a] - times[b]);
    const sortedTimes = [];
    const chatTimes = new Map();
    let total = 0, attributed = 0, previousTime, previousThread;
    for (let i = 0; i < order.length;) {
      const first = order[i++];
      const time = times[first];
      let thread = threads[first];
      sortedTimes.push(time);
      // Simultaneous sends in different chats cannot identify which chat was open.
      while (i < order.length && times[order[i]] === time) {
        if (threads[order[i++]] !== thread) thread = null;
      }
      const gap = time - previousTime;
      if (gap <= ACTIVITY_GAP_MS) {
        total += gap;
        if (thread && thread === previousThread) {
          chatTimes.set(thread, (chatTimes.get(thread) ?? 0) + gap);
          attributed += gap;
        }
      }
      previousTime = time;
      previousThread = thread;
    }
    return { sortedTimes, total, attributed, chatTimes };
  }

  function quietChat({ times, timeThreads, days }, threadMeta, self) {
    const windowDays = 60;
    if (days.size < 8) return null;
    const bounds = [...days.keys()].sort((a, b) => a - b);
    const end = bounds.at(-1);
    const since = end - 2 * windowDays + 1;
    if (bounds[0] > since) return null;
    const midpoint = since + windowDays;
    const startTime = localMidnight(since);
    const midTime = localMidnight(midpoint);
    const recentDays = new Set();
    const candidates = new Map();
    let recentSends = 0;
    for (let i = 0; i < times.length; i++) {
      const thread = timeThreads[i], time = times[i];
      if (!thread || time < startTime) continue;
      const recent = time >= midTime;
      if (recent) {
        recentSends++;
        if (recentDays.size < 5) recentDays.add(calendarDayOf(new Date(time)));
      }
      const meta = threadMeta.get(thread);
       if (meta?.size !== 2 || meta.broadcast || meta.names.length !== 2 || meta.names[0] === meta.names[1] || !meta.names.includes(self)) continue;
      if (!candidates.has(thread)) candidates.set(thread, { thread, earlier: 0, recent: 0, days: new Set() });
      const item = candidates.get(thread);
      if (recent) item.recent++;
      else {
        item.earlier++;
        if (item.days.size < 3) item.days.add(calendarDayOf(new Date(time)));
      }
    }
    if (recentDays.size < 5) return null;
    const match = [...candidates.values()]
       .filter(item => item.days.size >= 3 && item.earlier >= 50 && item.recent * 3 <= item.earlier && recentSends - item.recent >= 10)
      .sort((a, b) => (b.earlier - b.recent) - (a.earlier - a.recent) || a.thread.localeCompare(b.thread))[0];
    return match ? { thread: match.thread, earlier: match.earlier, recent: match.recent, since, midpoint, end } : null;
  }

  function combinedActivityTime(messages, likes, total) {
    const span = (a, b) => Number.isFinite(b - a) && b - a <= ACTIVITY_GAP_MS ? b - a : 0;
    let previous = -Infinity, j = 0;
    for (const time of messages) {
      while (j < likes.length && likes[j] <= time) j++;
      const left = Math.max(likes[j - 1] ?? -Infinity, previous);
      const right = likes[j] ?? Infinity;
      total += span(left, time) + span(time, right) - span(left, right);
      previous = time;
    }
    return total;
  }

  const igMediaUrl = /^(https?):\/\/(?:(?:www|m)\.)?instagram\.com\/(?:([a-z0-9._]+)\/)?(p|reels?|tv)\/([a-z0-9_-]+)\/?(?:[?#].*)?$/i;
  function instagramMedia(href) {
    if (typeof href !== 'string') return null;
    const match = igMediaUrl.exec(href);
    if (!match) return null;
    const kind = match[3].toLowerCase().replace(/^reels$/, 'reel');
    return { kind, href: `https://www.instagram.com/${kind}/${match[4]}/` };
  }

  function likedReel(href) {
    return instagramMedia(href)?.kind === 'reel';
  }

  function recordedRows(data, kind) {
    if (Array.isArray(data)) return data;
    for (const key of recordedKeys[kind]) if (Array.isArray(data?.[key])) return data[key];
    return [];
  }

  function hasReelPermalink(row) {
    const hasLink = field => likedReel(field?.href) || likedReel(field?.url) || likedReel(field?.value);
    return hasLink(row) || Object.values(row?.string_map_data ?? {}).some(hasLink)
      || (Array.isArray(row?.string_list_data) && row.string_list_data.some(hasLink));
  }

  function recordedDate(row) {
    const entries = Array.isArray(row?.string_list_data) ? row.string_list_data : [];
    const seconds = row?.timestamp ?? row?.string_map_data?.Time?.timestamp ?? row?.string_map_data?.Timestamp?.timestamp
      ?? entries.find(item => Number.isSafeInteger(item?.timestamp))?.timestamp;
    return dateOf(Number.isSafeInteger(seconds) ? seconds * 1000 : null);
  }

  function longestStreak(days) {
    let best = null, start, previous;
    for (const day of days.sort((a, b) => a - b)) {
      if (day !== previous + 1) start = day;
      const length = day - start + 1;
      if (!best || length > best.length) best = { start, end: day, length };
      previous = day;
    }
    return best;
  }

  function streakRecipient(streak, { times, timeThreads }, sender, threadMeta, conversationNames) {
    if (!streak || streak.length < 30) return null;
    const start = localMidnight(streak.start), end = localMidnight(streak.end + 1);
    const chats = new Map();
    for (let i = 0; i < times.length; i++) {
      const time = times[i], thread = timeThreads[i];
      if (!thread || time < start || time >= end) continue;
      let chat = chats.get(thread);
      if (!chat) {
        const meta = threadMeta.get(thread);
        const others = meta?.size === 2 ? [...new Set(meta.names.filter(person => person !== sender))] : [];
        const isPerson = others.length === 1;
        const name = isPerson ? others[0] : conversationNames.get(thread);
        if (!name) continue;
        chats.set(thread, chat = { name, isPerson, days: new Set(), messages: 0 });
      }
      chat.days.add(calendarDayOf(new Date(time)));
      chat.messages++;
    }
    const top = [...chats.values()].sort((a, b) => b.days.size - a.days.size || b.messages - a.messages || a.name.localeCompare(b.name))[0];
    return top ? { name: top.name, isPerson: top.isPerson, days: top.days.size } : null;
  }

  function messageLinks(content, sharedLink, links) {
    const hosts = new Set();
    let reel = false;
    const inspect = raw => {
      try {
        const address = new URL(/^www\./i.test(raw) ? `https://${raw}` : raw);
        if (!/^https?:$/.test(address.protocol) || !address.hostname.includes('.') || address.username || address.password) return;
        const host = address.hostname.replace(/^www\./, '').replace(/\.$/, '');
        hosts.add(host);
        if ((host === 'instagram.com' || host === 'm.instagram.com') && /^\/(?:reel|reels)\/[a-z0-9_-]+(?:\/|$)/i.test(address.pathname)) reel = true;
      } catch { /* Incomplete or non-web URLs are not counted. */ }
    };
    for (const match of content.matchAll(/(?:https?:\/\/|\bwww\.)[^\s<>"'\u0000-\u001f]+/gi)) inspect(match[0].replace(/[),.;!?\]}]+$/, ''));
    if (typeof sharedLink === 'string') inspect(sharedLink.trim());
    if (!hosts.size) return false;
    links.messages++;
    if (reel) links.reelMessages++;
    for (const host of hosts) {
      if (links.sites.has(host) || links.sites.size < 128) countOne(links.sites, host);
      else links.sitesOmitted = true;
    }
    return true;
  }

  function award(title, rows, key, minimum, ascending = false) {
    const eligible = rows.filter(row => row[key] !== null && row[key] >= minimum);
    if (!eligible.length) return null;
    const value = eligible.reduce((best, row) => ascending ? Math.min(best, row[key]) : Math.max(best, row[key]), eligible[0][key]);
    const winners = eligible.filter(row => row[key] === value).sort((a, b) => a.name.localeCompare(b.name));
    return { title, names: winners.slice(0, 3).map(row => row.name), tied: winners.length, value };
  }

  async function chatTiming({ times, names }, signal) {
    const order = new Array(times.length);
    for (let i = 0; i < times.length; i++) order[i] = i;
    order.sort((a, b) => times[a] - times[b]);
    const years = new Map();
    const chatTimeByYear = new Map();
    const sessionsByYear = new Map();
    const burstsByYear = new Map();
    const ghostsByYear = new Map();
    const maybeYield = makeYielder();
    let previousTime, previousName, nextYield = 16384;
    let yearCache = 0, yearStart = 0, yearEnd = 0;
    let session = null;
    let runName = null, runCount = 0, runYear = null;
    const flushSession = () => {
      if (!session || session.senders.size < 2 || session.count < 4) return;
      const durationMs = session.end - session.start;
      if (durationMs < 60_000) return;
      const best = sessionsByYear.get(session.year);
      if (!best || durationMs > best.durationMs || (durationMs === best.durationMs && session.count > best.count)) {
        sessionsByYear.set(session.year, {
          startMinute: Math.floor(session.start / 60000),
          endMinute: Math.floor(session.end / 60000),
          durationMs,
          count: session.count,
          senders: [...session.senders].map(([name, count]) => ({ name, count }))
            .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
        });
      }
    };
    const flushRun = () => {
      if (!runName || runCount < 1) return;
      if (!burstsByYear.has(runYear)) burstsByYear.set(runYear, new Map());
      const bySender = burstsByYear.get(runYear);
      let entry = bySender.get(runName);
      if (!entry) bySender.set(runName, entry = { maxBurst: 0, doubleTexts: 0 });
      if (runCount > entry.maxBurst) entry.maxBurst = runCount;
      if (runCount >= 2) entry.doubleTexts++;
    };
    for (let i = 0; i < order.length;) {
      const time = times[order[i]];
      const batchStart = i;
      let name = names[order[i++]];
      // Different senders at the same timestamp have no reliable order.
      while (i < order.length && times[order[i]] === time) {
        if (names[order[i++]] !== name) name = undefined;
      }
      const batchSize = i - batchStart;
      const gap = time - previousTime;
      let year = yearCache;
      if (time < yearStart || time >= yearEnd) {
        year = new Date(time).getFullYear();
        yearCache = year;
        yearStart = new Date(year, 0, 1).getTime();
        yearEnd = new Date(year + 1, 0, 1).getTime();
      }
      if (previousTime !== undefined && gap <= ACTIVITY_GAP_MS) {
        chatTimeByYear.set(year, (chatTimeByYear.get(year) ?? 0) + gap);
      }
      if (session && previousTime !== undefined && gap <= ACTIVITY_GAP_MS && year === session.year) {
        session.end = time;
        session.count += batchSize;
      } else {
        flushSession();
        session = { year, start: time, end: time, count: batchSize, senders: new Map() };
      }
      for (let k = batchStart; k < i; k++) {
        const sender = names[order[k]];
        if (sender) countOne(session.senders, sender);
      }
      if (name === undefined) {
        flushRun();
        runName = null;
        runCount = 0;
        runYear = null;
      } else if (name === runName && year === runYear) {
        runCount += batchSize;
      } else {
        flushRun();
        runName = name;
        runCount = batchSize;
        runYear = year;
      }
      const start = previousTime === undefined || gap >= CHAT_GAP_MS;
      if (name !== undefined && (start || (previousName !== undefined && previousName !== name))) {
        if (!years.has(year)) years.set(year, new Map());
        const senders = years.get(year);
        if (!senders.has(name)) senders.set(name, { starts: 0, delays: [] });
        const stats = senders.get(name);
        if (start) stats.starts++;
        else stats.delays.push(gap);
        if (previousName !== undefined && previousName !== name && gap >= CHAT_GAP_MS) {
          if (!ghostsByYear.has(year)) ghostsByYear.set(year, new Map());
          countOne(ghostsByYear.get(year), name);
        }
      }
      previousTime = time;
      previousName = name;
      if (i >= nextYield) { await maybeYield(signal); nextYield = i + 16384; }
    }
    flushSession();
    flushRun();
    for (const senders of years.values()) {
      for (const stats of senders.values()) {
        const delays = stats.delays.sort((a, b) => a - b);
        const middle = Math.floor(delays.length / 2);
        stats.replies = delays.length;
        stats.medianMs = !delays.length ? null : delays.length % 2 ? delays[middle] : (delays[middle - 1] + delays[middle]) / 2;
        delete stats.delays;
      }
    }
    return { years, chatTimeByYear, sessionsByYear, burstsByYear, ghostsByYear };
  }

  async function analyze(zip, { signal, onProgress } = {}) {
    if (!zip || !/\.zip$/i.test(zip.name)) fail('Choose the ZIP you downloaded from Instagram.');
    checkAbort(signal);
    const { entries, offset } = await directory(zip);
    const bySender = new Map();
    const conversationNames = new Map();
    const threadMeta = new Map();
    const byChat = new Map();
    const byLikeYear = new Map();
    const recordedByYear = new Map();
    const viewingRanges = new Map();
    const profileNames = new Set();
    const senderNames = new Map();
    const senderNameOf = raw => {
      if (typeof raw !== 'string') return '';
      let cached = senderNames.get(raw);
      if (cached === undefined) senderNames.set(raw, cached = nameOf(raw));
      return cached;
    };
    const maybeYield = makeYielder();
    let rows = 0;
    let skipped = 0;
    const countRow = () => { if (++rows > MAX_ROWS) tooMuchData(); };

    for (const [i, entry] of entries.entries()) {
      if (entry.kind === 'likes') {
        const scan = await scanLikes(zip, entry, offset, signal, (seconds, account, href) => {
          countRow();
          const date = dateOf(Number.isSafeInteger(seconds) ? seconds * 1000 : null);
          if (!date) { skipped++; return; }
          const year = date.getFullYear();
          if (!byLikeYear.has(year)) byLikeYear.set(year, { total: 0, months: new Map(), days: new Map(), times: [], accounts: new Map(), reelLikes: 0, recentPosts: [] });
          const bucket = byLikeYear.get(year);
          bucket.total++;
          bucket.times.push(date.getTime());
          if (account) countOne(bucket.accounts, account);
          const media = instagramMedia(href);
          if (media) {
            if (media.kind === 'reel') bucket.reelLikes++;
            const time = date.getTime();
            if (bucket.recentPosts.length < 3 || time >= bucket.recentPosts[2].time) {
              const previous = bucket.recentPosts.findIndex(post => post.href === media.href);
              if (previous < 0 || time > bucket.recentPosts[previous].time) {
                if (previous >= 0) bucket.recentPosts.splice(previous, 1);
                bucket.recentPosts.push({ ...media, time });
                bucket.recentPosts.sort((a, b) => b.time - a.time || a.href.localeCompare(b.href));
                if (bucket.recentPosts.length > 3) bucket.recentPosts.pop();
              }
            }
          }
          countOne(bucket.months, date.getMonth());
          countOne(bucket.days, calendarDayOf(date));
        });
        if (!scan.found && !scan.marker) fail('One of the activity files contains invalid JSON. Download a fresh JSON export from Instagram.');
      } else {
      const data = await readJSON(zip, entry, offset, signal);
      if (entry.kind === 'dm') {
        if (!Array.isArray(data?.messages)) fail('A message file uses an unrecognized format. Request a fresh JSON export with Messages included.');
        const thread = entry.path.slice(0, entry.path.lastIndexOf('/'));
        const broadcast = /(?:^|\/)messages\/broadcast\//.test(thread);
        const threadName = nameOf(data.title);
        if (threadName && !conversationNames.has(thread)) conversationNames.set(thread, threadName);
        if (Array.isArray(data.participants) && !threadMeta.has(thread)) {
          threadMeta.set(thread, {
            size: data.participants.length, broadcast,
            names: data.participants.slice(0, 128).map(participant => nameOf(participant?.name)).filter(Boolean)
          });
        }
        let chat = byChat.get(thread);
        for (const row of data.messages) {
          countRow();
          if (rows % 2048 === 0) await maybeYield(signal);
          if (row?.is_unsent || row?.call_duration != null || (typeof row?.type === 'string' && /^(call|subscribe|unsubscribe|system)$/i.test(row.type))) continue;
          const name = senderNameOf(row?.sender_name);
          const date = dateOf(row?.timestamp_ms);
          if (!name || !date) { skipped++; continue; }
          if (broadcast) continue;
          const year = date.getFullYear();
          if (!bySender.has(name)) {
            if (bySender.size >= 10000) tooMuchData();
            bySender.set(name, new Map());
          }
          const years = bySender.get(name);
          if (!years.has(year)) years.set(year, {
            total: 0, threads: new Map(), threadDays: new Map(), hours: new Map(), emoji: new Map(), months: new Map(), days: new Map(),
            times: [], timeThreads: [], reels: new Map(), texts: 0, words: 0, longest: 0,
             first: null, last: null, photos: 0, videos: 0, audio: 0, wordCounts: new Map(), fillerCounts: new Map()
          });
          const bucket = years.get(year);
          const time = date.getTime();
          const photoCount = Array.isArray(row.photos) ? row.photos.length : 0;
          const videoCount = Array.isArray(row.videos) ? row.videos.length : 0;
          const audioCount = Array.isArray(row.audio_files) ? row.audio_files.length : 0;
          bucket.total++;
          bucket.times.push(time);
          bucket.timeThreads.push(thread);
          if (!bucket.first || time < bucket.first.time) bucket.first = { time, thread };
          if (!bucket.last || time > bucket.last.time) bucket.last = { time, thread };
          bucket.photos += photoCount;
          bucket.videos += videoCount;
          bucket.audio += audioCount;
          countOne(bucket.threads, thread);
          const hour = date.getHours(), month = date.getMonth(), day = calendarDayOf(date);
          let sentDays = bucket.threadDays.get(thread);
          if (!sentDays) bucket.threadDays.set(thread, sentDays = new Set());
          sentDays.add(day);
          countOne(bucket.hours, hour);
          countOne(bucket.months, month);
          countOne(bucket.days, day);
          const content = typeof row.content === 'string' ? decodeMeta(row.content).trim() : '';
          const stub = content ? isStubText(content) : false;
          if (!chat) byChat.set(thread, chat = { years: new Map(), times: [], names: [] });
          chat.times.push(time);
          chat.names.push(name);
          let activity = chat.years.get(year);
          if (!activity) chat.years.set(year, activity = { messages: 0, months: new Map(), hours: new Map(), senders: new Map(), days: new Map(), dayTotals: new Map(), emoji: new Map(), lateNight: new Map(), links: null, reels: new Map(), first: Infinity, firstMessage: null, lastMessage: null, signatureWords: new Map(), photos: 0, videos: 0, audio: 0, mediaBySender: new Map(), laughsBySender: new Map(), reactionsBySender: new Map(), reactionEmojis: new Map(), wordTotals: new Map(), textCounts: new Map() });
          activity.first = Math.min(activity.first, time);
          if (!activity.firstMessage || time < activity.firstMessage.time) activity.firstMessage = { time, name };
          if (!activity.lastMessage || time > activity.lastMessage.time) activity.lastMessage = { time, name };
          activity.messages++;
          if (content && !stub && laughPattern.test(content)) countOne(activity.laughsBySender, name);
          if (Array.isArray(row.reactions)) {
            for (const r of row.reactions) {
              const actor = senderNameOf(r?.actor);
              if (actor) countOne(activity.reactionsBySender, actor);
              const react = typeof r?.reaction === 'string' ? decodeMeta(r.reaction).trim() : '';
              if (react) countOne(activity.reactionEmojis, react);
            }
          }
          activity.photos += photoCount;
          activity.videos += videoCount;
          activity.audio += audioCount;
          if (photoCount || videoCount || audioCount) {
            let senderMedia = activity.mediaBySender.get(name);
            if (!senderMedia) activity.mediaBySender.set(name, senderMedia = { photos: 0, videos: 0, audio: 0 });
            senderMedia.photos += photoCount;
            senderMedia.videos += videoCount;
            senderMedia.audio += audioCount;
          }
          countOne(activity.months, month);
          countOne(activity.hours, hour);
          countOne(activity.senders, name);
          countOne(activity.dayTotals, day);
          if (!activity.days.has(day)) activity.days.set(day, name);
          else if (activity.days.get(day) !== name) activity.days.set(day, null);
          if (hour >= 22 || hour < 4) countOne(activity.lateNight, name);
          const hasLink = linkPattern.test(content);
          if (hasLink || typeof row.share?.link === 'string') {
            activity.links ??= { messages: 0, reelMessages: 0, sites: new Map(), senders: new Map() };
            const previousReels = activity.links.reelMessages;
            if (messageLinks(content, row.share?.link, activity.links)) countOne(activity.links.senders, name);
            if (activity.links.reelMessages > previousReels) {
              countOne(bucket.reels, thread);
              countOne(activity.reels, name);
            }
          }
          const chatEmoji = activity.emoji;
           if (content && !stub) {
            const wordCount = countWords(content);
            bucket.texts++;
            bucket.words += wordCount;
            if (content.length > bucket.longest) bucket.longest = content.length;
            activity.wordTotals.set(name, (activity.wordTotals.get(name) ?? 0) + wordCount);
            countOne(activity.textCounts, name);
             const directActivity = threadMeta.get(thread)?.size === 2 ? activity : null;
             let signature = directActivity?.signatureWords.get(name);
             if (directActivity && !signature && directActivity.signatureWords.size < 2) {
               signature = new Map();
               directActivity.signatureWords.set(name, signature);
             }
             for (const word of wordsIn(content, hasLink)) {
               const filler = isFiller(word);
               const words = filler ? bucket.fillerCounts : bucket.wordCounts;
               countBounded(words, word, filler ? 1024 : 5000);
               if (signature && !stopWords.has(word) && twoLettersPattern.test(word)) {
                 countBounded(signature, word, 2000);
               }
            }
          }
          if (segmenter && !stub && emojiPattern.test(content)) {
            if (chatEmoji && !chatEmoji.has(name)) chatEmoji.set(name, new Map());
            for (const { segment } of segmenter.segment(content)) {
              if (emojiPattern.test(segment)) {
                countOne(bucket.emoji, segment);
                if (chatEmoji) countOne(chatEmoji.get(name), segment);
              }
            }
          }
        }
       } else if (entry.kind === 'recorded') {
         for (const row of recordedRows(data, entry.recorded)) {
           countRow();
           if (rows % 2048 === 0) await maybeYield(signal);
           const date = recordedDate(row);
           if (!date) { skipped++; continue; }
           const year = date.getFullYear();
           if (!recordedByYear.has(year)) recordedByYear.set(year, new Map());
           const kind = entry.recorded === 'videos_watched' && hasReelPermalink(row) ? 'reels_from_videos' : entry.recorded;
           countOne(recordedByYear.get(year), kind);
           if (kind !== 'post_comments') {
             if (!viewingRanges.has(year)) viewingRanges.set(year, new Map());
             const byKind = viewingRanges.get(year);
             const time = date.getTime();
             const range = byKind.get(kind);
             if (range) {
               range.first = Math.min(range.first, time);
               range.last = Math.max(range.last, time);
             } else byKind.set(kind, { first: time, last: time });
           }
         }
       } else if (Array.isArray(data?.profile_user)) {
        for (const profile of data.profile_user) {
          for (const key of ['Name', 'Username']) {
            const name = nameOf(profile?.string_map_data?.[key]?.value);
            if (name) profileNames.add(name.toLowerCase());
          }
        }
      }
      }
      checkAbort(signal);
      onProgress?.(i + 1, entries.length);
    }

    if (!bySender.size && !byLikeYear.size && !recordedByYear.size) fail('This export has no dated activity. Try a wider date range or include more activity.');
    for (const bucket of byLikeYear.values()) bucket.activityMs = activityTime(bucket.times);
    // Keep aggregate figures and labels only; no ZIP paths or message bodies reach the picker.
    const senders = [...bySender].map(([name, years]) => ({ name, years: Object.fromEntries([...years].map(([year, stats]) => {
      const threads = topN(stats.threads, 5);
      const lead = threads[0];
      const time = messagingTime(stats.times, stats.timeThreads);
      let topTimeChat = null;
      for (const [path, timeMs] of time.chatTimes) {
        const meta = threadMeta.get(path);
        if (!meta || meta.broadcast || !timeMs) continue;
        const chatName = conversationNames.get(path) || '';
        const place = meta.size >= 3 ? 'group' : 'chat';
        if (!topTimeChat || timeMs > topTimeChat.timeMs || (timeMs === topTimeChat.timeMs && chatName.localeCompare(topTimeChat.name) < 0)) {
          topTimeChat = { name: chatName, place, timeMs };
        }
      }
      const likes = byLikeYear.get(Number(year));
       const quiet = quietChat(stats, threadMeta, name);
       const quietName = quiet && threadMeta.get(quiet.thread).names.find(person => person !== name);
      const streak = longestStreak([...stats.days.keys()]);
      const rankedChats = keep => topN(new Map([...stats.threads].filter(([path]) => {
        const meta = threadMeta.get(path);
        return meta && !meta.broadcast && keep(meta.size);
      })), 5).map(item => {
        const timeMs = time.chatTimes.get(item.key);
        return { name: conversationNames.get(item.key) || '', count: item.count, ...(timeMs ? { timeMs } : {}) };
      });
       const consistentChats = [...stats.threads].map(([path, messages]) => {
        const meta = threadMeta.get(path);
        const days = stats.threadDays.get(path);
        if (!meta || meta.broadcast || !days?.size || !conversationNames.get(path)) return null;
        const activeDaysByMonth = Array(12).fill(0);
        for (const day of days) activeDaysByMonth[new Date(day * DAY_MS).getUTCMonth()]++;
        const activeMonthKeys = [];
        for (let m = 0; m < 12; m++) if (activeDaysByMonth[m]) activeMonthKeys.push(m);
        return {
          name: conversationNames.get(path), messages, activeDays: days.size,
          activeMonths: activeMonthKeys.length, activeMonthKeys, activeDaysByMonth,
          kind: meta.size === 2 ? 'direct' : meta.size > 2 ? 'group' : 'chat'
        };
      }).filter(Boolean).sort((a, b) => b.activeDays - a.activeDays || b.messages - a.messages || a.name.localeCompare(b.name)).slice(0, 5);
      const bookmark = row => row ? { time: row.time, name: conversationNames.get(row.thread) || '' } : null;
      const yearNumber = Number(year);
      const daysInYear = new Date(Date.UTC(yearNumber + 1, 0, 1)) - new Date(Date.UTC(yearNumber, 0, 1)) === 366 * DAY_MS ? 366 : 365;
      const firstDayOfYear = Date.UTC(yearNumber, 0, 1) / DAY_MS;
      const dailyActivity = Array(daysInYear).fill(0);
      for (const [day, total] of stats.days) {
        const offset = day - firstDayOfYear;
        if (offset >= 0 && offset < daysInYear) dailyActivity[offset] = total;
      }
       const streakMessages = streak ? dailyActivity.slice(streak.start - firstDayOfYear, streak.end - firstDayOfYear + 1)
         .reduce((total, messages) => total + messages, 0) : 0;
       const topWords = topN(stats.wordCounts, 5);
       const topFiller = topN(stats.fillerCounts, 5);
       return [year, {
        messages: stats.total,
        conversation: { name: conversationNames.get(lead.key) || '', count: lead.count },
        conversations: threads.map(item => ({ name: conversationNames.get(item.key) || '', count: item.count })),
        dmConversations: rankedChats(size => size === 2),
        groupConversations: rankedChats(size => size >= 3),
        conversationCount: stats.threads.size,
         hour: most(stats.hours),
         hourCounts: bins(stats.hours, 24),
         activityMs: likes ? combinedActivityTime(time.sortedTimes, likes.times, likes.activityMs) : time.total,
         messagingTimeMs: time.attributed,
         topTimeChat,
         reconnect: quietName ? { name: quietName, earlier: quiet.earlier, recent: quiet.recent, since: quiet.since, midpoint: quiet.midpoint, end: quiet.end } : null,
         streak,
         streakMessages,
         streakRecipient: streakRecipient(streak, stats, name, threadMeta, conversationNames),
         reelChats: topN(stats.reels, 4).map(item => ({ name: conversationNames.get(item.key) || '', count: item.count })),
         reels: [...stats.reels.values()].reduce((sum, amount) => sum + amount, 0),
        emoji: most(stats.emoji),
        emojis: topN(stats.emoji, 5),
        lateNight: [...stats.hours].reduce((sum, [hour, total]) => hour >= 22 || hour <= 3 ? sum + total : sum, 0),
        busiestDay: formatDayEntry(most(stats.days)),
        busiestDays: topN(stats.days, 2).map(formatDayEntry),
        busiestMonth: most(stats.months),
        activeDays: stats.days.size,
        activeMonths: stats.months.size,
        dailyActivity,
        first: bookmark(stats.first),
        last: bookmark(stats.last),
        photos: stats.photos,
        videos: stats.videos,
        audio: stats.audio,
         topWords: topWords.map(({ key, count }) => ({ word: key, count })),
         wordsWithFiller: topN([...topWords, ...topFiller].map(({ key, count }) => [key, count]), 5)
           .map(({ key, count }) => ({ word: key, count })),
        consistentChats,
        avgWords: stats.texts ? Math.round(stats.words / stats.texts * 10) / 10 : 0,
        longest: stats.longest
      }];
    })) })).sort((a, b) => a.name.localeCompare(b.name));
    const matches = senders.filter(sender => profileNames.has(sender.name.toLowerCase()));
    const chats = [];
    for (const [thread, activity] of byChat) {
      checkAbort(signal);
      const { years: timing, chatTimeByYear, sessionsByYear, burstsByYear, ghostsByYear } = await chatTiming(activity, signal);
      activity.times = activity.names = null;
      const meta = threadMeta.get(thread);
      const participants = meta?.size;
      const names = new Set(meta?.names);
      let messages = 0;
      const years = Object.fromEntries([...activity.years].map(([year, bucket]) => {
        messages += bucket.messages;
        for (const name of bucket.senders.keys()) names.add(name);
        const yearTiming = timing.get(year);
        const members = [...bucket.senders.keys()].map(name => ({ name, ...(yearTiming?.get(name) ?? { starts: 0, replies: 0, medianMs: null }) }));
        const overallEmoji = new Map();
        for (const usage of bucket.emoji.values()) for (const [emoji, amount] of usage) overallEmoji.set(emoji, (overallEmoji.get(emoji) ?? 0) + amount);
        const topEmojis = topN(overallEmoji, 5).map(({ key, count }) => {
          const senders = [...bucket.emoji]
            .map(([name, usage]) => ({ name, count: usage.get(key) ?? 0 }))
            .filter(sender => sender.count)
            .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
          return { key, count, senders: senders.slice(0, 3), senderCount: senders.length };
        });
         const daily = [...bucket.dayTotals].sort((a, b) => a[0] - b[0]);
         let longestQuiet = null;
         for (let i = 1; i < daily.length; i++) {
           const start = daily[i - 1][0] + 1, end = daily[i][0] - 1;
           const length = end - start + 1;
           if (length > 0 && length >= (longestQuiet?.length ?? 0)) longestQuiet = { start, end, length };
         }
        const calendar = {
          days: daily.map(([day, count]) => ({ day, count })),
          max: daily.reduce((max, [, count]) => Math.max(max, count), 0),
          activeDays: daily.length
        };
        const direct = participants === 2 && members.length === 2;
        const group = participants > 2 && members.length > 1;
        const shared = new Map();
        if (direct && bucket.emoji.size === 2) {
          const [first, second] = bucket.emoji.values();
          for (const [emoji, amount] of first) if (second.has(emoji)) shared.set(emoji, amount + second.get(emoji));
        }
        const awards = [];
        if (group) {
          const starter = members.reduce((sum, sender) => sum + sender.starts, 0) >= 2 && award('The Starter', members, 'starts', 1);
          const fast = members.filter(sender => sender.replies >= 5);
          const quick = fast.length >= 2 && award('Quick Draw', fast, 'medianMs', 0, true);
          const night = award('Night Owl', members.map(row => ({ ...row, late: bucket.lateNight.get(row.name) ?? 0 })), 'late', 1);
          awards.push(...[starter, quick, night].filter(Boolean));
        }
        const links = bucket.links;
        return [year, {
          messages: bucket.messages,
          chatTimeMs: chatTimeByYear.get(year) ?? 0,
          media: { photos: bucket.photos, videos: bucket.videos, audio: bucket.audio },
          mediaBySender: [...bucket.mediaBySender].map(([name, m]) => ({ name, ...m })).sort((a, b) => (b.photos + b.videos + b.audio) - (a.photos + a.videos + a.audio) || a.name.localeCompare(b.name)),
          laughsBySender: topN(bucket.laughsBySender, 5).map(({ key, count }) => ({ name: key, count })),
          reactionsBySender: topN(bucket.reactionsBySender, 5).map(({ key, count }) => ({ name: key, count })),
          topReaction: most(bucket.reactionEmojis),
          firstMessage: bucket.firstMessage ? { minute: Math.floor(bucket.firstMessage.time / 60000), name: bucket.firstMessage.name } : null,
          lastMessage: bucket.lastMessage ? { minute: Math.floor(bucket.lastMessage.time / 60000), name: bucket.lastMessage.name } : null,
          longestSession: sessionsByYear.get(year) ?? null,
          doubleText: [...(burstsByYear.get(year) ?? [])].map(([name, b]) => ({ name, maxBurst: b.maxBurst, doubleTexts: b.doubleTexts })).sort((a, b) => b.maxBurst - a.maxBurst || b.doubleTexts - a.doubleTexts || a.name.localeCompare(b.name)),
          ghostsBySender: [...(ghostsByYear.get(year) ?? [])].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
          lateNight: [...bucket.lateNight.values()].reduce((sum, n) => sum + n, 0),
          avgWords: [...bucket.textCounts].map(([name, c]) => ({ name, avg: Math.round(bucket.wordTotals.get(name) / c * 10) / 10 })),
         busiestMonth: most(bucket.months),
          monthCounts: bins(bucket.months, 12),
          firstMessageMinute: Math.floor(bucket.first / 60000),
          afterMidnight: [0, 1, 2, 3].reduce((total, hour) => total + (bucket.hours.get(hour) ?? 0), 0),
          busiestDay: daily.reduce((best, [day, count]) => count > (best?.count ?? 0) ? { day, count } : best, null),
          longestQuiet,
          signatureWords: [...bucket.signatureWords].map(([name, words]) => ({ name, word: most(words) })).filter(item => item.word?.count > 1),
          reelsBySender: topN(bucket.reels, 5).map(({ key, count }) => ({ name: key, count })),
          busiestHour: most(bucket.hours),
          activeMonths: bucket.months.size,
          senders: topN(bucket.senders, 5).map(({ key, count }) => ({ name: key, count })),
          senderCount: bucket.senders.size,
          timing: members,
          streak: longestStreak([...bucket.days.keys()]),
          mutualStreak: direct ? longestStreak([...bucket.days].filter(([, sender]) => sender === null).map(([day]) => day)) : null,
          calendar,
          emojiSignatures: { favorite: most(overallEmoji), shared: most(shared), emojis: topEmojis, senderCount: bucket.emoji.size },
          awards,
          links: links?.messages ? {
            messages: links.messages, reelMessages: links.reelMessages,
            sites: links.sitesOmitted ? [] : topN(links.sites, 3),
            senders: topN(links.senders, 5).map(({ key, count }) => ({ name: key, count })),
            senderCount: links.senders.size
          } : null
        }];
      }));
      const kind = participants === 2 ? 'Direct chat' : participants > 2 ? 'Group chat' : 'Conversation';
      const namesByRelevance = [...names].sort((a, b) => Number(profileNames.has(a.toLowerCase())) - Number(profileNames.has(b.toLowerCase())) || a.localeCompare(b));
      const title = conversationNames.get(thread) || namesByRelevance.slice(0, 2).join(' & ') || 'Untitled chat';
      chats.push({ id: chats.length, title, kind, names: namesByRelevance, messages, years });
    }
    chats.sort((a, b) => b.messages - a.messages || a.title.localeCompare(b.title) || a.id - b.id);
    const likes = Object.fromEntries([...byLikeYear].map(([year, bucket]) => [year, {
      count: bucket.total,
      month: most(bucket.months),
      months: topN(bucket.months, 2),
      busiestDay: formatDayEntry(most(bucket.days)),
      activeDays: bucket.days.size,
      activityMs: bucket.activityMs,
      monthCounts: bins(bucket.months, 12),
      accounts: topN(bucket.accounts, 3),
      namedLikes: [...bucket.accounts.values()].reduce((sum, amount) => sum + amount, 0),
      reelLikes: bucket.reelLikes,
      recentPosts: bucket.recentPosts
    }]));
    const recorded = Object.fromEntries([...recordedByYear].map(([year, counts]) => [year, Object.fromEntries(counts)]));
    const viewingDates = Object.fromEntries([...viewingRanges].map(([year, ranges]) => [year, Object.fromEntries(ranges)]));
    return { chats, senders, suggestedSender: matches.length === 1 ? senders.indexOf(matches[0]) : -1, likes, recorded, viewingDates, skipped, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone };
  }

  return { analyze, ImportError, wordTokens };
})();

if (typeof module === 'object' && module.exports) module.exports = InstagramRecap;
