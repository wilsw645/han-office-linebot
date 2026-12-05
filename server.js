'use strict';

require('dotenv').config(); // 本機開發讀 .env；Railway 上直接用環境變數
const express = require('express');
const line = require('@line/bot-sdk');
const { GoogleGenAI } = require('@google/genai');
const fs = require('fs');
const path = require('path');
const { AsyncLocalStorage } = require('async_hooks');

// ---------------------------------------------------------------------------
// 設定
// ---------------------------------------------------------------------------
const {
  LINE_CHANNEL_ACCESS_TOKEN,
  LINE_CHANNEL_SECRET,
  PHOTO_API_URL,   // 例：https://hanoffice.up.railway.app/api/photos
  PHOTO_BASE_URL,  // 例：https://hanoffice.up.railway.app
  GEMINI_API_KEY,
} = process.env;
// 依序嘗試的模型（逗號分隔）。模型下線或太慢時，在 Railway 改 GEMINI_MODEL 變數即可，不用改程式
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite,gemini-3.1-flash-lite,gemini-3.8-flash';
const GEMINI_MODELS = GEMINI_MODEL.split(',').map(m => m.trim()).filter(Boolean);

// 備援：Gemini 全部失敗時改用開源模型（任何 OpenAI 相容 API，預設 Groq 免費方案）
// 設定 FALLBACK_API_KEY 才會啟用；換服務商就改 FALLBACK_API_URL / FALLBACK_MODEL
const FALLBACK_API_KEY = process.env.FALLBACK_API_KEY || '';
const FALLBACK_API_URL = process.env.FALLBACK_API_URL || 'https://api.groq.com/openai/v1/chat/completions';
// Groq 每個模型各有自己的額度（每天 1000 次、每分鐘 8000 tokens），多放幾個就多幾份額度
const FALLBACK_MODELS = (process.env.FALLBACK_MODEL || 'qwen/qwen3.8-27b,openai/gpt-oss-120b,openai/gpt-oss-20b')
  .split(',').map(m => m.trim()).filter(Boolean);
// 照片網站語意搜尋的金鑰（Railway 上參照 hanoffice 的 SEARCH_API_KEY）
const SEARCH_API_KEY = process.env.SEARCH_API_KEY || '';
// 語意相關度門檻：最相關的圖低於這個分數，就不回圖、只回一句話
const MATCH_THRESHOLD = Number(process.env.MATCH_THRESHOLD) || 0.62;
// 回圖時要不要另外配一句院長口吻的話
const CAPTIONS_ENABLED = process.env.BOT_CAPTIONS !== 'off';

for (const [name, value] of Object.entries({
  LINE_CHANNEL_ACCESS_TOKEN, LINE_CHANNEL_SECRET, PHOTO_API_URL, PHOTO_BASE_URL, GEMINI_API_KEY,
})) {
  if (!value) {
    console.error(`Error: ${name} must be set.`);
    process.exit(1);
  }
}
const photoBaseUrl = PHOTO_BASE_URL.replace(/\/+$/, '').replace(/^http:\/\/(?!localhost|127\.)/, 'https://'); // LINE 只接受 https（本機測試除外）

const lineClient = new line.messagingApi.MessagingApiClient({ channelAccessToken: LINE_CHANNEL_ACCESS_TOKEN });
const ai = new GoogleGenAI({ apiKey: GEMINI_API_KEY });

// ---------------------------------------------------------------------------
// 韓國瑜語錄
// ---------------------------------------------------------------------------
const defaultFallbackQuote = '莫忘世上苦人多';
let koreanYuQuotes = [defaultFallbackQuote];
try {
  const parsed = JSON.parse(fs.readFileSync(path.join(__dirname, 'quotes.json'), 'utf8'));
  if (Array.isArray(parsed) && parsed.length > 0) koreanYuQuotes = parsed;
  console.log(`Loaded ${koreanYuQuotes.length} quotes.`);
} catch (err) {
  console.error('Error reading quotes.json:', err.message);
}

/** 每次隨機挑幾句語錄給 AI 當範例（短句優先），讓回答不會每次都同一個調調 */
// 範例只放短句：prompt 越短，免費額度（每分鐘 tokens）撐越多人
function sampleQuotes(n = 8) {
  const short = koreanYuQuotes.filter(q => q.length <= 50);
  return short.map(v => [Math.random(), v]).sort((a, b) => a[0] - b[0]).slice(0, n).map(x => x[1]).join('／');
}

/** AI 全部用完額度時的備案：直接回一句院長真的講過的話 */
function fallbackQuote() {
  const short = koreanYuQuotes.filter(q => q.length <= 40);
  return pickRandom(short.length ? short : koreanYuQuotes);
}

// 韓國瑜說話特色（整理自新聞報導與歷年發言）
// 每次隨機給一個比喻題材，避免 AI 每句都講滷肉飯
const METAPHORS = ['菜市場賣菜', '茶葉蛋', '便利商店', '股票漲跌', '礦泉水', '夜市', '高雄港', '颱風天', '選舉開票',
  '便當', '廟口拜拜', '手搖飲', '計程車', '泡澡的塞子', '下棋', '麻將', '禿頭反光', '血壓計', '月亮', '摩天輪'];

function styleGuide() {
  const ending = Math.random() < 0.3 ? '這句可以用「好不好？」或「對不對？」收尾。' : '這句不要用「好不好？」「對不對？」收尾。';
  return `【院長說話特色】庶民比喻、諧音梗（中立→中壢、AI→BI悲哀、曬黑→抹黑）、自嘲禿頭和血壓、押韻口號、古文後面馬上接白話笑點；現在是立法院長，語氣像打圓場的大家長。這次如果要用比喻，就用「${pickRandom(METAPHORS)}」，不要提滷肉飯。${ending}別用「各位好朋友」開場。`;
}

const pickRandom = (list) => list[Math.floor(Math.random() * list.length)];

// ---------------------------------------------------------------------------
// 工具函式
// ---------------------------------------------------------------------------

/** 從照片網站取得照片（search 為空 = 全部）。失敗時丟出錯誤。 */
async function fetchPhotos(search = '') {
  const url = new URL(PHOTO_API_URL);
  url.searchParams.set('limit', 'all');
  if (search) url.searchParams.set('search', search);
  const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
  if (!res.ok) {
    const err = new Error(`Photo API responded ${res.status}`);
    err.status = res.status;
    throw err;
  }
  const photos = await res.json();
  return Array.isArray(photos) ? photos.filter(p => typeof p.filename === 'string' && p.filename) : [];
}

/** 搜尋失敗時回空陣列（不中斷流程）。 */
async function fetchPhotosSafe(search) {
  try {
    return await fetchPhotos(search);
  } catch (err) {
    console.error(`Photo search failed for "${search}":`, err.message);
    return [];
  }
}

/**
 * 把照片變成 LINE 圖片訊息。
 * 一律走照片網站的 /thumb 轉成 JPEG：LINE 原圖上限 10MB、預覽圖上限 1MB，且不支援 webp。
 */
// HBD 聖歌影片：加好友時自動傳，打「HBD」再傳一次（群組要打「院長 HBD」）；檔案放在照片網站的 /media
const HBD_STATEMENT = `⚠️ HBD 團隊嚴重聲明 ⚠️
HBD 團隊全名叫做 Holy Bald Daniel

意思是神聖禿頭韓國瑜
這是我們韓家軍最正統的組織

然而近年來有人打著 HBD 團隊的名號進行活動
因此本團隊須嚴正駁斥

HBD 團隊秉著韓家軍的精神，散播韓總福音
至今已經努力耕耘多年，感召許多迷途的羔羊

我們相信，跟隨韓總的指引的方向，他的神聖禿頭會照亮我們的道路，為我們帶來光明的未來
現在迷失的人們！回頭是岸！禿頭是光！立刻加入正統 HBD 團隊！
在此送上 HBD 團隊聖歌，建議打開聲音欣賞，聽完法喜充滿，醍醐灌頂`;

/** 私訊打「HBD」就算；群組裡要「院長 HBD」或 @院長 HBD */
function isHbdRequest(messageText, source, mentionedBot) {
  const hbd = /^hbd[!！]*$/i;
  const withTitle = /^院長[，,\s]*hbd[!！]*$/i;
  if (withTitle.test(messageText) || (mentionedBot && hbd.test(messageText))) return true;
  return source.type === 'user' && hbd.test(messageText);
}

function hbdMessages() {
  return [text(HBD_STATEMENT), hbdVideoMessage()];
}

// 節日影片：打到生日、聖誕相關的話就傳一句祝福加影片（私訊直接打；群組要先打「院長」或 @院長）
const HOLIDAY_VIDEOS = [
  {
    name: 'birthday',
    test: t => /(今天|今日|我|他|她|誰|你|妳).{0,3}生日|生日快樂|happy\s*birthday/i.test(t),
    greetings: [
      '生日快樂！院長在這裡帶頭鼓掌，祝你年年發光、天天好運 🎂',
      '壽星最大！祝你身體健康、頭髮茂密，血壓比院長穩 🎉',
      '生日快樂！今天你就是議場的主角，全場起立鼓掌好不好？👏',
      '祝你生日快樂，吃蛋糕不怕胖，許願通通過三讀！🎂',
      '又長大一歲啦！院長祝你心想事成，跟我的頭一樣閃閃發亮 ✨',
    ],
  },
  {
    name: 'xmas',
    test: t => /聖誕|耶誕|merry\s*(christmas|x'?mas)|^x'?mas[!！]*$/i.test(t),
    greetings: [
      '聖誕快樂！院長的光頭今晚兼差當聖誕燈，祝你平安喜樂 🎄',
      'Merry Christmas！祝你今年收到的禮物比預算還多 🎁',
      '聖誕快樂！願你的襪子裝滿好運，煩惱通通退回重審 🎅',
      '祝大家聖誕快樂，平安夜吃飽睡好，明天繼續發大光 ✨',
      '聖誕老公公跟院長一樣都很忙，但祝福一定準時送到 🎄',
    ],
  },
];

/** 回傳要傳的節日（含祝福語清單），沒有就 null；太長的句子不算，免得聊天中順口提到也傳 */
function holidayFor(messageText, source, mentionedBot) {
  const hasTitle = /^院長[，,\s]*/.test(messageText);
  if (source.type !== 'user' && !hasTitle && !mentionedBot) return null; // 群組要叫院長
  const t = messageText.replace(/^院長[，,\s]*/, '').trim();
  if (!t || [...t].length > 20) return null;
  return HOLIDAY_VIDEOS.find(v => v.test(t)) || null;
}

function mediaVideoMessage(name) {
  return {
    type: 'video',
    originalContentUrl: `${photoBaseUrl}/media/${name}.mp4`,
    previewImageUrl: `${photoBaseUrl}/media/${name}-preview.jpg`,
  };
}

function hbdVideoMessage() {
  return {
    type: 'video',
    originalContentUrl: `${photoBaseUrl}/media/hbd.mp4`,
    previewImageUrl: `${photoBaseUrl}/media/hbd-preview.jpg`,
  };
}

/** 取得使用者的 LINE 名稱（私訊、群組、聊天室各用不同 API） */
async function displayNameOf(source) {
  try {
    if (source.type === 'group') return (await lineClient.getGroupMemberProfile(source.groupId, source.userId)).displayName;
    if (source.type === 'room') return (await lineClient.getRoomMemberProfile(source.roomId, source.userId)).displayName;
    return (await lineClient.getProfile(source.userId)).displayName;
  } catch (err) {
    console.warn('Profile lookup failed:', err.message);
    return '';
  }
}

/** 會員卡：照片網站負責發號碼、畫卡片，這裡拿到網址後當圖片傳出去 */
async function memberCardMessage(source) {
  if (!source.userId) return null;
  const res = await fetch(new URL('/api/members/card', photoBaseUrl), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': SEARCH_API_KEY || '' },
    body: JSON.stringify({ userId: source.userId, displayName: await displayNameOf(source) }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`Member card API responded ${res.status}`);
  const card = await res.json();
  console.log(`Member card ${card.serialText} for ${describeSource(source)}`);
  return {
    type: 'image',
    originalContentUrl: new URL(card.imageUrl, photoBaseUrl).href,
    previewImageUrl: new URL(card.previewUrl, photoBaseUrl).href,
  };
}

async function handleMemberCard(event) {
  try {
    const card = await memberCardMessage(event.source);
    if (card) return reply(event, card);
  } catch (err) {
    console.error('Member card failed:', err.message);
  }
  return reply(event, text('會員卡印表機卡紙了，等一下再試試看好不好？'));
}

function photoMessage(photo) {
  const name = encodeURIComponent(photo.filename);
  return {
    type: 'image',
    originalContentUrl: `${photoBaseUrl}/thumb/${name}?w=2048`,
    previewImageUrl: `${photoBaseUrl}/thumb/${name}?w=480`,
  };
}

function reply(event, messages) {
  const list = Array.isArray(messages) ? messages : [messages];
  console.log(`Replying: ${list.map(m => (m.type === 'text' ? `text "${m.text.slice(0, 40)}"` : m.type)).join(' + ')}`);
  return lineClient.replyMessage({ replyToken: event.replyToken, messages: list });
}
const text = (t) => ({ type: 'text', text: String(t).slice(0, 5000) });

/**
 * 呼叫 Gemini：依序嘗試 GEMINI_MODELS，每次最多等 GEMINI_CALL_TIMEOUT_MS；
 * 模型忙碌（503/429）或逾時就換下一個。
 * 每則 LINE 訊息有總時間上限（eventBudget），超過就放棄，讓呼叫端回固定訊息，
 * 避免 LINE 的回覆期限過了而完全沒回應。
 */
const GEMINI_CALL_TIMEOUT_MS = 8000;
const EVENT_BUDGET_MS = 40000;
const eventBudget = new AsyncLocalStorage();

async function callGemini(model, prompt, signal) {
  try {
    const result = await ai.models.generateContent({ model, contents: prompt, config: { abortSignal: signal } });
    return (result.text || '').trim();
  } catch (err) {
    const msg = String(err.message || '');
    if (/"code":\s*429|RESOURCE_EXHAUSTED/.test(msg)) {
      const delay = Number((msg.match(/"retryDelay":\s*"(\d+)s"/) || [])[1]);
      // 每日額度用完：半小時後再試；每分鐘額度：照 Google 說的秒數
      err.cooldownMs = /PerDay/i.test(msg) ? 30 * 60 * 1000 : (delay ? delay * 1000 : 60 * 1000);
    }
    throw err;
  }
}

const toTaiwanChinese = require('opencc-js').Converter({ from: 'cn', to: 'twp' });

async function callFallback(model, prompt, signal) {
  const res = await fetch(FALLBACK_API_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${FALLBACK_API_KEY}` },
    body: JSON.stringify({
      model,
      messages: [
        { role: 'system', content: '一律使用台灣繁體中文回答，不要用簡體字。只輸出要給使用者看的內容。' },
        { role: 'user', content: prompt },
      ],
      temperature: 0.9,
      max_tokens: 400,
      // gpt-oss 是推理模型：不調低的話 tokens 都花在思考，回答會是空的
      ...(/gpt-oss/.test(model) ? { reasoning_effort: 'low', include_reasoning: false } : {}),
    }),
    signal,
  });
  if (!res.ok) {
    const err = new Error(`${res.status} ${(await res.text()).slice(0, 100)}`);
    if (res.status === 429) {
      const after = Number(res.headers.get('retry-after'));
      err.cooldownMs = Math.min(after > 0 ? after * 1000 : 60 * 1000, 30 * 60 * 1000);
    }
    throw err;
  }
  const json = await res.json();
  const out = String(json.choices?.[0]?.message?.content || '');
  const clean = out.replace(/<think>[\s\S]*?<\/think>/g, '').trim(); // 有些推理模型會附思考過程
  return toTaiwanChinese(clean); // 開源模型偶爾混入簡體字，統一轉成台灣用字
}

// 嘗試順序：Gemini 各模型 → 開源備援模型
const AI_PROVIDERS = [
  ...GEMINI_MODELS.map(model => ({ name: `Gemini ${model}`, call: (p, sig) => callGemini(model, p, sig) })),
  ...(FALLBACK_API_KEY
    ? FALLBACK_MODELS.map(model => ({ name: `Fallback ${model}`, call: (p, sig) => callFallback(model, p, sig) }))
    : []),
];

// 額度用完（429）的模型先跳過一陣子，不要每則訊息都去撞牆、拖慢回覆
const cooldownUntil = new Map();

async function askGemini(prompt) {
  const deadline = eventBudget.getStore()?.deadline ?? Date.now() + EVENT_BUDGET_MS;
  let lastError = new Error('No AI model available');
  for (let round = 0; round < 2; round++) {
    for (const provider of AI_PROVIDERS) {
      if ((cooldownUntil.get(provider.name) || 0) > Date.now()) continue;
      const remaining = deadline - Date.now();
      if (remaining < 1500) throw new Error(`AI time budget exhausted (${lastError.message})`);
      const started = Date.now();
      try {
        const answer = await provider.call(prompt, AbortSignal.timeout(Math.min(GEMINI_CALL_TIMEOUT_MS, remaining)));
        if (!answer) throw new Error('empty answer');
        console.log(`${provider.name} answered in ${Date.now() - started}ms`);
        return answer;
      } catch (err) {
        lastError = err;
        if (err.cooldownMs) {
          cooldownUntil.set(provider.name, Date.now() + err.cooldownMs);
          console.warn(`${provider.name} out of quota, skipping for ${Math.round(err.cooldownMs / 1000)}s`);
        } else {
          console.warn(`${provider.name} failed after ${Date.now() - started}ms: ${String(err.message).slice(0, 120)}`);
        }
      }
    }
  }
  throw lastError;
}

function describeSource(source) {
  return `${source.type}/${source.userId || source.groupId || source.roomId}`;
}

/**
 * 語意搜尋照片網站：回傳 { mode, results }，失敗回 null。
 * mode = 'semantic'：results 依相關度排序，每張有 score（約 0.5 無關、0.65 以上很貼切）
 * mode = 'keyword'：語意搜尋暫時不能用，只有字面命中的結果
 */
async function searchPhotos(query) {
  try {
    const url = new URL('/api/search', photoBaseUrl);
    url.searchParams.set('q', query);
    url.searchParams.set('k', '5');
    const res = await fetch(url, {
      headers: SEARCH_API_KEY ? { 'x-api-key': SEARCH_API_KEY } : {},
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`Search API responded ${res.status}`);
    return await res.json();
  } catch (err) {
    console.error(`Search failed for "${query}":`, err.message);
    return null;
  }
}

/**
 * 找出適合回覆的照片候選。
 * 語意搜尋：最高分要過門檻，再從跟最高分差不多的前幾張裡隨機挑，避免每次都同一張。
 * 語意搜尋不能用時，退回原本的字面標籤搜尋。
 */
async function findPhotos(query) {
  const found = await searchPhotos(query);
  if (found && found.mode === 'semantic') {
    const top = found.results[0];
    if (!top || top.score < MATCH_THRESHOLD) {
      console.log(`No good match for "${query}" (best ${top ? top.score : '-'} < ${MATCH_THRESHOLD}).`);
      return [];
    }
    const pool = found.results.filter(r => r.score >= top.score - 0.03).slice(0, 3);
    console.log(`Matched "${query}": ${pool.map(r => `#${r.id}(${r.score})`).join(' ')}`);
    return pool;
  }
  if (found && found.results.length) return found.results;
  return fetchPhotosSafe(query);
}

/** 請 Gemini 幫挑好的圖配一句院長口吻的話；失敗回空字串（只送圖）。 */
// ---------------------------------------------------------------------------
// AI 額度用完時的備案：從之前 AI 寫過的句子挑一句（先找同一句話的，再從最近的句子挑）
// ---------------------------------------------------------------------------
const PER_KEY_MAX = 5;
const RECENT_MAX = 300;
const KEY_MAX = 3000;
const usedReplies = new Map(); // key -> [句子]
const recentReplies = [];

const normalizeKey = s => String(s).toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');

function rememberReply(keys, answer) {
  for (const key of keys) {
    let list = usedReplies.get(key);
    if (!list) {
      if (usedReplies.size >= KEY_MAX) usedReplies.delete(usedReplies.keys().next().value); // 丟掉最舊的
      usedReplies.set(key, (list = []));
    }
    if (!list.includes(answer)) list.push(answer);
    if (list.length > PER_KEY_MAX) list.shift();
  }
  recentReplies.push(answer);
  if (recentReplies.length > RECENT_MAX) recentReplies.shift();
}

function recallReply(keys) {
  for (const key of keys) {
    const list = usedReplies.get(key);
    if (list?.length) return { answer: pickRandom(list), from: 'same message' };
  }
  if (recentReplies.length) return { answer: pickRandom(recentReplies), from: 'recent replies' };
  return null;
}

/** 照片網站上的句子表（重新部署也不會不見）；連不上就只用記憶體裡的 */
async function replyStore(pathname, body) {
  if (!SEARCH_API_KEY) return null;
  const res = await fetch(new URL(pathname, photoBaseUrl), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': SEARCH_API_KEY },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(4000),
  });
  if (!res.ok) throw new Error(`Reply store responded ${res.status}`);
  return res.json();
}

/** 先問 AI；成功就記下來，失敗就從用過的句子挑，都沒有才丟錯（呼叫端改回院長語錄） */
async function askWithMemory(keys, generate) {
  try {
    const answer = await generate();
    rememberReply(keys, answer);
    replyStore('/api/bot-replies', { keys, answer }).catch(e => console.error('Saving reply failed:', e.message));
    return answer;
  } catch (err) {
    let recalled = null;
    try {
      const stored = await replyStore('/api/bot-replies/recall', { keys });
      if (stored?.answer) recalled = { answer: stored.answer, from: `${stored.from}, saved table` };
    } catch (e) {
      console.error('Reply table unavailable:', e.message);
    }
    recalled ||= recallReply(keys);
    if (!recalled) throw err;
    console.log(`AI unavailable, reused a past reply (${recalled.from})`);
    return recalled.answer;
  }
}

async function captionFor(userText, photo) {
  if (!CAPTIONS_ENABLED) return '';
  const tags = (() => {
    try { return [...JSON.parse(photo.tags || '[]'), ...JSON.parse(photo.ai_tags || '[]')]; } catch { return []; }
  })();
  const about = [
    photo.ai_text ? `字幕「${String(photo.ai_text).slice(0, 60)}」` : '',
    photo.ai_description ? `畫面：${String(photo.ai_description).slice(0, 80)}` : '',
    tags.length ? `標籤：${[...new Set(tags)].slice(0, 8).join('、')}` : '',
  ].filter(Boolean).join('；');
  const prompt = `扮演立法院長韓國瑜，用他的口吻幫一張已附上的照片寫一句配圖文字，回應使用者（30 字內）。
${styleGuide()}
語錄參考：${sampleQuotes()}
使用者說：「${userText}」
照片：${about || '（沒有說明）'}
規則：呼應照片但別抄字幕；只輸出那一句純文字，不加引號、網址或 Markdown；不說「莫非」；不攻擊真實政治人物或政黨；別老講「發大財」。`;
  try {
    const keys = [`cap|${normalizeKey(userText)}|${photo.id ?? photo.filename}`, `msg|${normalizeKey(userText)}`];
    return await askWithMemory(keys, async () => {
      const caption = (await askGemini(prompt)).replace(/^["「『]|["」』]$/g, '').trim();
      // 模型偶爾會自己編圖片網址或 Markdown，這種不要（也不存）
      if (!caption || /https?:|!\[|\]\(|www\./i.test(caption) || caption.length > 120) throw new Error('unusable caption');
      return caption;
    });
  } catch (err) {
    console.error('Caption failed, using a quote instead:', String(err.message).slice(0, 120));
    return fallbackQuote();
  }
}

/** 回覆：找得到圖就「圖 + 配文」，找不到就用院長口吻回一句話。 */
async function respondTo(event, query) {
  const photos = await findPhotos(query);
  if (photos.length > 0) {
    const photo = pickRandom(photos);
    const messages = [photoMessage(photo)];
    const caption = await captionFor(query, photo);
    if (caption) messages.push(text(caption));
    return reply(event, messages);
  }

  try {
    const answer = await hanStyleResponse('使用者訊息', query);
    if (answer) return reply(event, text(answer));
  } catch (err) {
    console.error(`Gemini response failed for "${query}":`, err.message);
  }
  return reply(event, text(fallbackQuote()));
}

/** 用 Gemini 模仿院長風格回一句話。 */
async function hanStyleResponse(subjectLabel, subject) {
  const prompt = `扮演立法院長韓國瑜，針對${subjectLabel}回一句話（50 字內，像 LINE 聊天一樣自然）。
${styleGuide()}
語錄參考：${sampleQuotes()}
${subjectLabel}：「${subject}」
規則：要回應「${subject}」；只輸出那一句話，不加引號或說明；不說「莫非」；不攻擊真實政治人物或政黨；別老講「發大財」。`;
  return askWithMemory([`msg|${normalizeKey(subject)}`], () => askGemini(prompt));
}

// ---------------------------------------------------------------------------
// 各種指令
// ---------------------------------------------------------------------------

// 「院長好」：從全部照片隨機挑一張
async function handleHello(event) {
  try {
    const photos = await fetchPhotos();
    if (photos.length === 0) return reply(event, text('院長這邊現在沒有照片啦！'));
    const photo = pickRandom(photos);
    const messages = [photoMessage(photo)];
    const caption = await captionFor('院長好', photo); // AI 失敗就只送圖
    if (caption) messages.push(text(caption));
    return reply(event, messages);
  } catch (err) {
    console.error('Error processing "院長好":', err.message);
    return reply(event, text(err.status ? '抱歉，無法從圖片庫取得資料。' : '抱歉，無法連線到圖片庫。'));
  }
}

async function handleEvent(event) {
  // 加好友（或解除封鎖）→ 傳生日影片
  if (event.type === 'follow') {
    console.log(`Follow from ${describeSource(event.source)}`);
    const messages = hbdMessages();
    try {
      const card = await memberCardMessage(event.source);
      if (card) messages.push(text('歡迎加入！這是你的院長室會員卡 👇'), card);
    } catch (err) {
      console.error('Member card on follow failed:', err.message);
    }
    return reply(event, messages);
  }
  if (event.type !== 'message' || event.message.type !== 'text') return null;
  if (!['user', 'group', 'room'].includes(event.source.type)) return null;

  // 群組裡 @機器人：把 @提及 的文字拿掉，剩下的內容當成對院長說的話
  const mentionees = event.message.mention?.mentionees || [];
  const mentionedBot = mentionees.some(m => m.isSelf);
  let messageText = event.message.text;
  if (mentionedBot) {
    for (const m of [...mentionees].sort((a, b) => b.index - a.index)) {
      messageText = messageText.slice(0, m.index) + messageText.slice(m.index + m.length);
    }
  }
  messageText = messageText.trim();
  console.log(`Message from ${describeSource(event.source)}${mentionedBot ? ' (mention)' : ''}: "${messageText}"`);

  // 只 @院長 沒說別的 → 當成「院長好」
  if (messageText === '院長好' || (mentionedBot && !messageText)) return handleHello(event);
  if (messageText === '院長，金句' || messageText === '院長，語錄') {
    return reply(event, text(pickRandom(koreanYuQuotes)));
  }

  if (/^院長[，,\s]*會員卡$/.test(messageText) || (mentionedBot && messageText === '會員卡')) {
    return handleMemberCard(event);
  }
  if (isHbdRequest(messageText, event.source, mentionedBot)) {
    return reply(event, hbdMessages());
  }
  const holiday = holidayFor(messageText, event.source, mentionedBot);
  if (holiday) {
    console.log(`Sending ${holiday.name} greeting and video`);
    return reply(event, [text(pickRandom(holiday.greetings)), mediaVideoMessage(holiday.name)]);
  }

  let tag = null;
  if (messageText.startsWith('院長，') || messageText.startsWith('院長 ')) {
    tag = messageText.substring(3).trim();
  }
  if (tag) return respondTo(event, tag);

  // 私訊、或在群組裡 @院長 → 找照片 / 用院長口吻回；群組裡其他閒聊不回
  if (event.source.type === 'user' || mentionedBot) return respondTo(event, messageText);
  return null;
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------
const app = express();

app.get('/', (req, res) => res.send('Han Office LINE bot is running.'));
app.get('/healthz', (req, res) => res.json({ ok: true }));

// LINE 的簽章驗證需要原始 body，所以 webhook 前面不能掛任何 body parser
app.post('/webhook', line.middleware({ channelSecret: LINE_CHANNEL_SECRET }), async (req, res) => {
  // 先回 200 給 LINE，避免處理時間太長被判定逾時
  res.status(200).end();
  const results = await Promise.allSettled(req.body.events.map(event =>
    eventBudget.run({ deadline: Date.now() + EVENT_BUDGET_MS }, () => handleEvent(event))));
  for (const r of results) {
    if (r.status === 'rejected') console.error('Event handling failed:', r.reason?.message || r.reason);
  }
});

app.use((err, req, res, next) => {
  if (err instanceof line.SignatureValidationFailed || err instanceof line.JSONParseError) {
    console.warn('Rejected webhook request:', err.message);
    return res.status(401).send(err.message);
  }
  console.error('Unhandled error:', err);
  res.status(500).end();
});

const port = process.env.PORT || 3001;
app.listen(port, '0.0.0.0', () => {
  console.log(`LINE bot listening on 0.0.0.0:${port} (Gemini model: ${GEMINI_MODEL})`);
  console.log(FALLBACK_API_KEY ? `Fallback models: ${FALLBACK_MODELS.join(', ')} via ${new URL(FALLBACK_API_URL).host}` : 'Fallback model: not configured (FALLBACK_API_KEY not set)');
  console.log(`Webhook path: /webhook  ·  Photo API: ${PHOTO_API_URL}`);
});
