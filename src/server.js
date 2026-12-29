// src/server.js - AS Cloud Dedicated Realtime Messaging & Gmail Verification Service
import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import fs from "fs";
import path from "path";
import { spawn } from "child_process";
import nodemailer from "nodemailer";
import { TelegramClient, Api } from "telegram";
import { StringSession } from "telegram/sessions/index.js";
import { NewMessage } from "telegram/events/index.js";
import makeWASocket, { useMultiFileAuthState, DisconnectReason, fetchLatestWaWebVersion, fetchLatestBaileysVersion, Browsers } from "@whiskeysockets/baileys";
import QRCode from "qrcode";
import sharp from "sharp";
import pino from "pino";
import { loadEncryptedVault } from "../scripts/vault.mjs";

dotenv.config();
loadEncryptedVault();

const PORT = parseInt(process.env.PORT, 10) || 8000;
const TG_API_ID = parseInt(process.env.TELEGRAM_API_ID, 10) || 0;
const TG_API_HASH = process.env.TELEGRAM_API_HASH || "";
const TG_SESSION = process.env.TELEGRAM_SESSION || "";
const TG_CHANNEL = process.env.TELEGRAM_CHANNEL_ID || "";
const TG_BOT_USERNAME = process.env.TELEGRAM_BOT_USERNAME || "Seven1tel_Number_Bot";
const TG_MUSIC_BOT_USERNAME = process.env.TELEGRAM_MUSIC_BOT || "MusicsHuntersbot";

const app = express();
app.use(cors());
app.use(express.json({ limit: "15mb" }));

// ---------------------------------------------------------------------------
// Telegram Client Singleton (Persistent Keep-Alive Connection)
// ---------------------------------------------------------------------------
let tgClient = null;
let isTgConnected = false;
let connectionPromise = null;
let isTgHandlerAttached = false;

// Pending Telegram Verification Sessions (code -> session)
const PENDING_TG_CODES = new Map();

function setupTelegramAuthHandler(client) {
  if (isTgHandlerAttached) return;
  isTgHandlerAttached = true;
  console.log("[Telegram Auth] Initializing incoming verification message listener...");

  client.addEventHandler(async (event) => {
    try {
      const message = event.message;
      if (!message || message.out) return; // Only process incoming messages

      const rawText = (message.message || "").trim();
      if (!rawText) return;

      console.log(`[Telegram Auth] Incoming message from peer:`, message.peerId, `Text: "${rawText}"`);

      // Match code: e.g. "AS-12345" or "12345"
      const match = rawText.match(/AS-\d{4,6}/i) || rawText.match(/\b\d{5}\b/) || rawText.match(/\b([A-Z0-9]{5,8})\b/i);
      let foundCode = null;
      let pending = null;

      if (match) {
        let candidate = match[0].toUpperCase();
        if (/^\d{5}$/.test(candidate)) candidate = `AS-${candidate}`;
        foundCode = candidate;
        if (PENDING_TG_CODES.has(candidate)) {
          pending = PENDING_TG_CODES.get(candidate);
        }
      }

      if (!pending) {
        for (const [codeKey, record] of PENDING_TG_CODES.entries()) {
          if (rawText.toUpperCase().includes(codeKey.toUpperCase())) {
            foundCode = codeKey;
            pending = record;
            break;
          }
        }
      }

      // If no valid verification code candidate was found, ignore message
      if (!foundCode) {
        console.log(`[Telegram Auth] Non-auth message ignored: "${rawText}"`);
        return;
      }

      console.log(`[Telegram Auth] PROCESSING code ${foundCode} (pending user: ${pending?.username || 'auto'})`);

      // 1. REACTION TO INCOMING MESSAGE (Primary User Requirement)
      try {
        let peer = null;
        try {
          peer = await client.getInputEntity(message.peerId);
        } catch (_) {
          peer = message.peerId;
        }
        await client.invoke(
          new Api.messages.SendReaction({
            peer: peer,
            msgId: message.id,
            reaction: [new Api.ReactionEmoji({ emoticon: "👍" })],
          })
        );
        console.log(`[Telegram Auth] Reaction 👍 sent to message ${message.id}`);
      } catch (reactErr) {
        console.warn(`[Telegram Auth] Primary reaction failed, attempting fallback:`, reactErr.message);
        try {
          let peer = null;
          try { peer = await client.getInputEntity(message.peerId); } catch (_) { peer = message.peerId; }
          await client.invoke(
            new Api.messages.SendReaction({
              peer: peer,
              msgId: message.id,
              reaction: [new Api.ReactionEmoji({ emoticon: "❤️" })],
            })
          );
          console.log(`[Telegram Auth] Fallback reaction ❤️ sent!`);
        } catch (_) {}
      }

      // 2. EXTRACT SENDER INFO
      let senderInfo = {};
      try {
        const sender = await message.getSender();
        if (sender) {
          senderInfo = {
            id: sender.id ? sender.id.toString() : null,
            username: sender.username || null,
            firstName: sender.firstName || "",
            lastName: sender.lastName || "",
            phone: sender.phone || null,
          };
        }
      } catch (_) {}

      // 3. REPLY CONFIRMATION
      const displayName = pending?.username || senderInfo.username || senderInfo.firstName || "User";
      try {
        await client.sendMessage(message.peerId, {
          message: `✨ Verification Successful!\n\nWelcome to AS Cloud, @${displayName}!\nYour account is now verified and logged in. Return to your browser to continue.`,
          replyTo: message.id,
        });
        console.log(`[Telegram Auth] Confirmation reply sent to @${displayName}`);
      } catch (replyErr) {
        console.warn("[Telegram Auth] Reply message warning:", replyErr.message);
      }

      // 4. MARK VERIFIED IN RELAY MEMORY
      const verifiedRecord = pending || {
        code: foundCode,
        username: displayName,
        createdAt: Date.now(),
        expiresAt: Date.now() + 10 * 60 * 1000,
      };
      verifiedRecord.status = "verified";
      verifiedRecord.telegramUser = senderInfo;
      verifiedRecord.verifiedAt = Date.now();
      PENDING_TG_CODES.set(foundCode, verifiedRecord);

      // 5. NOTIFY MAIN VERCEL API
      try {
        const notifyResp = await fetch("https://asllm.vercel.app/api/msg?action=tg_login_confirm", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            code: foundCode,
            username: pending?.username || displayName || "",
            telegramUser: senderInfo,
          }),
        });
        const notifyData = await notifyResp.json();
        console.log(`[Telegram Auth] Notified main API of verified login for @${displayName}:`, notifyData);
      } catch (postErr) {
        console.warn("[Telegram Auth] Could not notify main API:", postErr.message);
      }

    } catch (err) {
      console.error("[Telegram Auth Event Handler Error]", err);
    }
  }, new NewMessage({ incoming: true }));
}

async function getTelegramClient() {
  if (tgClient && isTgConnected) return tgClient;
  if (connectionPromise) return connectionPromise;

  connectionPromise = (async () => {
    try {
      if (!TG_SESSION) {
        console.warn("[Telegram] TG_SESSION is not set!");
        return null;
      }
      const session = new StringSession(TG_SESSION);
      tgClient = new TelegramClient(session, TG_API_ID, TG_API_HASH, {
        connectionRetries: 10,
        requestRetries: 3,
        floodSleepThreshold: 60,
        baseLogger: null,
        useWSS: false,
        autoReconnect: true,
      });

      console.log("[Telegram] Connecting persistent MTProto client...");
      await tgClient.connect();
      isTgConnected = true;
      console.log("[Telegram] Client connected successfully and active!");

      setupTelegramAuthHandler(tgClient);

      return tgClient;
    } catch (err) {
      console.error("[Telegram] Connection error:", err);
      isTgConnected = false;
      tgClient = null;
      return null;
    } finally {
      connectionPromise = null;
    }
  })();

  return connectionPromise;
}

// Memory Caches with TTL for sub-5ms responses
const channelCache = { data: null, timestamp: 0 };
const profileCache = new Map(); // cleanId -> { data, timestamp }
const sseClients = new Set();

// ---------------------------------------------------------------------------
// Health Status
// ---------------------------------------------------------------------------
app.get("/health", (req, res) => {
  const gmailConfigured = Boolean(process.env.GMAIL_USER && process.env.GMAIL_APP_PASSWORD);
  res.json({
    status: "ok",
    service: "as-telegram-relay",
    email: gmailConfigured ? "gmail_smtp" : "unconfigured",
    telegram: isTgConnected ? "connected" : "standby",
    uptime_sec: Math.floor(process.uptime()),
    timestamp: Date.now(),
  });
});

// ---------------------------------------------------------------------------
// 1. Channel Messages Fetcher (Ultra-Fast with 10s Cache)
// ---------------------------------------------------------------------------
app.all(["/api/updates", "/channel"], async (req, res) => {
  const limit = Math.min(parseInt(req.query.limit, 10) || 25, 50);
  const now = Date.now();

  // Return cached result if within 8s
  if (channelCache.data && now - channelCache.timestamp < 8000) {
    return res.json({ success: true, cached: true, ...channelCache.data });
  }

  try {
    const client = await getTelegramClient();
    if (!client) {
      return res.status(503).json({ success: false, error: "Telegram client offline." });
    }

    let messages = [];
    try {
      const entity = await client.getEntity(TG_CHANNEL);
      messages = await client.getMessages(entity, { limit });
    } catch (_) {
      const chanId = BigInt(TG_CHANNEL.replace(/^-100/, ""));
      messages = await client.getMessages(chanId, { limit });
    }

    const cleanMessages = messages
      .filter((m) => m && (m.message || m.media))
      .map((m) => {
        let photoUrl = null;
        if (m.media?.photo) {
          photoUrl = `/api/updates?media=photo&msg_id=${m.id}`;
        }
        return {
          id: m.id,
          date: (m.date || 0) * 1000,
          text: (m.message || "").trim(),
          photo: photoUrl,
          has_media: Boolean(m.media),
          views: m.views || 0,
        };
      });

    const payload = {
      channelTitle: "Live Updates Feed",
      messages: cleanMessages,
      fetchedAt: Date.now(),
    };

    channelCache.data = payload;
    channelCache.timestamp = now;

    res.json({ success: true, cached: false, ...payload });
  } catch (err) {
    console.error("[Channel]", err);
    res.status(500).json({ success: false, error: String(err.message || err) });
  }
});

// ---------------------------------------------------------------------------
// 2. Telegram Profile Lookup (MTProto Entity Resolution)
// ---------------------------------------------------------------------------
app.all(["/api/telegram", "/profile"], async (req, res) => {
  const query = (req.query.q || req.query.username || req.query.id || req.body?.q || "").trim();
  if (!query) {
    return res.status(400).json({ success: false, error: "Missing username or numeric ID." });
  }

  const clean = query.replace(/^@/, "").replace(/^https?:\/\/t\.me\//, "").trim();
  const now = Date.now();
  if (profileCache.has(clean)) {
    const c = profileCache.get(clean);
    if (now - c.timestamp < 30000) {
      return res.json({ success: true, cached: true, ...c.data });
    }
  }

  try {
    const client = await getTelegramClient();
    if (!client) {
      return res.status(503).json({ success: false, error: "Telegram client offline." });
    }

    let entity = null;
    try {
      entity = await client.getEntity(clean);
    } catch (_) {
      if (/^\d+$/.test(clean)) {
        entity = await client.getEntity(BigInt(clean)).catch(() => null);
      }
    }

    if (!entity) {
      return res.status(404).json({ success: false, message: `Profile @${clean} not found.` });
    }

    const firstName = entity.firstName || "";
    const lastName = entity.lastName || "";
    const title = entity.title || `${firstName} ${lastName}`.trim() || clean;
    const isBot = Boolean(entity.bot);
    const isVerified = Boolean(entity.verified);
    const username = entity.username || null;
    const id = entity.id ? entity.id.toString() : clean;

    const data = {
      id,
      name: title,
      username,
      isBot,
      isVerified,
      link: username ? `https://t.me/${username}` : `tg://user?id=${id}`,
      webLink: `https://web.telegram.org/a/#${id}`,
      type: entity.broadcast ? "channel" : entity.megagroup ? "supergroup" : "user",
    };

    profileCache.set(clean, { data, timestamp: now });
    res.json({ success: true, cached: false, ...data });
  } catch (err) {
    console.error("[Profile]", err);
    res.status(500).json({ success: false, error: String(err.message || err) });
  }
});

// ---------------------------------------------------------------------------
// 3. Realtime Messaging Relay & In-Memory SSE Event Stream
// ---------------------------------------------------------------------------
const RECENT_MESSAGES = [];
const RELAY_CHATS = new Map(); // chatId -> array of messages

app.get("/api/msg/events", (req, res) => {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();

  res.write(`data: ${JSON.stringify({ type: "connected", time: Date.now() })}\n\n`);
  sseClients.add(res);

  req.on("close", () => {
    sseClients.delete(res);
  });
});

app.post(["/api/msg/send_message", "/api/msg/send"], (req, res) => {
  const msg = req.body?.message || req.body;
  const chatId = msg?.chatId || req.body?.chatId;
  if (!msg || !chatId) return res.status(400).json({ error: "Missing message or chatId" });

  const record = {
    ...msg,
    chatId,
    receivedAt: Date.now(),
  };

  if (!RELAY_CHATS.has(chatId)) RELAY_CHATS.set(chatId, []);
  const list = RELAY_CHATS.get(chatId);
  list.push(record);
  if (list.length > 200) list.shift();

  RECENT_MESSAGES.push(record);
  if (RECENT_MESSAGES.length > 500) RECENT_MESSAGES.shift();

  // Broadcast to all active clients
  const payload = JSON.stringify({ type: "new_message", data: record });
  for (const client of sseClients) {
    try {
      client.write(`data: ${payload}\n\n`);
    } catch (_) {}
  }

  res.json({ status: "ok", message: record });
});

app.get(["/api/msg/get_messages", "/api/msg/messages"], (req, res) => {
  const chatId = req.query.chatId;
  if (!chatId) return res.status(400).json({ error: "Missing chatId" });
  const messages = RELAY_CHATS.get(chatId) || [];
  res.json({ status: "ok", messages });
});

app.get("/api/msg/sync", (req, res) => {
  const chatId = req.query.chatId;
  const since = parseInt(req.query.since || "0", 10);
  const msgs = RELAY_CHATS.get(chatId) || [];
  const newMessages = since > 0 ? msgs.filter((m) => m.timestamp > since) : msgs;
  res.json({ status: "ok", chatId, newMessages, timestamp: Date.now() });
});

app.post("/api/msg/sync", (req, res) => {
  const { message, chatId } = req.body || {};
  if (!message) return res.status(400).json({ error: "Missing message payload" });

  const record = {
    ...message,
    chatId: chatId || "global",
    receivedAt: Date.now(),
  };

  if (chatId) {
    if (!RELAY_CHATS.has(chatId)) RELAY_CHATS.set(chatId, []);
    const list = RELAY_CHATS.get(chatId);
    list.push(record);
    if (list.length > 200) list.shift();
  }

  RECENT_MESSAGES.push(record);
  if (RECENT_MESSAGES.length > 500) RECENT_MESSAGES.shift();

  // Broadcast to all active clients
  const payload = JSON.stringify({ type: "new_message", data: record });
  for (const client of sseClients) {
    try {
      client.write(`data: ${payload}\n\n`);
    } catch (_) {}
  }

  res.json({ success: true, id: record.id || Date.now() });
});

app.get("/api/msg/poll", (req, res) => {
  const since = parseInt(req.query.since, 10) || 0;
  const filtered = RECENT_MESSAGES.filter((m) => m.receivedAt > since);
  res.json({ success: true, count: filtered.length, messages: filtered });
});

// ---------------------------------------------------------------------------
// 4. Telegram Login & Verification Endpoints
// ---------------------------------------------------------------------------
app.post("/api/tg/register_code", (req, res) => {
  const { code, username } = req.body || {};
  if (!code || !username) {
    return res.status(400).json({ success: false, error: "Missing code or username" });
  }
  const cleanCode = code.toUpperCase().trim();
  const record = {
    code: cleanCode,
    username: username.toLowerCase().trim(),
    status: "pending",
    createdAt: Date.now(),
    expiresAt: Date.now() + 10 * 60 * 1000,
  };
  PENDING_TG_CODES.set(cleanCode, record);
  console.log(`[Telegram Auth] Registered code: ${cleanCode} for @${record.username}`);
  res.json({ success: true, record });
});

app.get("/api/tg/check_code", (req, res) => {
  const code = (req.query.code || "").toUpperCase().trim();
  if (!code) return res.status(400).json({ success: false, error: "Missing code" });
  const record = PENDING_TG_CODES.get(code);
  if (!record) return res.json({ success: false, status: "not_found" });
  res.json({ success: true, status: record.status, record });
});

// ---------------------------------------------------------------------------
// 4b. WhatsApp Baileys Verification & Reaction Service
// ---------------------------------------------------------------------------
const PENDING_WA_CODES = new Map();
let waSock = null;
let waStatus = "disconnected";
let waLinkedNumber = process.env.WA_LINKED_NUMBER || "";
let currentWaQR = null;
let waReconnectTimer = null;
let waStarting = false;
const waAuthDir = path.resolve("config/baileys_auth");

function scheduleWaReconnect(delayMs = 2000) {
  if (waReconnectTimer) {
    clearTimeout(waReconnectTimer);
    waReconnectTimer = null;
  }
  waReconnectTimer = setTimeout(() => {
    waReconnectTimer = null;
    startWhatsAppRelay();
  }, delayMs);
}

async function startWhatsAppRelay() {
  if (waStarting) return;
  waStarting = true;
  if (waReconnectTimer) {
    clearTimeout(waReconnectTimer);
    waReconnectTimer = null;
  }
  if (!fs.existsSync(waAuthDir)) fs.mkdirSync(waAuthDir, { recursive: true });

  try {
    if (waSock) {
      try { waSock.ev.removeAllListeners(); } catch (_) {}
      try { waSock.end(undefined); } catch (_) {}
      waSock = null;
    }

    const { state, saveCreds } = await useMultiFileAuthState(waAuthDir);
    let waVer = await fetchLatestWaWebVersion().catch(() => null);
    if (!waVer?.isLatest) {
      waVer = await fetchLatestBaileysVersion().catch(() => null);
    }
    const version = waVer?.version;
    waStatus = "connecting";

    const sock = makeWASocket({
      ...(version ? { version } : {}),
      auth: state,
      logger: pino({ level: "silent" }),
      printQRInTerminal: false,
      browser: Browsers.ubuntu("Chrome"),
    });
    waSock = sock;

    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("connection.update", async (update) => {
      if (waSock !== sock) return;
      const { connection, lastDisconnect, qr } = update;
      if (qr) {
        currentWaQR = await QRCode.toDataURL(qr, { width: 360, margin: 2 });
        waStatus = "qr_ready";
        console.log("[WhatsApp] New QR code ready at /api/wa/qr");
      }

      if (connection === "open") {
        waStatus = "online";
        currentWaQR = null;
        waLinkedNumber = sock.user?.id?.split(":")[0] || waLinkedNumber || process.env.WA_LINKED_NUMBER || "";
        console.log(`[WhatsApp] Connected successfully as +${waLinkedNumber}`);
      }

      if (connection === "close") {
        const reason = lastDisconnect?.error?.output?.statusCode;
        const loggedOut = reason === DisconnectReason.loggedOut;
        waStatus = loggedOut ? "logged_out" : "disconnected";
        console.log(`[WhatsApp] Connection closed (reason: ${reason}, loggedOut: ${loggedOut})`);
        if (loggedOut) {
          currentWaQR = null;
          waLinkedNumber = "";
          try { fs.rmSync(waAuthDir, { recursive: true, force: true }); } catch (_) {}
          scheduleWaReconnect(1500);
        } else {
          scheduleWaReconnect(3000);
        }
      }
    });

    // Incoming WhatsApp verification listener
    sock.ev.on("messages.upsert", async ({ messages, type }) => {
      if (type !== "notify") return;
      for (const msg of messages) {
        if (msg.key.fromMe || !msg.message) continue;
        const rawText = (msg.message?.conversation || msg.message?.extendedTextMessage?.text || msg.message?.imageMessage?.caption || "").trim();
        if (!rawText) continue;

        console.log(`[WhatsApp Auth] Incoming message from ${msg.key.remoteJid}: "${rawText}"`);

        // Match verification code (e.g. "AS-58291" or "58291")
        const match = rawText.match(/AS-\d{4,6}/i) || rawText.match(/\b\d{5}\b/);
        let foundCode = null;
        let pending = null;

        if (match) {
          let candidate = match[0].toUpperCase();
          if (/^\d{5}$/.test(candidate)) candidate = `AS-${candidate}`;
          foundCode = candidate;
          if (PENDING_WA_CODES.has(candidate)) {
            pending = PENDING_WA_CODES.get(candidate);
          }
        }

        if (!pending) {
          for (const [codeKey, record] of PENDING_WA_CODES.entries()) {
            if (rawText.toUpperCase().includes(codeKey.toUpperCase())) {
              foundCode = codeKey;
              pending = record;
              break;
            }
          }
        }

        if (!foundCode) continue;

        // Extract sender info
        const senderPhone = (msg.key.remoteJid || "").split("@")[0].replace(/[^0-9]/g, "");

        // If a specific phone was registered for this code, verify sender phone matches!
        if (pending && pending.phone) {
          const expectedPhone = pending.phone.replace(/[^0-9]/g, "");
          const matchExact = (senderPhone === expectedPhone);
          const matchSuffix = (expectedPhone.length >= 7 && senderPhone.length >= 7 && (senderPhone.endsWith(expectedPhone.slice(-10)) || expectedPhone.endsWith(senderPhone.slice(-10))));
          if (!matchExact && !matchSuffix) {
            console.warn(`[WhatsApp Auth] Code ${foundCode} matched but sender phone ${senderPhone} does not match expected ${expectedPhone}`);
            continue;
          }
        }

        console.log(`[WhatsApp Auth] Verified code ${foundCode} from +${senderPhone}`);

        // 1. REACTION ONLY (Strict requirement: account sends zero text messages, ONLY reaction ✅)
        try {
          await waSock.sendMessage(msg.key.remoteJid, {
            react: {
              text: "✅",
              key: msg.key,
            },
          });
          console.log(`[WhatsApp Auth] Sent reaction ✅ to message ${msg.key.id}`);
        } catch (reactErr) {
          console.warn("[WhatsApp Auth] Reaction error:", reactErr.message);
        }

        const pushName = msg.pushName || `+${senderPhone}`;
        const displayName = pending?.username || `wa_${senderPhone.slice(-6)}`;

        // 2. Mark verified in relay memory
        const verifiedRecord = pending || {
          code: foundCode,
          phone: senderPhone,
          username: displayName,
          createdAt: Date.now(),
          expiresAt: Date.now() + 10 * 60 * 1000,
        };
        verifiedRecord.status = "verified";
        verifiedRecord.phone = senderPhone;
        verifiedRecord.whatsapp = { phone: senderPhone, pushName, jid: msg.key.remoteJid };
        verifiedRecord.verifiedAt = Date.now();
        PENDING_WA_CODES.set(foundCode, verifiedRecord);

        // 3. Notify main Vercel API
        try {
          await fetch("https://asllm.vercel.app/api/msg?action=wa_login_confirm", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              code: foundCode,
              phone: senderPhone,
              username: pending?.username || displayName,
              whatsapp: { phone: senderPhone, pushName },
            }),
          });
        } catch (_) {}
      }
    });
  } catch (err) {
    console.error("[WhatsApp Relay Init Error]", err.message);
    waStatus = "error";
    scheduleWaReconnect(4000);
  } finally {
    waStarting = false;
  }
}

app.post("/api/wa/register_code", (req, res) => {
  const { code, phone, username } = req.body || {};
  if (!code || (!phone && !username)) {
    return res.status(400).json({ success: false, error: "Missing code, phone, or username" });
  }
  const cleanCode = code.toUpperCase().trim();
  const cleanPhone = phone ? String(phone).replace(/[^0-9]/g, "") : null;
  const cleanUsername = username ? username.toLowerCase().trim() : (cleanPhone ? `wa_${cleanPhone.slice(-6)}` : "wa_user");
  const record = {
    code: cleanCode,
    phone: cleanPhone,
    username: cleanUsername,
    status: "pending",
    createdAt: Date.now(),
    expiresAt: Date.now() + 10 * 60 * 1000,
  };
  PENDING_WA_CODES.set(cleanCode, record);
  console.log(`[WhatsApp Auth] Registered code: ${cleanCode} for phone ${cleanPhone || 'n/a'} (@${record.username})`);
  res.json({ success: true, record });
});

app.get("/api/wa/check_code", (req, res) => {
  const code = (req.query.code || "").toUpperCase().trim();
  if (!code) return res.status(400).json({ success: false, error: "Missing code" });
  const record = PENDING_WA_CODES.get(code);
  if (!record) return res.json({ success: false, status: "not_found" });
  res.json({ success: true, status: record.status, record });
});

app.get("/api/wa/status", (req, res) => {
  res.set("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  res.json({
    status: waStatus,
    phone: waLinkedNumber || process.env.WA_LINKED_NUMBER || "",
    hasQR: !!currentWaQR,
  });
});

function escapeSvgText(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

async function buildOtpCardImage({ code, phone, username }) {
  const safeCode = escapeSvgText(code);
  const safePhone = escapeSvgText(`+${phone}`);
  const accountLabel = username ? `@${String(username).replace(/^@/, "")}` : safePhone;
  const safeAccount = escapeSvgText(accountLabel.slice(0, 24));
  const issuedTime = escapeSvgText(
    new Date().toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hour12: true, timeZone: "UTC" }) + " UTC"
  );

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="520" viewBox="0 0 900 520">
  <defs>
    <radialGradient id="topGlow" cx="50%" cy="0%" r="75%">
      <stop offset="0%" stop-color="#ffffff" stop-opacity="0.08"/>
      <stop offset="100%" stop-color="#000000" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="cardBg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#111114"/>
      <stop offset="100%" stop-color="#08080a"/>
    </linearGradient>
  </defs>
  <rect width="900" height="520" fill="#000000"/>
  <rect width="900" height="520" fill="url(#topGlow)"/>
  <rect x="44" y="38" width="812" height="444" rx="30" fill="url(#cardBg)" stroke="#26262b" stroke-width="1.5"/>

  <rect x="82" y="72" width="44" height="44" rx="13" fill="#18181d" stroke="#2c2c32" stroke-width="1.2"/>
  <path d="M104 83 L115 88 V97 C115 104 110 109 104 111 C98 109 93 104 93 97 V88 Z" fill="none" stroke="#ffffff" stroke-width="2" stroke-linejoin="round"/>
  <text x="142" y="95" fill="#ffffff" font-family="DejaVu Sans, Liberation Sans, Arial, sans-serif" font-size="22" font-weight="700">AS Cloud</text>
  <text x="142" y="114" fill="#8e8e93" font-family="DejaVu Sans, Liberation Sans, Arial, sans-serif" font-size="13" font-weight="500">Account Security</text>

  <rect x="684" y="78" width="134" height="30" rx="15" fill="#162b1d" stroke="#255436" stroke-width="1"/>
  <circle cx="702" cy="93" r="4" fill="#34c759"/>
  <text x="714" y="98" fill="#4ade80" font-family="DejaVu Sans, Liberation Sans, Arial, sans-serif" font-size="12" font-weight="700" letter-spacing="0.8">VERIFIED OTP</text>

  <text x="450" y="170" text-anchor="middle" fill="#a1a1aa" font-family="DejaVu Sans, Liberation Sans, Arial, sans-serif" font-size="15" font-weight="500">One-Time Verification Code</text>

  <rect x="130" y="192" width="640" height="114" rx="22" fill="#16161b" stroke="#2d2d35" stroke-width="1.5"/>
  <text x="450" y="268" text-anchor="middle" fill="#ffffff" font-family="DejaVu Sans Mono, Liberation Mono, monospace" font-size="62" font-weight="700" letter-spacing="14">${safeCode}</text>

  <rect x="82" y="336" width="236" height="68" rx="16" fill="#111115" stroke="#222228" stroke-width="1"/>
  <text x="102" y="361" fill="#71717a" font-family="DejaVu Sans, Liberation Sans, Arial, sans-serif" font-size="11" font-weight="600" letter-spacing="0.7">ACCOUNT</text>
  <text x="102" y="387" fill="#f4f4f5" font-family="DejaVu Sans, Liberation Sans, Arial, sans-serif" font-size="16" font-weight="600">${safeAccount}</text>

  <rect x="332" y="336" width="236" height="68" rx="16" fill="#111115" stroke="#222228" stroke-width="1"/>
  <text x="352" y="361" fill="#71717a" font-family="DejaVu Sans, Liberation Sans, Arial, sans-serif" font-size="11" font-weight="600" letter-spacing="0.7">WHATSAPP</text>
  <text x="352" y="387" fill="#f4f4f5" font-family="DejaVu Sans, Liberation Sans, Arial, sans-serif" font-size="16" font-weight="600">${safePhone}</text>

  <rect x="582" y="336" width="236" height="68" rx="16" fill="#111115" stroke="#222228" stroke-width="1"/>
  <text x="602" y="361" fill="#71717a" font-family="DejaVu Sans, Liberation Sans, Arial, sans-serif" font-size="11" font-weight="600" letter-spacing="0.7">VALIDITY</text>
  <text x="602" y="387" fill="#f4f4f5" font-family="DejaVu Sans, Liberation Sans, Arial, sans-serif" font-size="16" font-weight="600">10 Minutes</text>

  <text x="82" y="448" fill="#636366" font-family="DejaVu Sans, Liberation Sans, Arial, sans-serif" font-size="12">Never share this code with anyone.</text>
  <text x="818" y="448" text-anchor="end" fill="#636366" font-family="DejaVu Sans, Liberation Sans, Arial, sans-serif" font-size="12">${issuedTime}</text>
</svg>`;

  return sharp(Buffer.from(svg)).png({ compressionLevel: 9 }).toBuffer();
}

app.post("/api/wa/send_otp", async (req, res) => {
  const { phone, code, username } = req.body || {};
  const cleanPhone = String(phone || "").replace(/[^0-9]/g, "");
  const cleanCode = String(code || "").replace(/[^0-9]/g, "") || String(code || "").trim();
  if (!cleanPhone || !cleanCode) {
    return res.status(400).json({ success: false, error: "Missing phone number or verification code." });
  }
  if (!waSock || waStatus !== "online") {
    return res.status(503).json({ success: false, error: `WhatsApp relay is currently ${waStatus}. Please scan QR code first.` });
  }

  try {
    let targetJid = `${cleanPhone}@s.whatsapp.net`;
    let altLid = null;
    try {
      const checkRes = await waSock.onWhatsApp(cleanPhone);
      const first = Array.isArray(checkRes) ? checkRes[0] : checkRes;
      if (first && first.exists === false) {
        return res.status(400).json({ success: false, error: "This phone number is not registered on WhatsApp." });
      }
      if (first?.jid) targetJid = first.jid;
      if (first?.lid) altLid = first.lid;
    } catch (_) {}

    const otpText = [
      "🔐 *AS Cloud Security*",
      "",
      "Your single-use verification code is:",
      "",
      `\`\`\`${cleanCode}\`\`\``,
      "",
      "_Valid for 10 minutes. Never share this code with anyone._",
    ].join("\n");

    let otpImageBuffer = null;
    try {
      otpImageBuffer = await buildOtpCardImage({ code: cleanCode, phone: cleanPhone, username });
    } catch (imgErr) {
      console.warn(`[WhatsApp OTP] Image card render skipped:`, imgErr.message);
    }

    const sendOtpToJid = async (destJid) => {
      if (otpImageBuffer) {
        try {
          const sent = await waSock.sendMessage(destJid, { image: otpImageBuffer, caption: otpText });
          return { mode: "image_with_text", jid: destJid, messageId: sent?.key?.id || null };
        } catch (imgSendErr) {
          console.warn(`[WhatsApp OTP] Image send fallback for ${destJid}:`, imgSendErr.message);
        }
      }
      const sent = await waSock.sendMessage(destJid, { text: otpText });
      return { mode: "formatted_text", jid: destJid, messageId: sent?.key?.id || null };
    };

    let result;
    try {
      result = await sendOtpToJid(targetJid);
    } catch (primaryErr) {
      if (altLid && String(primaryErr?.message || "").includes("No sessions")) {
        result = await sendOtpToJid(altLid);
      } else {
        throw primaryErr;
      }
    }
    console.log(`[WhatsApp OTP] Sent (${result.mode}) ${cleanCode} to +${cleanPhone} (${result.jid})`);
    return res.json({ success: true, ...result });
  } catch (err) {
    console.error(`[WhatsApp OTP] Send failed for +${cleanPhone}:`, err.message);
    return res.status(500).json({ success: false, error: err.message || "Failed to send WhatsApp OTP." });
  }
});

app.get("/api/wa/qr", async (req, res) => {
  res.set("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  if (req.query.fresh === "1") {
    try { waSock?.ev?.removeAllListeners?.(); } catch (_) {}
    try { await waSock?.logout?.(); } catch (_) {}
    try { waSock?.end?.(undefined); } catch (_) {}
    waSock = null;
    currentWaQR = null;
    waLinkedNumber = "";
    waStatus = "connecting";
    try { fs.rmSync(waAuthDir, { recursive: true, force: true }); } catch (_) {}
    scheduleWaReconnect(300);
    return res.redirect("/api/wa/qr");
  }
  if (req.query.format === "json") {
    return res.json({ status: waStatus, qr: currentWaQR, phone: waLinkedNumber });
  }
  const initialQR = currentWaQR || "";
  const isOnline = waStatus === "online";
  res.send(`<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Link WhatsApp - AS Cloud</title>
</head>
<body style="margin:0;min-height:100vh;background:#000000;color:#f5f5f7;font-family:-apple-system,BlinkMacSystemFont,'Inter',sans-serif;display:flex;align-items:center;justify-content:center;padding:24px;box-sizing:border-box;">
  <div style="width:100%;max-width:420px;background:#0c0c0e;border:1px solid rgba(255,255,255,0.1);border-radius:20px;padding:28px 24px;text-align:center;">
    <h2 id="title" style="margin:0 0 8px;font-size:20px;font-weight:700;">${isOnline ? "WhatsApp linked as +" + waLinkedNumber : "Scan to Link WhatsApp"}</h2>
    <p id="subtitle" style="margin:0 0 18px;color:#8e8e93;font-size:13px;">${isOnline ? "Your linked account is ready to send 6-digit OTPs." : "Open WhatsApp &rarr; Linked Devices &rarr; Link a Device"}</p>
    <div id="qrBox" style="background:#ffffff;padding:14px;display:${initialQR && !isOnline ? "inline-block" : "none"};border-radius:16px;margin:6px auto 16px;">
      <img id="qrImg" src="${initialQR}" width="280" height="280" alt="WhatsApp QR Code" style="display:block;border-radius:6px;" />
    </div>
    <div id="waitBox" style="display:${!initialQR && !isOnline ? "block" : "none"};padding:48px 16px;color:#8e8e93;font-size:14px;">
      Generating QR code...
    </div>
    <div id="linkedBox" style="display:${isOnline ? "block" : "none"};padding:12px 0;">
      <div style="color:#34c759;font-weight:600;margin-bottom:18px;">Connected &amp; Ready</div>
      <a href="/api/wa/qr?fresh=1" style="display:inline-block;padding:10px 18px;border-radius:999px;background:#ffffff;color:#000000;text-decoration:none;font-weight:700;font-size:14px;">Link Different Account</a>
    </div>
    <div id="statusBadge" style="margin-top:10px;font-size:12px;color:#636366;">Status: ${waStatus}</div>
  </div>
  <script>
    async function syncQR() {
      try {
        const r = await fetch('/api/wa/qr?format=json&t=' + Date.now(), { cache: 'no-store' });
        const d = await r.json();
        const title = document.getElementById('title');
        const subtitle = document.getElementById('subtitle');
        const qrBox = document.getElementById('qrBox');
        const qrImg = document.getElementById('qrImg');
        const waitBox = document.getElementById('waitBox');
        const linkedBox = document.getElementById('linkedBox');
        const badge = document.getElementById('statusBadge');
        badge.textContent = 'Status: ' + (d.status || 'connecting');
        if (d.status === 'online') {
          title.textContent = 'WhatsApp linked as +' + (d.phone || '');
          subtitle.textContent = 'Your linked account is ready to send 6-digit OTPs.';
          qrBox.style.display = 'none';
          waitBox.style.display = 'none';
          linkedBox.style.display = 'block';
          return;
        }
        linkedBox.style.display = 'none';
        title.textContent = 'Scan to Link WhatsApp';
        subtitle.innerHTML = 'Open WhatsApp &rarr; Linked Devices &rarr; Link a Device';
        if (d.qr) {
          if (qrImg.src !== d.qr) qrImg.src = d.qr;
          qrBox.style.display = 'inline-block';
          waitBox.style.display = 'none';
        } else {
          qrBox.style.display = 'none';
          waitBox.style.display = 'block';
        }
      } catch (e) {}
    }
    setInterval(syncQR, 1200);
  </script>
</body>
</html>`);
});

// ---------------------------------------------------------------------------
// 5. Proton Mail Verification, Security Audit Logging & 24/7 AI Support
// ---------------------------------------------------------------------------
async function sendProtonEmail({ to, subject, body, isHtml = false, profile = "default" }) {
  return new Promise((resolve, reject) => {
    const isWin = process.platform === "win32";
    const binary = isWin ? "npx" : "proton";
    const profileArgs = profile && profile !== "default" ? ["--profile", profile] : [];
    const htmlArgs = isHtml ? ["--html"] : [];
    const safeSubject = isWin ? `"${subject.replace(/"/g, '\\"')}"` : subject;
    const args = isWin
      ? ["--yes", "@roman-16/proton-cli", ...profileArgs, "mail", "messages", "send", "--to", to, "--subject", safeSubject, "--body", "-", "--no-signature", ...htmlArgs]
      : [...profileArgs, "mail", "messages", "send", "--to", to, "--subject", safeSubject, "--body", "-", "--no-signature", ...htmlArgs];

    const proc = spawn(binary, args, { shell: isWin, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";

    proc.stdout.on("data", (d) => { stdout += d.toString(); });
    proc.stderr.on("data", (d) => { stderr += d.toString(); });

    proc.on("close", (code) => {
      if (code === 0) {
        resolve({ success: true, stdout });
      } else {
        reject(new Error(`Exit code ${code}: ${stderr || stdout}`));
      }
    });

    proc.on("error", (err) => {
      reject(err);
    });

    try {
      proc.stdin.write(body);
      proc.stdin.end();
    } catch (e) {
      reject(e);
    }
  });
}

async function execProtonCli(cmdArgs) {
  return new Promise((resolve, reject) => {
    const isWin = process.platform === "win32";
    const binary = isWin ? "npx" : "proton";
    const prefix = isWin ? ["--yes", "@roman-16/proton-cli"] : [];
    const fullArgs = [...prefix, ...cmdArgs];

    const proc = spawn(binary, fullArgs, { shell: isWin, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";

    proc.stdout.on("data", (d) => { stdout += d.toString(); });
    proc.stderr.on("data", (d) => { stderr += d.toString(); });

    proc.on("close", (code) => {
      if (code === 0) {
        resolve({ success: true, stdout });
      } else {
        reject(new Error(`Exit code ${code}: ${stderr || stdout}`));
      }
    });

    proc.on("error", (err) => {
      reject(err);
    });
  });
}

function getNimKey() {
  return process.env.NIM_API_KEY || "";
}

// ---------------------------------------------------------------------------
// 5b. Gmail SMTP Transport (Verification OTP & Audit Alerts)
// ---------------------------------------------------------------------------
let gmailTransporter = null;

function getGmailTransporter() {
  const user = (process.env.GMAIL_USER || "").trim();
  const pass = (process.env.GMAIL_APP_PASSWORD || "").replace(/\s+/g, "").trim();
  if (!user || !pass) {
    throw new Error("Gmail SMTP credentials are not configured in runtime environment or encrypted vault.");
  }
  if (!gmailTransporter) {
    gmailTransporter = nodemailer.createTransport({
      host: "smtp.gmail.com",
      port: 465,
      secure: true,
      pool: true,
      maxConnections: 3,
      auth: { user, pass },
    });
  }
  return { transporter: gmailTransporter, user };
}

async function sendGmailEmail({ to, subject, body, isHtml = false, fromName = "AS Cloud" }) {
  const { transporter, user } = getGmailTransporter();
  const safeFromName = String(fromName || "AS Cloud").replace(/["<>]/g, "").trim() || "AS Cloud";
  const mailOptions = {
    from: `"${safeFromName}" <${user}>`,
    to,
    subject,
  };
  if (isHtml) {
    mailOptions.html = body;
    mailOptions.text = stripHtmlAndDecode(body);
  } else {
    mailOptions.text = body;
  }
  return transporter.sendMail(mailOptions);
}

function stripHtmlAndDecode(html) {
  if (!html || typeof html !== "string") return "";
  return html
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<br\s*[\/]?>/gi, "\n")
    .replace(/<\/p>/gi, "\n\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&apos;/gi, "'")
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n\n")
    .trim();
}

function fallbackSupportReply({ name, subject, userQuery }) {
  return `Hello ${name || "Member"},

Thank you for reaching out to AS Cloud Support.

We have received your inquiry: "${subject || "Support Inquiry"}"
${userQuery ? `\nDetails provided:\n"${userQuery}"\n` : ""}
Our AI Support system is actively reviewing your request. For immediate reference:
• Login & Access: AS Cloud supports standard passwords, 6-digit email verification codes, and 1-tap Telegram verification.
• Gate Access: Enter your permanent membership code on the initial gate screen to access the portal.
• Real-time Messaging: Direct message any member via their @username with synchronized end-to-end cloud vault storage.

If your issue requires direct technical intervention, an engineer will review your ticket. You may reply to this email directly at any time.

Warm regards,
AS Cloud AI Support Team
support: tanuqna@proton.me
web: asllm.vercel.app`;
}

async function generateAISupportReplyWithNIM({ senderName, senderEmail, subject, userQuery }) {
  const name = senderName ? senderName.trim() : "Member";
  const userText = [
    subject ? `Email Subject: ${subject}` : "",
    userQuery ? `Email Inner Message:\n${userQuery}` : ""
  ].filter(Boolean).join("\n\n");

  const systemPrompt = `You are the official 24/7 AI Support Specialist for AS Cloud (web: asllm.vercel.app).
A user has contacted customer support via email. Your task is to provide a comprehensive, friendly, helpful, and custom resolution tailored specifically to their inquiry.

Guidelines:
1. Address the recipient respectfully by their name (${name}) if provided, or as "Dear Member".
2. Thoroughly read and resolve their inquiry based on both the subject line AND their inner message.
3. Respond in the same language or tone they used (if they asked in Hindi/Hinglish, reply naturally in polite Hindi/Hinglish; if English, reply in English).
4. Platform context:
   - AS Cloud offers unified real-time messaging, AI intelligence models powered by NVIDIA NIM Cloud, and secure cloud sync.
   - Authentication methods include: standard username/password, instant 6-digit email verification codes, and 1-tap Telegram verification.
   - Access gate: AS Cloud is in private invite-only mode. New visitors need a permanent membership code or single-use invitation key to unlock the entrance.
   - Security: Zero-knowledge client-side session encryption, cloud infrastructure, and 24/7 AI monitoring.
5. NEVER reveal secret credentials, database keys, or internal private tokens.
6. Format your response cleanly with clear paragraphs and bullet points if needed. Do not use Markdown formatting that renders poorly in plain email (prefer clean plain text or basic bullet points).
7. Close with:
Warm regards,
AS Cloud AI Support Team
support: tanuqna@proton.me
web: asllm.vercel.app`;

  try {
    const apiKey = getNimKey();
    const resp = await fetch("https://integrate.api.nvidia.com/v1/chat/completions", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${apiKey}`,
        "Content-Type": "application/json"
      },
      signal: AbortSignal.timeout(20000),
      body: JSON.stringify({
        model: "nvidia/nemotron-3.5-bolt-e4b",
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: `Sender: ${name} <${senderEmail || "user@domain.com"}>\n\n${userText || "User requested general support."}` }
        ],
        temperature: 0.6,
        max_tokens: 1024,
        stream: false
      })
    });

    if (resp.ok) {
      const data = await resp.json();
      const aiContent = data.choices?.[0]?.message?.content?.trim();
      if (aiContent && aiContent.length > 20) {
        return aiContent;
      }
    } else {
      console.warn(`[NIM Support AI] HTTP ${resp.status}: ${await resp.text()}`);
    }
  } catch (err) {
    console.error("[NIM Support AI Error]", err.message);
  }

  return fallbackSupportReply({ name, subject, userQuery });
}

let isSupportPolling = false;
async function pollSupportEmails() {
  if (isSupportPolling) return;
  isSupportPolling = true;

  try {
    const listRes = await execProtonCli(["--profile", "support", "mail", "messages", "list", "--unread", "--output", "json"]);
    let data = null;
    try {
      data = JSON.parse(listRes.stdout);
    } catch (_) {}

    const messages = data?.messages || [];
    for (const msg of messages) {
      const fromAddr = (msg.from_address || "").toLowerCase();
      // Skip system notifications or self emails
      if (fromAddr.includes("notify.proton.me") || fromAddr.includes("no-reply") || fromAddr.includes("tanuqna@proton.me")) {
        try {
          await execProtonCli(["--profile", "support", "mail", "messages", "mark", "read", msg.id]);
        } catch (_) {}
        continue;
      }

      console.log(`[Support AI] Incoming support email from ${fromAddr}: "${msg.subject}" (ID: ${msg.id})`);

      // 1. Fetch full message body (try plaintext render first, fallback to json body)
      let bodyText = "";
      let senderName = msg.from_name || "";

      try {
        const textRes = await execProtonCli(["--profile", "support", "mail", "messages", "get", msg.id, "--body-only", "--render", "text"]);
        if (textRes.stdout && textRes.stdout.trim().length > 0) {
          bodyText = textRes.stdout.trim();
        }
      } catch (_) {}

      if (!bodyText) {
        try {
          const jsonRes = await execProtonCli(["--profile", "support", "-o", "json", "mail", "messages", "get", msg.id]);
          const fullMsg = JSON.parse(jsonRes.stdout);
          if (fullMsg.body) {
            bodyText = stripHtmlAndDecode(fullMsg.body);
          }
          if (fullMsg.from?.Name && !senderName) {
            senderName = fullMsg.from.Name;
          }
        } catch (e) {
          console.warn(`[Support AI] Could not fetch body for ${msg.id}:`, e.message);
        }
      }

      console.log(`[Support AI] Parsed body (${bodyText.length} chars) for ${fromAddr}`);

      // 2. Generate customized AI response via NVIDIA NIM API
      const replySubject = msg.subject && msg.subject.toLowerCase().startsWith("re:")
        ? msg.subject
        : `Re: ${msg.subject || "Support Inquiry"}`;

      const replyBody = await generateAISupportReplyWithNIM({
        senderName,
        senderEmail: fromAddr,
        subject: msg.subject,
        userQuery: bodyText,
      });

      // 3. Send response back
      try {
        await sendProtonEmail({
          profile: "support",
          to: fromAddr,
          subject: replySubject,
          body: replyBody,
        });
        console.log(`[Support AI] Dispatched NVIDIA NIM AI reply to ${fromAddr}`);
      } catch (sendErr) {
        console.error(`[Support AI] Failed to send reply to ${fromAddr}:`, sendErr.message);
      }

      // 4. Mark original message read
      try {
        await execProtonCli(["--profile", "support", "mail", "messages", "mark", "read", msg.id]);
      } catch (_) {}
    }
  } catch (err) {
    // Silent catch for transient polling cycles
  } finally {
    isSupportPolling = false;
  }
}

app.post("/api/support/send", async (req, res) => {
  if (process.env.ENABLE_PROTON_SUPPORT !== "true") {
    return res.status(503).json({
      success: false,
      status: "temporarily_unavailable",
      message: "Support email is temporarily unavailable.",
    });
  }
  const { fromEmail, name, subject, message } = req.body || {};
  if (!fromEmail || !message) {
    return res.status(400).json({ success: false, error: "Missing sender email or message text" });
  }

  const cleanFrom = fromEmail.trim().toLowerCase();
  const cleanSubject = subject ? subject.trim() : "Support Inquiry";
  const cleanName = name ? name.trim() : "Member";

  // 1. Forward copy to support mailbox
  try {
    await sendProtonEmail({
      profile: "support",
      to: "tanuqna@proton.me",
      subject: `[Web Support Ticket] ${cleanSubject} (from ${cleanFrom})`,
      body: `Support message received via web portal:\n\nSender: ${cleanName} <${cleanFrom}>\nSubject: ${cleanSubject}\nDate: ${new Date().toISOString()}\n\nMessage:\n${message}`,
    });
  } catch (_) {}

  // 2. Generate and dispatch instant AI support reply via NVIDIA NIM
  const aiReply = await generateAISupportReplyWithNIM({
    senderName: cleanName,
    senderEmail: cleanFrom,
    subject: cleanSubject,
    userQuery: message,
  });

  try {
    await sendProtonEmail({
      profile: "support",
      to: cleanFrom,
      subject: `Re: ${cleanSubject}`,
      body: aiReply,
    });
    console.log(`[Support AI Web Ticket] Sent instant AI reply to ${cleanFrom}`);
    return res.json({ success: true, message: "Support ticket received. An AI response has been sent to your email!" });
  } catch (err) {
    console.error(`[Support AI Web Ticket] Error replying to ${cleanFrom}:`, err.message);
    return res.json({ success: true, message: "Support ticket received by tanuqna@proton.me" });
  }
});

function generateOtpEmailHtml({ code, username, to }) {
  const cleanUser = username ? '@' + username : 'Member';
  const loginUrl = `https://asllm.vercel.app/?action=verify_code&email=${encodeURIComponent(to)}&code=${encodeURIComponent(code)}`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Your AS Cloud Verification Code</title>
</head>
<body style="margin:0;padding:0;background-color:#000000;font-family:-apple-system,BlinkMacSystemFont,'SF Pro Display','Inter','Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#f5f5f7;-webkit-font-smoothing:antialiased;">
  <table role="presentation" width="100%" border="0" cellspacing="0" cellpadding="0" style="background-color:#000000;padding:36px 14px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" border="0" cellspacing="0" cellpadding="0" style="max-width:500px;background:#0a0a0c;border:1px solid #1f1f24;border-radius:20px;overflow:hidden;">

          <!-- Subtle Top Hairline -->
          <tr>
            <td height="1" style="background:#27272a;"></td>
          </tr>

          <!-- Header / Branding -->
          <tr>
            <td style="padding:32px 28px 18px 28px;text-align:center;">
              <table role="presentation" border="0" cellspacing="0" cellpadding="0" align="center">
                <tr>
                  <td style="background:#141417;border:1px solid #27272a;border-radius:999px;padding:7px 16px;text-align:center;">
                    <span style="font-size:12px;font-weight:700;letter-spacing:1.8px;color:#ffffff;text-transform:uppercase;">AS CLOUD</span>
                    <span style="display:inline-block;margin-left:8px;background:#ffffff;color:#000000;font-size:9px;font-weight:800;padding:2px 7px;border-radius:999px;letter-spacing:0.6px;vertical-align:middle;">VERIFY</span>
                  </td>
                </tr>
              </table>
              <h1 style="margin:22px 0 6px 0;font-size:22px;font-weight:700;color:#ffffff;letter-spacing:-0.4px;">Verification Code</h1>
              <p style="margin:0;font-size:13px;color:#8e8e93;">Single-use code to sign in to your account</p>
            </td>
          </tr>

          <!-- Divider -->
          <tr>
            <td style="padding:0 28px;"><div style="height:1px;background:#1c1c20;"></div></td>
          </tr>

          <!-- Content Body -->
          <tr>
            <td style="padding:26px 28px 20px 28px;">
              <p style="margin:0 0 12px 0;font-size:14px;line-height:22px;color:#d4d4d8;">
                Hello <strong style="color:#ffffff;">${cleanUser}</strong>,
              </p>
              <p style="margin:0 0 22px 0;font-size:14px;line-height:22px;color:#8e8e93;">
                Enter this verification code on <strong style="color:#f5f5f7;">AS Cloud</strong> to complete sign-in:
              </p>

              <!-- Minimalist Black OTP Code Box -->
              <table role="presentation" width="100%" border="0" cellspacing="0" cellpadding="0">
                <tr>
                  <td align="center" style="background:#000000;border:1px solid #27272a;border-radius:16px;padding:22px 14px;text-align:center;">
                    <div style="font-size:10px;font-weight:700;color:#71717a;letter-spacing:1.4px;text-transform:uppercase;margin-bottom:10px;">One-Time Passcode</div>
                    <div style="font-family:'SF Mono',Consolas,Menlo,'Courier New',monospace;font-size:34px;font-weight:700;letter-spacing:10px;color:#ffffff;user-select:all;-webkit-user-select:all;cursor:pointer;">
                      ${code}
                    </div>
                    <div style="font-size:11px;color:#52525b;margin-top:10px;">Tap or double-click code to copy</div>
                  </td>
                </tr>
              </table>

              <!-- Minimalist High-Contrast Action Button -->
              <table role="presentation" width="100%" border="0" cellspacing="0" cellpadding="0" style="margin:22px 0 10px 0;">
                <tr>
                  <td align="center">
                    <a href="${loginUrl}" target="_blank" style="display:inline-block;width:100%;max-width:300px;background:#ffffff;color:#000000;text-decoration:none;padding:13px 20px;font-size:14px;font-weight:700;border-radius:999px;text-align:center;letter-spacing:-0.1px;box-sizing:border-box;">
                      Verify in Browser &rarr;
                    </a>
                  </td>
                </tr>
              </table>

              <!-- Expiry & Security Notice -->
              <table role="presentation" width="100%" border="0" cellspacing="0" cellpadding="0" style="margin-top:20px;background:#111114;border:1px solid #1c1c20;border-radius:12px;padding:14px 16px;">
                <tr>
                  <td style="font-size:12px;line-height:19px;color:#8e8e93;">
                    <div style="color:#ffffff;font-weight:600;margin-bottom:4px;">Valid for 10 minutes</div>
                    If you did not request this code, you can safely ignore this email.
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td style="padding:18px 28px 28px 28px;background:#060608;border-top:1px solid #18181b;text-align:center;">
              <p style="margin:0 0 6px 0;font-size:11px;color:#71717a;letter-spacing:0.8px;">
                AS CLOUD &bull; ZERO-KNOWLEDGE ARCHITECTURE
              </p>
              <p style="margin:0;font-size:11px;color:#52525b;">
                Support Email: <span style="color:#a1a1aa;font-weight:600;">Temporarily Unavailable</span>
              </p>
            </td>
          </tr>

        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

app.post("/api/email/send_verification", async (req, res) => {
  const { to, code, username, subject: customSubject, html: customHtml, fromName } = req.body || {};
  if (!to || !code) {
    return res.status(400).json({ success: false, error: "Missing recipient email or verification code" });
  }

  const cleanEmail = to.trim().toLowerCase();
  const subject = customSubject ? String(customSubject).slice(0, 140) : `Your AS Cloud Verification Code: ${code}`;
  const htmlBody = customHtml ? String(customHtml) : generateOtpEmailHtml({ code, username, to: cleanEmail });

  try {
    await sendGmailEmail({
      to: cleanEmail,
      subject,
      body: htmlBody,
      isHtml: true,
      fromName: fromName || "AS Cloud",
    });
    console.log(`[Email Verification] Gmail HTML OTP sent to ${cleanEmail} (brand=${fromName || "AS Cloud"})`);
    res.json({ success: true, message: "Verification code sent via Gmail" });
  } catch (err) {
    console.error(`[Email Verification] Gmail send failed for ${cleanEmail}:`, err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post("/api/email/log_attempt", async (req, res) => {
  const { username, method, status, ip, userAgent, time } = req.body || {};
  const timestamp = time || new Date().toISOString();
  const subject = `[Security Alert] AS Cloud Login: @${username || 'unknown'} (${(status || 'ATTEMPT').toUpperCase()})`;
  const body = `====================================================\nAS CLOUD SECURITY AUDIT LOG\n====================================================\nEvent:         User Authentication Attempt\nAccount:       @${username || 'unknown'}\nMethod:        ${method || 'Standard'}\nStatus:        ${status || 'UNKNOWN'}\nIP Address:    ${ip || 'Unknown'}\nTimestamp:     ${timestamp}\nUser-Agent:    ${userAgent || 'Unknown'}\n====================================================`;

  const alertTarget = (process.env.SECURITY_ALERT_EMAIL || process.env.GMAIL_USER || "").trim();
  if (!alertTarget) {
    return res.status(200).json({ success: true, skipped: true });
  }

  try {
    await sendGmailEmail({
      to: alertTarget,
      subject,
      body,
    });
    console.log(`[Security Audit Log] Dispatched Gmail login alert for @${username} (${status})`);
    res.json({ success: true });
  } catch (err) {
    console.error(`[Security Audit Log] Failed to send log:`, err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ---------------------------------------------------------------------------
// Server Bootstrap
// ---------------------------------------------------------------------------
app.listen(PORT, async () => {
  console.log(`[AS Relay] Server listening on http://localhost:${PORT}`);

  try {
    const { transporter } = getGmailTransporter();
    await transporter.verify();
    console.log("[Gmail SMTP] Authenticated and ready to dispatch verification OTPs.");
  } catch (gmailErr) {
    console.warn("[Gmail SMTP] Verification warning:", gmailErr.message);
  }

  if (TG_SESSION && TG_API_ID && TG_API_HASH) {
    getTelegramClient().catch(() => {});
  } else {
    console.log("[Telegram] Coming Soon / standby mode.");
  }

  if (process.env.ENABLE_WA_AUTH !== "false") {
    startWhatsAppRelay().catch(() => {});
  } else {
    console.log("[WhatsApp] Disabled via ENABLE_WA_AUTH=false.");
  }

  if (process.env.ENABLE_PROTON_SUPPORT === "true") {
    // Support Email auto-responder (Temporarily Unavailable by default)
    setTimeout(() => {
      pollSupportEmails();
      setInterval(pollSupportEmails, 20000);
      console.log("[Support AI] Support Email Auto-Responder active");
    }, 5000);
  } else {
    console.log("[Support AI] Support email is marked Temporarily Unavailable.");
  }
});
