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

for (const [name, value] of Object.entries({
  LINE_CHANNEL_ACCESS_TOKEN, LINE_CHANNEL_SECRET, PHOTO_API_URL, PHOTO_BASE_URL, GEMINI_API_KEY,
})) {
  if (!value) {
    console.error(`Error: ${name} must be set.`);
    process.exit(1);
  }
}
const photoBaseUrl = PHOTO_BASE_URL.replace(/\/+$/, '').replace(/^http:\/\//, 'https://');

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
let koreanYuQuotesString = koreanYuQuotes.join('\n');
if (koreanYuQuotesString.length > 1500) koreanYuQuotesString = koreanYuQuotesString.substring(0, 1500) + '...';

const pickRandom = (list) => list[Math.floor(Math.random() * list.length)];

const RECALL_TEXT = `人家都說好東西要跟好朋友分享，我體驗過被罷免的感覺，這是一種孤單的感受，就像生日自己吃蛋糕，不好，孤單，寂寞，太邊緣。\n因此，我們要懂得分享，分享被罷免的經驗給同黨的同志，所以各位國人同胞，要讓我們國民黨的立委們，跟我一樣，有著被罷免的美好經驗，請一定要站出來連署，讓我們國民黨的立委們，一起享受被罷免的好滋味！\n\n立刻參與二階段罷免連署！\nhttps://babababa.tw/\n\n最新罷免進度：\nhttps://amaochen0110.github.io/Unseat/`;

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

async function askGemini(prompt) {
  const deadline = eventBudget.getStore()?.deadline ?? Date.now() + EVENT_BUDGET_MS;
  let lastError = new Error('No Gemini model available');
  for (let round = 0; round < 2; round++) {
    for (const model of GEMINI_MODELS) {
      const remaining = deadline - Date.now();
      if (remaining < 1500) throw new Error(`Gemini time budget exhausted (${lastError.message})`);
      const started = Date.now();
      try {
        const result = await ai.models.generateContent({
          model,
          contents: prompt,
          config: { abortSignal: AbortSignal.timeout(Math.min(GEMINI_CALL_TIMEOUT_MS, remaining)) },
        });
        console.log(`Gemini ${model} answered in ${Date.now() - started}ms`);
        return (result.text || '').trim();
      } catch (err) {
        lastError = err;
        console.warn(`Gemini ${model} failed after ${Date.now() - started}ms: ${String(err.message).slice(0, 120)}`);
      }
    }
  }
  throw lastError;
}

function describeSource(source) {
  return `${source.type}/${source.userId || source.groupId || source.roomId}`;
}

/** 依序用關鍵字搜尋，回傳第一個找得到的照片清單。 */
async function searchByKeywords(keywords) {
  for (const keyword of keywords) {
    const photos = await fetchPhotosSafe(keyword);
    if (photos.length > 0) {
      console.log(`Found ${photos.length} photos for keyword "${keyword}".`);
      return photos;
    }
  }
  return [];
}

/** 用 Gemini 模仿院長風格回一句話。 */
async function hanStyleResponse(subjectLabel, subject) {
  const prompt = `你是一個模仿中華民國立法院長韓國瑜的聊天機器人。

請**參考**以下韓國瑜的語錄範例，學習他的**語氣、風格、用詞和邏輯**，然後針對${subjectLabel}，**創作**一句全新的、符合韓國瑜風格的回應。

【語錄範例】：
${koreanYuQuotesString}

【${subjectLabel}】：
"${subject}"

【重要指示】：
1.  你的回應必須針對${subjectLabel}「${subject}」。
2.  你的回應必須**模仿**範例語錄的風格，聽起來像韓國瑜會說的話。
3.  **只回傳**一句話的回應。
4.  **絕對不要**包含任何說明文字、引號或其他非回應內容。
5.  **絕對不要**說**莫非**。`;
  return askGemini(prompt);
}

// ---------------------------------------------------------------------------
// 各種指令
// ---------------------------------------------------------------------------

// 「院長好」：從全部照片隨機挑一張
async function handleHello(event) {
  try {
    const photos = await fetchPhotos();
    if (photos.length === 0) return reply(event, text('院長這邊現在沒有照片啦！'));
    return reply(event, photoMessage(pickRandom(photos)));
  } catch (err) {
    console.error('Error processing "院長好":', err.message);
    return reply(event, text(err.status ? '抱歉，無法從圖片庫取得資料。' : '抱歉，無法連線到圖片庫。'));
  }
}

// 「院長，XX」/「院長 XX」：用標籤找照片，找不到就請 Gemini 擴展關鍵字，再找不到就請 Gemini 回一句話
async function handleTagSearch(event, tag) {
  let photos;
  try {
    photos = await fetchPhotos(tag);
  } catch (err) {
    console.error(`Error searching tag "${tag}":`, err.message);
    return reply(event, text(err.status
      ? `抱歉，搜尋標籤「${tag}」時無法從圖片庫取得資料。`
      : `抱歉，搜尋標籤「${tag}」時無法連線到圖片庫。`));
  }

  if (photos.length === 0) {
    console.log(`No photos for tag "${tag}". Trying Gemini keyword expansion.`);
    let keywords = [];
    try {
      const geminiText = await askGemini(`你是一個關鍵字擴展助手。請分析以下使用者輸入的【搜尋詞彙】。

任務：
1.  判斷【搜尋詞彙】是單一詞彙還是句子。
2.  **如果是單一詞彙**：將其擴展成最多三個語義相近或相關的【繁體中文】詞彙。
3.  **如果是句子**：先提取句子中的核心關鍵字（最多3個），然後將這些核心關鍵字擴展成最多共三個語義相近或相關的【繁體中文】詞彙。
4.  最終目標是產生一個適合用於搜尋圖片標籤的關鍵字列表。

【重要指示】：
1.  **只回傳**用逗號分隔的最終關鍵字列表（最多三個）。
2.  **絕對不要**包含任何說明文字、引號、或其他非關鍵字內容。
3.  **絕對不要**包含「韓國瑜」或任何不當詞彙。
4.  **必須**只使用【繁體中文】和數字。
5.  擴展的詞彙應盡可能具體，適合圖片搜尋。
6.  每個關鍵字長度在1-6個字之間。
7.  避免過於抽象或模糊的詞彙。
8.  避免包含標點符號。
9.  **嚴格限制**：無論如何都不能超過三個關鍵字。

【搜尋詞彙】：
"${tag}"`);
      keywords = geminiText
        .split(/[,，、]/)
        .map(k => k.trim())
        .filter(k => k.length >= 1 && k.length <= 6 && !k.includes('韓國瑜') && /^[一-龥0-9]+$/.test(k))
        .slice(0, 3);
      console.log(`Gemini keywords for "${tag}": ${keywords.join(', ') || '(none)'}`);
    } catch (err) {
      console.error(`Gemini keyword expansion failed for "${tag}":`, err.message);
    }
    photos = await searchByKeywords(keywords);
  }

  if (photos.length > 0) {
    const messages = [photoMessage(pickRandom(photos))];
    if (tag === '罷免') messages.push(text(RECALL_TEXT));
    return reply(event, messages);
  }

  try {
    const answer = await hanStyleResponse('使用者提到的主題', tag);
    if (answer) return reply(event, text(answer));
  } catch (err) {
    console.error(`Gemini response failed for "${tag}":`, err.message);
  }
  return reply(event, text(`院長沒有在跟你${tag}的啦！`));
}

// 一對一聊天的其他訊息：先直接當標籤找，再請 Gemini 找關鍵字，最後請 Gemini 回一句話
async function handleDirectMessage(event, messageText) {
  let photos = await fetchPhotosSafe(messageText);

  if (photos.length === 0) {
    let keywords = [];
    try {
      const geminiText = await askGemini(`你是一個模仿韓國瑜的聊天機器人。請先理解以下使用者訊息的含義，思考一個直覺上韓國瑜會使用的風格的回應，但不用以高雄市長的角色回覆（不需要輸出回應本身），然後根據你思考的回應，提取最多十個最適合用來搜尋相關圖片的【繁體中文】關鍵字。

【重要指示】：
1.  **只回傳**用逗號分隔的關鍵字列表，例如：「關鍵字1,關鍵字2,關鍵字3,關鍵字4,關鍵字5,關鍵字6,關鍵字7,關鍵字8,關鍵字9,關鍵字10」。
2.  **絕對不要**包含任何說明文字、引號、或其他非關鍵字內容。
3.  **絕對不要**包含「韓國瑜」這個關鍵字。
4.  **必須**只使用【繁體中文】。

使用者訊息：
"${messageText}"`);
      keywords = geminiText
        .split(/[,，、]/)
        .map(k => k.trim())
        .filter(k => k && k !== '韓國瑜')
        .slice(0, 10);
      console.log(`Gemini keywords for message: ${keywords.join(', ') || '(none)'}`);
    } catch (err) {
      console.error('Gemini keyword extraction failed:', err.message);
    }
    photos = await searchByKeywords(keywords);
  }

  if (photos.length > 0) return reply(event, photoMessage(pickRandom(photos)));

  try {
    const answer = await hanStyleResponse('使用者訊息', messageText);
    if (answer) return reply(event, text(answer));
  } catch (err) {
    console.error('Gemini response failed for message:', err.message);
  }
  return reply(event, text(`院長沒有在跟你${messageText}的啦！`));
}

async function handleEvent(event) {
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

  let tag = null;
  if (messageText.startsWith('院長，') || messageText.startsWith('院長 ')) {
    tag = messageText.substring(3).trim();
  }
  if (tag) return handleTagSearch(event, tag);

  // 私訊、或在群組裡 @院長 → 找照片 / 用院長口吻回；群組裡其他閒聊不回
  if (event.source.type === 'user' || mentionedBot) return handleDirectMessage(event, messageText);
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
  console.log(`Webhook path: /webhook  ·  Photo API: ${PHOTO_API_URL}`);
});
