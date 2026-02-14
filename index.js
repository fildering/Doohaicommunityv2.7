import puppeteer from "puppeteer";
import crypto from "crypto";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;
const jitterSleep = async (baseMs, jitterMs = 700) => sleep(baseMs + rand(0, jitterMs));

/**
 * REQUIRED ENV:
 * - GROUP_URLS
 * - COOKIES_JSON
 * - GOOGLE_SHEET_ID
 * - GOOGLE_CREDENTIALS   (service account JSON string)
 *
 * OPTIONAL:
 * - GOOGLE_SHEET_NAME (default "ชีต1")
 * - MAX_POSTS_PER_GROUP (default 10)
 * - SCROLL_ROUNDS (default 8)
 * - RETRY_PER_GROUP (default 3)
 */

function parseGroupUrls(raw) {
  if (!raw) return [];
  const s = String(raw).trim();

  if (s.startsWith("[") && s.endsWith("]")) {
    try {
      const arr = JSON.parse(s);
      return Array.isArray(arr) ? arr.filter(Boolean) : [];
    } catch {}
  }

  if (s.includes("\n")) {
    return s
      .split("\n")
      .map((x) => x.trim())
      .filter(Boolean);
  }

  if (s.includes(",")) {
    return s
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean);
  }

  return [s];
}

function normalizeToMobile(url) {
  try {
    const u = new URL(url);
    if (u.hostname === "www.facebook.com" || u.hostname === "facebook.com") u.hostname = "m.facebook.com";
    if (u.hostname.endsWith("facebook.com") && u.hostname !== "m.facebook.com") u.hostname = "m.facebook.com";
    return u.toString();
  } catch {
    return String(url)
      .replace("www.facebook.com", "m.facebook.com")
      .replace("facebook.com", "m.facebook.com");
  }
}

function toWww(url) {
  if (!url) return "";
  try {
    const u = new URL(url);
    if (u.hostname === "m.facebook.com") u.hostname = "www.facebook.com";
    return u.toString();
  } catch {
    return url;
  }
}

function hashShort(s) {
  return crypto.createHash("sha1").update(String(s || "")).digest("hex").slice(0, 12);
}

async function applyCookies(page) {
  const raw = process.env.COOKIES_JSON;
  if (!raw) {
    console.log("⚠️ COOKIES_JSON not set");
    return false;
  }

  try {
    const cookies = JSON.parse(raw);
    if (!Array.isArray(cookies) || cookies.length === 0) {
      console.log("⚠️ COOKIES_JSON empty / not array");
      return false;
    }

    await page.goto("https://m.facebook.com/", { waitUntil: "domcontentloaded", timeout: 90000 });
    await page.setCookie(...cookies);

    // reload once to apply
    await page.reload({ waitUntil: "domcontentloaded", timeout: 90000 });
    console.log(`🍪 Cookies applied (${cookies.length})`);
    return true;
  } catch (e) {
    console.log("❌ Cookie parse/apply error:", e?.message || e);
    return false;
  }
}

async function isLoginOrCheckpoint(page) {
  const url = page.url();
  if (url.includes("/login") || url.includes("checkpoint") || url.includes("recover")) return true;

  const text = await page.evaluate(() => (document.body?.innerText || "").toLowerCase()).catch(() => "");
  return text.includes("เข้าสู่ระบบ") || text.includes("login") || text.includes("checkpoint");
}

async function looksRateLimitedOrBlocked(page) {
  const text = await page.evaluate(() => (document.body?.innerText || "")).catch(() => "");
  const t = text.toLowerCase();
  return (
    t.includes("something went wrong") ||
    t.includes("please try again") ||
    t.includes("temporarily blocked") ||
    t.includes("we limit how often") ||
    t.includes("ขออภัย") ||
    t.includes("ลองอีกครั้ง") ||
    t.includes("ถูกจำกัด") ||
    t.includes("จำกัดการใช้งาน")
  );
}

async function waitForAnyPost(page, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const found = await page
      .evaluate(() => {
        const feed = document.querySelector('[role="feed"]');
        const articles = document.querySelectorAll('div[role="article"], article');
        const msgs = document.querySelectorAll('div[data-ad-preview="message"]');
        return (feed && feed.children.length > 0) || articles.length > 0 || msgs.length > 0;
      })
      .catch(() => false);

    if (found) return true;
    await sleep(900);
  }
  return false;
}

async function nudgeScroll(page) {
  await page.evaluate(() => window.scrollBy(0, 900));
  await jitterSleep(1200, 600);
  await page.evaluate(() => window.scrollBy(0, -400));
  await jitterSleep(900, 500);
}

async function tryClickDiscussionTab(page) {
  // บางครั้ง feed ไม่ขึ้นถ้าอยู่แท็บอื่น/ต้องกด "การสนทนา"
  // พยายามหาลิงก์แท็บ "การสนทนา" / "Discussion"
  try {
    const clicked = await page.evaluate(() => {
      const candidates = Array.from(document.querySelectorAll("a"))
        .filter((a) => {
          const t = (a.innerText || "").trim();
          if (!t) return false;
          return t === "การสนทนา" || t.toLowerCase() === "discussion";
        })
        .slice(0, 2);

      if (candidates.length) {
        candidates[0].click();
        return true;
      }
      return false;
    });
    if (clicked) {
      console.log("🧭 Clicked Discussion/การสนทนา tab");
      await jitterSleep(2500, 900);
    }
    return clicked;
  } catch {
    return false;
  }
}

async function gotoStable(page, url, attemptTag = "") {
  // ใช้ 2-phase goto: domcontentloaded ก่อน แล้วถ้าจำเป็นค่อย networkidle
  console.log(`🌐 goto${attemptTag}: ${url}`);
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 90000 });
  await jitterSleep(1800, 800);
}

async function gotoNetworkIdle(page, url, attemptTag = "") {
  console.log(`🌐 goto(networkidle2)${attemptTag}: ${url}`);
  await page.goto(url, { waitUntil: "networkidle2", timeout: 90000 });
  await jitterSleep(1800, 800);
}

async function reloadStable(page, attemptTag = "") {
  console.log(`🔄 reload${attemptTag}`);
  await page.reload({ waitUntil: "domcontentloaded", timeout: 90000 });
  await jitterSleep(2000, 900);
}

async function ensureFeedUltraStable(page, groupUrlM) {
  // เป้าหมาย: ทำให้ "feed/article/message" โผล่จริง ก่อนค่อย extract
  // ลูปขั้นบังคับ: wait -> nudge scroll -> networkidle goto -> reload+scroll -> click discussion -> reload
  let ok = await waitForAnyPost(page, 12000);
  if (ok) return true;

  console.log("⚠️ Feed not ready: nudge scroll");
  await nudgeScroll(page);
  ok = await waitForAnyPost(page, 12000);
  if (ok) return true;

  console.log("⚠️ Feed still not ready: goto networkidle2");
  await gotoNetworkIdle(page, groupUrlM, " [ensureFeed]");
  ok = await waitForAnyPost(page, 12000);
  if (ok) return true;

  console.log("⚠️ Feed still not ready: reload + nudge scroll");
  await reloadStable(page, " [ensureFeed]");
  await nudgeScroll(page);
  ok = await waitForAnyPost(page, 12000);
  if (ok) return true;

  console.log("⚠️ Feed still not ready: try click Discussion tab");
  await tryClickDiscussionTab(page);
  ok = await waitForAnyPost(page, 12000);
  if (ok) return true;

  console.log("⚠️ Feed still not ready: final reload + networkidle2");
  await gotoNetworkIdle(page, groupUrlM, " [ensureFeed final]");
  await nudgeScroll(page);
  ok = await waitForAnyPost(page, 12000);
  return ok;
}

async function autoScroll(page, rounds = 8) {
  for (let i = 0; i < rounds; i++) {
    console.log(`⬇️ Scrolling ${i + 1}/${rounds}`);
    await page.evaluate(() => window.scrollBy(0, 1600));
    await jitterSleep(1100, 800);
  }
}

/**
 * Extract structured posts from m.facebook group feed.
 * Return: [{ author, content, timeText, postUrl, likes, comments }]
 */
async function extractStructuredPosts(page, limit = 10) {
  return page.evaluate((LIMIT) => {
    const clean = (t) =>
      (t || "")
        .replace(/\u00a0/g, " ")
        .replace(/\n{3,}/g, "\n\n")
        .trim();

    const isUiNoise = (t) => {
      const s = (t || "").toLowerCase();
      return (
        s.includes("private group") ||
        s.includes("members") ||
        s.includes("invite") ||
        s.includes("videos") ||
        s.includes("announcements") ||
        s.includes("events") ||
        s.includes("write something") ||
        s.includes("cookie") ||
        s.includes("privacy") ||
        s.includes("settings") ||
        s.includes("กลุ่มส่วนตัว") ||
        s.includes("สมาชิก") ||
        s.includes("เชิญ") ||
        s.includes("วิดีโอ") ||
        s.includes("ประกาศ") ||
        s.includes("กิจกรรม") ||
        s.includes("เขียนอะไร") ||
        s.includes("คุกกี้") ||
        s.includes("ความเป็นส่วนตัว") ||
        s.includes("ตั้งค่า")
      );
    };

    const feed =
      document.querySelector('[role="feed"]') ||
      document.querySelector('div[data-pagelet*="Feed"]') ||
      document.querySelector('div[data-sigil*="m-feed"]');

    const articles = feed
      ? Array.from(feed.querySelectorAll('div[role="article"], article'))
      : Array.from(document.querySelectorAll('div[role="article"], article'));

    const results = [];
    const seen = new Set();

    for (const art of articles) {
      // AUTHOR
      let author = "";
      const authorEl =
        art.querySelector("h3 a, h4 a, strong a") ||
        art.querySelector('a[href*="/profile.php"], a[href^="/people/"]');
      if (authorEl?.textContent) author = clean(authorEl.textContent);

      // TIME + POST URL
      let timeText = "";
      let postUrl = "";

      const timeAnchor =
        art.querySelector('a[href*="/story.php"], a[href*="/permalink/"], a[href*="/posts/"], a[href*="fbid="]') ||
        art.querySelector("abbr") ||
        art.querySelector("time");

      if (timeAnchor) {
        timeText = clean(timeAnchor.textContent || "");
        const href = timeAnchor.getAttribute?.("href") || "";
        if (href) postUrl = href;
      }

      if (postUrl && postUrl.startsWith("/")) postUrl = "https://m.facebook.com" + postUrl;

      // CONTENT
      let content = "";
      const msg = art.querySelector('div[data-ad-preview="message"]');
      if (msg) {
        content = clean(msg.innerText || msg.textContent || "");
      } else {
        const blocks = Array.from(art.querySelectorAll("div"))
          .map((d) => clean(d.innerText || ""))
          .filter((t) => t && t.length >= 30 && !isUiNoise(t));
        blocks.sort((a, b) => b.length - a.length);
        content = blocks[0] || "";
      }

      if (!content || content.length < 10) continue;
      if (isUiNoise(content)) continue;

      // LIKES / COMMENTS
      const fullText = clean(art.innerText || "");
      let likes = "";
      let comments = "";

      let m =
        fullText.match(/(\d[\d,\.]*)\s*(ถูกใจ|likes)\b/i) ||
        fullText.match(/\b(ถูกใจ)\s*(\d[\d,\.]*)/i);
      if (m) likes = (m[1] && /\d/.test(m[1]) ? m[1] : m[2]) || "";

      m =
        fullText.match(/(\d[\d,\.]*)\s*(ความคิดเห็น|comments)\b/i) ||
        fullText.match(/\b(ความคิดเห็น)\s*(\d[\d,\.]*)/i);
      if (m) comments = (m[1] && /\d/.test(m[1]) ? m[1] : m[2]) || "";

      const key = (postUrl || "") + "|" + author + "|" + timeText + "|" + content.slice(0, 120);
      if (seen.has(key)) continue;
      seen.add(key);

      results.push({ author, content, timeText, postUrl, likes, comments });
      if (results.length >= LIMIT) break;
    }

    return results;
  }, limit);
}

/** ---------- Google auth (JWT) without extra libs ---------- */
function base64url(input) {
  return Buffer.from(input)
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

async function getGoogleAccessTokenFromServiceAccount(sa, scopes) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "RS256", typ: "JWT" };
  const claimSet = {
    iss: sa.client_email,
    scope: scopes.join(" "),
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  };

  const unsigned = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(claimSet))}`;
  const signer = crypto.createSign("RSA-SHA256");
  signer.update(unsigned);
  signer.end();
  const signature = signer.sign(sa.private_key);
  const jwt = `${unsigned}.${base64url(signature)}`;

  const body = new URLSearchParams();
  body.set("grant_type", "urn:ietf:params:oauth:grant-type:jwt-bearer");
  body.set("assertion", jwt);

  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });

  if (!res.ok) {
    const t = await res.text().catch(() => "");
    throw new Error(`Google token error: ${res.status} ${t}`);
  }

  const json = await res.json();
  return json.access_token;
}

async function appendToSheet({ spreadsheetId, sheetName, accessToken, rows }) {
  const range = `${sheetName}!A:J`;
  const url =
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}` +
    `/values/${encodeURIComponent(range)}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`;

  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ values: rows }),
  });

  if (!res.ok) {
    const t = await res.text().catch(() => "");
    throw new Error(`Sheets append error: ${res.status} ${t}`);
  }

  return res.json();
}

// A:J
// A groupUrl | B group name | C postUrl | D auther | E Content | F timeText | G likes | H comments | I scraped_at | J updated_at
function toSheetRow({ groupUrl, groupName, post, scrapedAtISO }) {
  const postUrl = post.postUrl ? toWww(post.postUrl) : "";
  const author = post.author || "";
  const content = post.content || "";
  const timeText = post.timeText || "";
  const likes = post.likes || "";
  const comments = post.comments || "";
  return [groupUrl, groupName, postUrl, author, content, timeText, likes, comments, scrapedAtISO, scrapedAtISO];
}

function mergeAndDedupePosts(postsA, postsB, maxPosts) {
  const map = new Map();
  for (const p of [...(postsA || []), ...(postsB || [])]) {
    const purl = p.postUrl ? toWww(p.postUrl) : "";
    const key = purl || hashShort(`${p.author}|${p.timeText}|${(p.content || "").slice(0, 300)}`);
    if (!map.has(key)) map.set(key, { ...p, postUrl: purl || p.postUrl || "" });
  }
  return Array.from(map.values()).slice(0, maxPosts);
}

async function debugSnapshot(page) {
  const dbg = await page
    .evaluate(() => ({
      url: location.href,
      title: document.title,
      hasFeed: !!document.querySelector('[role="feed"]'),
      articles: document.querySelectorAll('div[role="article"], article').length,
      messages: document.querySelectorAll('div[data-ad-preview="message"]').length,
      bodyHead: (document.body?.innerText || "").slice(0, 500),
    }))
    .catch(() => ({}));
  console.log("🧪 DEBUG:", JSON.stringify(dbg, null, 2));
  return dbg;
}

async function scrapeGroupOnce(page, rawUrl, maxPosts, scrollRounds) {
  const groupUrlM = normalizeToMobile(rawUrl);
  console.log("🔎 Scraping:", groupUrlM);

  await gotoStable(page, groupUrlM);

  if (await isLoginOrCheckpoint(page)) {
    console.log("⛔ Login/Checkpoint detected:", page.url());
    return { ok: false, reason: "login_or_checkpoint", groupUrl: rawUrl, groupName: "", posts: [] };
  }

  if (await looksRateLimitedOrBlocked(page)) {
    console.log("⛔ Looks rate-limited/blocked (content warning).");
    await debugSnapshot(page);
    return { ok: false, reason: "rate_limited_or_blocked", groupUrl: rawUrl, groupName: "", posts: [] };
  }

  // Ultra stable: force feed to appear
  const okFeed = await ensureFeedUltraStable(page, groupUrlM);
  const title = await page.title().catch(() => "");
  const groupName = title ? title.replace(" | Facebook", "").trim() : "";

  if (!okFeed) {
    console.log("❌ Feed never appeared for this run.");
    await debugSnapshot(page);
    return { ok: false, reason: "feed_not_rendered", groupUrl: rawUrl, groupName, posts: [] };
  }

  // join required check (after feed attempt too)
  const head = await page.evaluate(() => (document.body?.innerText || "").slice(0, 1400)).catch(() => "");
  if (/เข้าร่วม|ขอเข้าร่วม|request to join|join group|คุณต้องเข้าร่วมกลุ่ม/i.test(head)) {
    console.log("⛔ Looks like not a member / join required.");
    return { ok: false, reason: "not_member_or_join_required", groupUrl: rawUrl, groupName, posts: [] };
  }

  // รอบแรก (ก่อน scroll)
  const postsA = await extractStructuredPosts(page, maxPosts);

  // scroll
  await autoScroll(page, scrollRounds);

  // รอบสอง (หลัง scroll)
  const postsB = await extractStructuredPosts(page, maxPosts);

  const posts = mergeAndDedupePosts(postsA, postsB, maxPosts);

  console.log("📦 Posts found:", posts.length);
  if (!posts.length) {
    await debugSnapshot(page);
    return { ok: false, reason: "no_posts_matched_selector", groupUrl: rawUrl, groupName, posts: [] };
  }

  posts.slice(0, 2).forEach((p, i) => {
    const one = (p.content || "").replace(/\s+/g, " ").slice(0, 120);
    console.log(
      `🧾 Sample#${i + 1}: [${p.author || "-"}] (${p.timeText || "-"}) ${one}${(p.content || "").length > 120 ? "..." : ""}`
    );
  });

  return { ok: true, reason: "ok", groupUrl: rawUrl, groupName, posts };
}

async function scrapeGroupUltraStable(page, rawUrl, maxPosts, scrollRounds, retryPerGroup = 3) {
  for (let attempt = 1; attempt <= retryPerGroup; attempt++) {
    console.log(`🛡️ UltraStable attempt ${attempt}/${retryPerGroup} for group: ${rawUrl}`);

    const res = await scrapeGroupOnce(page, rawUrl, maxPosts, scrollRounds);

    // success
    if (res.ok) return res;

    // hard stop reasons
    if (res.reason === "login_or_checkpoint" || res.reason === "not_member_or_join_required") {
      return res;
    }

    // backoff
    const backoff = attempt * 6000 + rand(0, 4000);
    console.log(`⏳ Backoff ${backoff}ms (reason: ${res.reason})`);
    await sleep(backoff);

    // soft reset between attempts
    try {
      await page.goto("https://m.facebook.com/", { waitUntil: "domcontentloaded", timeout: 90000 });
      await jitterSleep(1500, 700);
    } catch {}
  }

  return { ok: false, reason: "failed_after_retries", groupUrl: rawUrl, groupName: "", posts: [] };
}

async function setupRequestBlocking(page) {
  await page.setRequestInterception(true);
  page.on("request", (req) => {
    const type = req.resourceType();
    // block heavy stuff
    if (type === "image" || type === "media" || type === "font") {
      return req.abort();
    }
    return req.continue();
  });
}

async function run() {
  const GROUP_URLS = parseGroupUrls(process.env.GROUP_URLS);
  if (!GROUP_URLS.length) {
    console.log("❌ GROUP_URLS empty");
    process.exit(1);
  }

  const spreadsheetId = process.env.GOOGLE_SHEET_ID;
  const sheetName = process.env.GOOGLE_SHEET_NAME || "ชีต1";
  const maxPosts = Number(process.env.MAX_POSTS_PER_GROUP || 10);
  const scrollRounds = Number(process.env.SCROLL_ROUNDS || 8);
  const retryPerGroup = Number(process.env.RETRY_PER_GROUP || 3);

  if (!spreadsheetId) {
    console.log("❌ GOOGLE_SHEET_ID not set");
    process.exit(1);
  }

  const credsRaw = process.env.GOOGLE_CREDENTIALS;
  if (!credsRaw) {
    console.log("❌ GOOGLE_CREDENTIALS not set");
    process.exit(1);
  }

  let sa;
  try {
    sa = JSON.parse(credsRaw);
  } catch {
    console.log("❌ GOOGLE_CREDENTIALS must be valid JSON string");
    process.exit(1);
  }

  console.log("🔐 Getting Google access token...");
  const accessToken = await getGoogleAccessTokenFromServiceAccount(sa, [
    "https://www.googleapis.com/auth/spreadsheets",
  ]);
  console.log("✅ Google token OK");

  const browser = await puppeteer.launch({
    headless: "new",
    args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
  });

  const page = await browser.newPage();
  await setupRequestBlocking(page);

  await page.setUserAgent(
    "Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1"
  );
  await page.setViewport({ width: 390, height: 844 });

  await applyCookies(page);

  const scrapedAtISO = new Date().toISOString();
  const allRows = [];
  const globalDedupe = new Set();

  for (const url of GROUP_URLS) {
    try {
      await jitterSleep(1200, 1000); // jitter between groups
      const result = await scrapeGroupUltraStable(page, url, maxPosts, scrollRounds, retryPerGroup);

      console.log("=================================");
      console.log("URL:", url);
      console.log("STATUS:", result.ok ? "✅ OK" : `❌ ${result.reason}`);
      console.log("Group:", result.groupName || "(unknown)");
      console.log("Posts:", result.posts.length);
      console.log("=================================");

      for (const post of result.posts) {
        const purl = post.postUrl ? toWww(post.postUrl) : "";
        const key =
          purl ||
          hashShort(
            `${result.groupName}|${post.author}|${post.timeText}|${(post.content || "").slice(0, 300)}`
          );

        if (globalDedupe.has(key)) continue;
        globalDedupe.add(key);

        allRows.push(
          toSheetRow({
            groupUrl: url,
            groupName: result.groupName || "",
            post: { ...post, postUrl: purl || post.postUrl || "" },
            scrapedAtISO,
          })
        );
      }
    } catch (e) {
      console.log("💥 Error scraping:", url, "|", e?.message || e);
    }
  }

  await browser.close();

  if (!allRows.length) {
    console.log("⚠️ No rows to append (no posts found).");
    return;
  }

  console.log(`🧾 Appending ${allRows.length} rows to Google Sheet...`);
  const resp = await appendToSheet({
    spreadsheetId,
    sheetName,
    accessToken,
    rows: allRows,
  });

  console.log("✅ Appended to Sheet:", JSON.stringify(resp.updates || resp, null, 2));
}

run().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
