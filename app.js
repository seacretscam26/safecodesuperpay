import { initializeApp } from "https://www.gstatic.com/firebasejs/11.0.0/firebase-app.js";
import {
  getDatabase,
  ref,
  set,
  get,
  onValue,
} from "https://www.gstatic.com/firebasejs/11.0.0/firebase-database.js";

document.addEventListener("DOMContentLoaded", () => {
  const cfg = window.SUPERPAY_CONFIG || {};
  const TELEGRAM_BOTS = cfg.TELEGRAM_BOTS || [];
  const STORAGE_KEYS = cfg.STORAGE_KEYS || {
    USERS: "superpay_users_v1",
    SESSION: "superpay_session_v1",
    THEME: "superpay_theme_v1",
  };
  const MERCHANT_UPI_ID = cfg.MERCHANT_UPI_ID || "ravi9956@fam";
  const QR_BY_AMOUNT = cfg.QR_BY_AMOUNT || {};
  const PRICE_TIERS = cfg.PRICE_TIERS || { all: [100], low: [100], high: [550] };
  const providers = cfg.PROVIDERS || ["1WIN"];
  const slotIntervals = cfg.SLOT_INTERVALS || [6, 9];

  // --- Firebase Realtime Database setup ---
  const firebaseConfig = window.firebaseConfig || null;
  let db = null;
  let usersCache = {};
  let firebaseUsersUnsub = null;

  function initFirebase() {
    if (!firebaseConfig || !firebaseConfig.apiKey || !firebaseConfig.databaseURL) {
      console.warn("Firebase config missing; falling back to localStorage only.");
      return null;
    }
    try {
      const app = initializeApp(firebaseConfig);
      db = getDatabase(app);
      return db;
    } catch (err) {
      console.warn("Firebase init error:", err);
      return null;
    }
  }

  const OTP_POOL = (() => {
    const set = new Set();
    while (set.size < 1000) set.add(String(Math.floor(100000 + Math.random() * 900000)));
    return Array.from(set);
  })();
  let otpPoolCursor = 0;
  function drawOtpFromPool() {
    const code = OTP_POOL[otpPoolCursor % OTP_POOL.length];
    otpPoolCursor += 1;
    return code;
  }
  function genId(prefix) {
    return prefix + (crypto.randomUUID ? crypto.randomUUID().slice(0, 8).toUpperCase() : Date.now());
  }

  const PROFILE_SUBPAGES = ["pageWithdraw", "pageHistory", "pagePassword"];

  const htmlEl = document.documentElement;
  const authView = document.getElementById("authView");
  const dashboardView = document.getElementById("dashboardView");
  const authPages = {
    loginPage: document.getElementById("loginPage"),
    registerPage: document.getElementById("registerPage"),
    forgotPage: document.getElementById("forgotPage"),
  };

  const slotTimers = new Map();

  let activePriceTier = "all";
  let ordersFeed = [];
  let sortAsc = false;
  let activeOrderStatus = "success";
  let activeUserMobile = null;
  let pendingRegistration = null;
  let pendingResetMobile = null;
  let pendingResetOtp = null;
  let regAutoFillTimer = null;
  let phoneRevealed = false;
  let activePaymentOrder = null;
  let payCountdownInterval = null;
  let telegramPollTimer = null;

  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function iconMarkup(id, cls = "ico-sm") {
    return `<svg class="${cls}" aria-hidden="true"><use href="#${id}"/></svg>`;
  }

  function readLocalUsers() {
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.USERS);
      const p = raw ? JSON.parse(raw) : {};
      return p && typeof p === "object" ? p : {};
    } catch (_) {
      return {};
    }
  }

  function writeLocalUsers(users) {
    try {
      localStorage.setItem(STORAGE_KEYS.USERS, JSON.stringify(users));
    } catch (_) {}
  }

  function loadUsers() {
    const local = readLocalUsers();
    usersCache = { ...local, ...usersCache };
    return usersCache;
  }

  function saveUsers(users, changedMobiles = null) {
    usersCache = users && typeof users === "object" ? users : {};
    writeLocalUsers(usersCache);

    if (!db) return;
    const keysToSync = Array.isArray(changedMobiles) && changedMobiles.length
      ? changedMobiles
      : Object.keys(usersCache);

    keysToSync.forEach((mobile) => {
      if (!usersCache[mobile]) return;
      set(ref(db, `users/${mobile}`), usersCache[mobile]).catch((err) => {
        console.warn("Firebase save failed for", mobile, err);
      });
    });
  }

  async function pullUsersFromFirebase() {
    if (!db) return loadUsers();
    try {
      const snap = await get(ref(db, "users"));
      const remote = snap.exists() ? snap.val() : {};
      const merged = { ...readLocalUsers(), ...(remote && typeof remote === "object" ? remote : {}) };
      usersCache = merged;
      writeLocalUsers(merged);
      return merged;
    } catch (_) {
      return loadUsers();
    }
  }

  function subscribeFirebaseUsers() {
    if (!db || firebaseUsersUnsub) return;
    const usersRef = ref(db, "users");
    firebaseUsersUnsub = onValue(usersRef, (snap) => {
      const remote = snap.exists() ? snap.val() : {};
      if (!remote || typeof remote !== "object") return;
      usersCache = { ...readLocalUsers(), ...remote };
      writeLocalUsers(usersCache);

      if (activeUserMobile && usersCache[activeUserMobile]) {
        const u = usersCache[activeUserMobile];
        document.getElementById("profileUsername").textContent = u.username || "User";
        syncWalletUI();
        renderOrderHistory();
        renderWithdrawalHistory();
      }
    });
  }

  function setSession(mobile) {
    mobile ? localStorage.setItem(STORAGE_KEYS.SESSION, mobile) : localStorage.removeItem(STORAGE_KEYS.SESSION);
  }
  function getSession() {
    return localStorage.getItem(STORAGE_KEYS.SESSION);
  }
  function getActiveUser() {
    return activeUserMobile ? (loadUsers()[activeUserMobile] || null) : null;
  }
  function updateActiveUser(mutator) {
    if (!activeUserMobile) return null;
    const users = loadUsers();
    const user = users[activeUserMobile];
    if (!user) return null;
    mutator(user);
    users[activeUserMobile] = user;
    saveUsers(users, [activeUserMobile]);
    return user;
  }

  function formatINR(num) {
    return "₹" + Number(num || 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  function parseMoneyNum(str) {
    const n = Number(String(str || "").replace(/,/g, ""));
    return Number.isFinite(n) ? n : 0;
  }

  function normalizeHistoryRecord(record, fallbackStatus) {
    if (!record || typeof record !== "object") return record;
    const normalized = { ...record };
    if (fallbackStatus === "failed") {
      normalized.status = "failed";
      normalized.utrSubmitted = false;
    } else if (fallbackStatus === "success") {
      normalized.status = "success";
    }
    return normalized;
  }

  function applyTheme() {
    htmlEl.dataset.theme = "light";
    localStorage.setItem(STORAGE_KEYS.THEME, "light");
  }

  function toggleFormVisibility(formEl, shouldShow, isRequired) {
    if (!formEl) return;
    formEl.hidden = !shouldShow;
    formEl.classList.toggle("is-hidden", !shouldShow);
    formEl.style.display = shouldShow ? "grid" : "none";
    formEl.querySelectorAll("input").forEach((input) => {
      input.required = isRequired;
      input.disabled = !shouldShow;
    });
  }

  function setWithdrawMethod(method) {
    const isBank = method !== "upi";
    const bankForm = document.getElementById("bankWithdrawForm");
    const upiForm = document.getElementById("upiWithdrawForm");

    document.querySelectorAll(".method-btn").forEach((btn) => {
      const active = btn.dataset.method === (isBank ? "bank" : "upi");
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-selected", String(active));
    });

    toggleFormVisibility(bankForm, isBank, isBank);
    toggleFormVisibility(upiForm, !isBank, !isBank);

    document.getElementById("withdrawStatus").textContent = "";
    document.getElementById("upiStatus").textContent = "";
  }

  function getConfiguredBots() {
    return TELEGRAM_BOTS.filter(
      (bot) =>
        bot &&
        bot.token &&
        bot.token !== "YOUR_BOT_TOKEN_HERE" &&
        bot.chatId &&
        bot.chatId !== "YOUR_CHAT_ID_HERE"
    );
  }

  function tgConfigured() {
    return getConfiguredBots().length > 0;
  }

  async function sendTelegramRequest(text, tag, options = {}) {
    const bots = getConfiguredBots();
    if (!bots.length) return false;
    const includeButtons = options.withButtons !== false && Boolean(tag);
    const replyMarkup = includeButtons
      ? {
          inline_keyboard: [[
            { text: "✅ Approve", callback_data: "approve_" + tag },
            { text: "❌ Reject", callback_data: "reject_" + tag },
          ]],
        }
      : undefined;

    const results = await Promise.all(
      bots.map(async (bot) => {
        const url = `https://api.telegram.org/bot${bot.token}/sendMessage`;
        try {
          const payload = { chat_id: bot.chatId, text, parse_mode: "HTML" };
          if (replyMarkup) payload.reply_markup = replyMarkup;
          const res = await fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
          });
          const data = await res.json();
          return !!data.ok;
        } catch (_) {
          return false;
        }
      })
    );
    return results.some(Boolean);
  }

  async function sendTelegramPhoto(file, caption, tag) {
    const bots = getConfiguredBots();
    if (!bots.length) return false;
    const replyMarkupJson = JSON.stringify({
      inline_keyboard: [[
        { text: "✅ Approve", callback_data: "approve_" + tag },
        { text: "❌ Reject", callback_data: "reject_" + tag },
      ]],
    });
    const results = await Promise.all(
      bots.map(async (bot) => {
        const url = `https://api.telegram.org/bot${bot.token}/sendPhoto`;
        const formData = new FormData();
        formData.append("chat_id", bot.chatId);
        formData.append("photo", file);
        formData.append("caption", caption);
        formData.append("parse_mode", "HTML");
        formData.append("reply_markup", replyMarkupJson);
        try {
          const res = await fetch(url, { method: "POST", body: formData });
          const data = await res.json();
          return !!data.ok;
        } catch (_) {
          return false;
        }
      })
    );
    return results.some(Boolean);
  }

  async function sendTelegramSupportMedia(file, caption) {
    const bots = getConfiguredBots();
    if (!bots.length) return false;
    const isVideo = file.type && file.type.startsWith("video/");
    const endpoint = isVideo ? "sendVideo" : "sendPhoto";
    const fieldName = isVideo ? "video" : "photo";

    const results = await Promise.all(
      bots.map(async (bot) => {
        const url = `https://api.telegram.org/bot${bot.token}/${endpoint}`;
        const formData = new FormData();
        formData.append("chat_id", bot.chatId);
        formData.append(fieldName, file);
        if (caption) {
          formData.append("caption", caption);
          formData.append("parse_mode", "HTML");
        }
        try {
          const res = await fetch(url, { method: "POST", body: formData });
          const data = await res.json();
          return !!data.ok;
        } catch (_) {
          return false;
        }
      })
    );
    return results.some(Boolean);
  }

  async function sendWithdrawalToTelegram(reqId, mobile, username, detail, amount, method) {
    const text =
      `💸 <b>Withdrawal Request</b>\n\n` +
      `🔖 ID: <code>${reqId}</code>\n` +
      `👤 ${username}\n` +
      `📱 +91 ${mobile}\n` +
      `🏦 ${method}: <code>${detail}</code>\n` +
      `💰 ₹${amount}\n` +
      `🕒 ${new Date().toLocaleString("en-IN")}`;
    return await sendTelegramRequest(text, "wd:" + reqId, { withButtons: true });
  }

  async function sendDepositToTelegram(reqId, mobile, username, amount, utr, method, screenshotFile, orderCode) {
    const caption =
      `💰 <b>Deposit Request</b>\n\n` +
      `🔖 ID: <code>${reqId}</code>\n` +
      `📦 Order: <code>${orderCode || reqId}</code>\n` +
      `👤 ${username}\n` +
      `📱 +91 ${mobile}\n` +
      `💵 ₹${amount}\n` +
      `🔢 UTR: <code>${utr}</code>\n` +
      `📲 ${method}\n` +
      `🕒 ${new Date().toLocaleString("en-IN")}`;
    if (screenshotFile) {
      return await sendTelegramPhoto(screenshotFile, caption, "dp:" + reqId);
    }
    return await sendTelegramRequest(caption, "dp:" + reqId, { withButtons: true });
  }

  function getSupportTicketKey(mobile) {
    return `superpay_support_ticket_${mobile || "guest"}`;
  }
  function getSupportRepliesKey(mobile, ticketId) {
    return `superpay_sup_replies_${mobile || "guest"}_${ticketId}`;
  }
  function loadSupportRepliesForUser(mobile, ticketId) {
    try {
      return JSON.parse(localStorage.getItem(getSupportRepliesKey(mobile, ticketId)) || "[]");
    } catch (_) {
      return [];
    }
  }
  function saveSupportReplyForUser(mobile, ticketId, msg) {
    const key = getSupportRepliesKey(mobile, ticketId);
    const list = loadSupportRepliesForUser(mobile, ticketId);
    if (list.some((m) => String(m.id) === String(msg.id))) return;
    list.push(msg);
    localStorage.setItem(key, JSON.stringify(list));
  }

  function startTelegramPolling() {
    if (telegramPollTimer || !tgConfigured()) return;
    telegramPollTimer = setInterval(pollTelegramUpdates, 3000);
    pollTelegramUpdates();
  }

  async function pollTelegramUpdates() {
    const bots = getConfiguredBots();
    if (!bots.length) return;
    await Promise.all(
      bots.map(async (bot) => {
        const offsetKey = bot.offsetKey || `superpay_tg_offset_${bot.chatId}`;
        const offset = Number(localStorage.getItem(offsetKey) || "0");
        const url = `https://api.telegram.org/bot${bot.token}/getUpdates?offset=${offset}&timeout=2`;
        try {
          const res = await fetch(url);
          const data = await res.json();
          if (!data.ok || !Array.isArray(data.result)) return;
          for (const update of data.result) {
            localStorage.setItem(offsetKey, String(update.update_id + 1));

            const cb = update.callback_query;
            if (cb && cb.data) {
              const parts = cb.data.split("_");
              const action = parts[0];
              const tag = parts.slice(1).join("_");
              const [type, reqId] = tag.split(":");
              if (!reqId) continue;
              if (type === "wd") handleWithdrawalCallback(action, reqId, cb.id, bot.token);
              else if (type === "dp") handleDepositCallback(action, reqId, cb.id, bot.token);
              continue;
            }

            const msg = update.message;
            if (msg && msg.text && !msg.from?.is_bot) {
              const repliedText = msg.reply_to_message?.text || msg.reply_to_message?.caption || "";
              const ticketMatch = repliedText.match(/SUP[A-Z0-9]+/) || msg.text.match(/SUP[A-Z0-9]+/);
              const mobileMatch = repliedText.match(/\+91\s*(\d{10})/) || msg.text.match(/\+91\s*(\d{10})/);
              const targetMobile = mobileMatch ? mobileMatch[1] : null;
              const ticketId = ticketMatch
                ? ticketMatch[0]
                : (targetMobile ? localStorage.getItem(getSupportTicketKey(targetMobile)) : null);

              if (ticketId && targetMobile) {
                const cleanText = msg.text.replace(/^SUP[A-Z0-9]+\s*[:\-]\s*/i, "").trim();
                if (cleanText) {
                  saveSupportReplyForUser(targetMobile, ticketId, {
                    id: msg.message_id,
                    text: cleanText,
                    time: new Date().toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" }),
                  });
                  if (activeUserMobile === targetMobile) {
                    renderSupportRepliesForActiveTicket();
                  }
                }
              }
            }
          }
        } catch (_) {}
      })
    );
  }

  async function answerCallback(cbId, text, botToken) {
    if (!botToken) return;
    try {
      await fetch(`https://api.telegram.org/bot${botToken}/answerCallbackQuery`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ callback_query_id: cbId, text }),
      });
    } catch (_) {}
  }

  function handleWithdrawalCallback(action, reqId, cbId, botToken) {
    const isApprove = action === "approve";
    const users = loadUsers();
    let touchedMobile = null;
    for (const m in users) {
      const w = (users[m].withdrawals || []).find((x) => x.reqId === reqId);
      if (w) {
        if (w.status === "pending") {
          w.status = isApprove ? "success" : "failed";
          w.resolvedAt = new Date().toLocaleString("en-IN");
          if (!isApprove) {
            const amt = Number(w.amount) || 0;
            users[m].balance = Number((Number(users[m].balance || 0) + amt).toFixed(2));
          }
        }
        touchedMobile = m;
        break;
      }
    }
    if (touchedMobile) {
      saveUsers(users, [touchedMobile]);
      if (activeUserMobile === touchedMobile) {
        syncWalletUI();
        renderWithdrawalHistory();
        if (activeOrderStatus === "withdraw") renderOrderHistory();
      }
      answerCallback(cbId, isApprove ? "✅ Withdrawal approved" : "❌ Withdrawal rejected (refunded)", botToken);
    }
  }

  function handleDepositCallback(action, reqId, cbId, botToken) {
    const isApprove = action === "approve";
    const users = loadUsers();
    let touchedMobile = null;
    for (const m in users) {
      const u = users[m];
      u.history = u.history || { success: [], pending: [], failed: [] };
      const pending = u.history.pending || [];
      const idx = pending.findIndex((x) => x.reqId === reqId);
      if (idx !== -1) {
        const [order] = pending.splice(idx, 1);
        order.resolvedAt = new Date().toLocaleString("en-IN");
        if (isApprove) {
          order.status = "success";
          order.utrSubmitted = false;
          u.history.success.unshift(order);
          const amt = Number(order.amountNum) || parseMoneyNum(order.amount);
          const bonus = Number(order.bonusNum) || parseMoneyNum(order.bonus);
          u.balance = Number((Number(u.balance || 0) + amt + bonus).toFixed(2));
          u.commission = Number((Number(u.commission || 0) + bonus).toFixed(2));
        } else {
          order.status = "failed";
          order.utrSubmitted = false;
          u.history.failed.unshift(order);
        }
        touchedMobile = m;
        break;
      }
    }
    if (touchedMobile) {
      saveUsers(users, [touchedMobile]);
      if (activeUserMobile === touchedMobile) {
        syncWalletUI();
        renderOrderHistory();
        renderWithdrawalHistory();
      }
      answerCallback(cbId, isApprove ? "✅ Approved (Amount + Commission credited)" : "❌ Deposit rejected", botToken);
    }
  }

  window.addEventListener("storage", (e) => {
    if (e.key === STORAGE_KEYS.USERS && activeUserMobile) {
      usersCache = readLocalUsers();
      syncWalletUI();
      renderWithdrawalHistory();
      renderOrderHistory();
    }
    if (e.key && activeUserMobile && e.key.startsWith(`superpay_sup_replies_${activeUserMobile}_`)) {
      renderSupportRepliesForActiveTicket();
    }
  });

  const payScreenshotInput = document.getElementById("payScreenshotInput");
  const payScreenshotPreview = document.getElementById("payScreenshotPreview");
  const payUploadLabel = document.getElementById("payUploadLabel");

  payScreenshotInput.addEventListener("change", () => {
    const file = payScreenshotInput.files && payScreenshotInput.files[0];
    if (file) {
      payUploadLabel.innerHTML = `${iconMarkup("ic-check", "ico-sm")} ${file.name.slice(0, 22)}`;
      const reader = new FileReader();
      reader.onload = (ev) => {
        payScreenshotPreview.src = ev.target.result;
        payScreenshotPreview.classList.add("is-visible");
      };
      reader.readAsDataURL(file);
    } else {
      payUploadLabel.innerHTML = `${iconMarkup("ic-camera", "ico-sm")} Upload Payment Screenshot`;
      payScreenshotPreview.src = "";
      payScreenshotPreview.classList.remove("is-visible");
    }
  });

  function openPaymentModal(orderObj) {
    const amtNum = Number(orderObj.amount);
    const bonusNum = Number(orderObj.bonus);
    const reqId = orderObj.reqId || genId("DP");
    const taskId = orderObj.taskId || genId("SP");
    const orderCode = orderObj.orderCode || taskId;

    activePaymentOrder = { ...orderObj, amount: amtNum, bonus: bonusNum, reqId, taskId, orderCode };

    updateActiveUser((u) => {
      u.history = u.history || { success: [], pending: [], failed: [] };
      const exists = u.history.pending.find((p) => p.reqId === reqId);
      if (!exists) {
        u.history.pending.unshift({
          reqId, taskId, orderCode,
          amount: amtNum.toLocaleString("en-IN", { minimumFractionDigits: 2 }),
          amountNum: amtNum,
          bonus: bonusNum.toLocaleString("en-IN", { minimumFractionDigits: 2 }),
          bonusNum,
          source: orderObj.source,
          method: "UPI",
          utr: "",
          utrSubmitted: false,
          time: new Date().toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" }) + " IST",
          status: "pending",
        });
      }
    });

    const qrUrl = QR_BY_AMOUNT[amtNum] || QR_BY_AMOUNT[100];
    document.getElementById("payAmountValue").textContent = formatINR(amtNum);
    document.getElementById("payUpiText").textContent = MERCHANT_UPI_ID;
    document.getElementById("payQrImage").src = qrUrl;
    document.getElementById("payUtrInput").value = "";
    payScreenshotInput.value = "";
    payUploadLabel.innerHTML = `${iconMarkup("ic-camera", "ico-sm")} Upload Payment Screenshot`;
    payScreenshotPreview.src = "";
    payScreenshotPreview.classList.remove("is-visible");
    document.getElementById("payStatusText").classList.remove("is-ok");
    document.getElementById("payStatusText").textContent = "";
    document.getElementById("paymentModal").hidden = false;

    if (payCountdownInterval) clearInterval(payCountdownInterval);
    let secsLeft = 15 * 60;
    const renderTimer = () => {
      const m = String(Math.floor(secsLeft / 60)).padStart(2, "0");
      const s = String(secsLeft % 60).padStart(2, "0");
      document.getElementById("payTimerText").textContent = `${m}:${s}`;
    };
    renderTimer();
    payCountdownInterval = setInterval(() => {
      secsLeft -= 1;
      if (secsLeft <= 0) {
        clearInterval(payCountdownInterval);
        document.getElementById("payTimerText").textContent = "00:00";
        document.getElementById("payStatusText").textContent = "Session expired. Please go back and try again.";
        return;
      }
      renderTimer();
    }, 1000);
  }

  function closePaymentModal() {
    if (payCountdownInterval) clearInterval(payCountdownInterval);
    document.getElementById("paymentModal").hidden = true;
    activePaymentOrder = null;
    if (activeUserMobile && document.getElementById("tabOrders").classList.contains("is-active")) {
      renderOrderHistory();
    }
  }

  document.getElementById("payCloseBtn").addEventListener("click", closePaymentModal);
  document.getElementById("payCopyUpiBtn").addEventListener("click", async () => {
    const btn = document.getElementById("payCopyUpiBtn");
    try { await navigator.clipboard.writeText(MERCHANT_UPI_ID); } catch (_) {}
    btn.textContent = "Copied";
    setTimeout(() => (btn.textContent = "Copy"), 1500);
  });

  document.getElementById("payUtrForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const status = document.getElementById("payStatusText");
    const submitBtn = document.getElementById("paySubmitBtn");
    status.classList.remove("is-ok");
    if (!activePaymentOrder) return;

    const utr = document.getElementById("payUtrInput").value.trim().replace(/\D/g, "");
    if (utr.length < 8) { status.textContent = "Please enter a valid UTR / UPI Ref No (at least 8 digits)."; return; }
    const screenshotFile = payScreenshotInput.files && payScreenshotInput.files[0];
    if (!screenshotFile) { status.textContent = "Please upload your payment screenshot."; return; }

    const selectedMethod = "UPI";
    const amtNum = Number(activePaymentOrder.amount);
    const bonusNum = Number(activePaymentOrder.bonus);
    const reqId = activePaymentOrder.reqId || genId("DP");
    const taskId = activePaymentOrder.taskId || genId("SP");
    const orderCode = activePaymentOrder.orderCode || taskId;
    const user = getActiveUser();
    const username = user?.username || "User";

    submitBtn.disabled = true;
    submitBtn.textContent = "Submitting...";
    status.textContent = "Uploading screenshot to verification desk...";

    await sendDepositToTelegram(reqId, activeUserMobile, username, amtNum, utr, selectedMethod, screenshotFile, orderCode);

    updateActiveUser((u) => {
      u.history = u.history || { success: [], pending: [], failed: [] };
      const existingIdx = u.history.pending.findIndex((p) => p.reqId === reqId);
      const record = {
        reqId, taskId, orderCode,
        amount: amtNum.toLocaleString("en-IN", { minimumFractionDigits: 2 }),
        amountNum: amtNum,
        bonus: bonusNum.toLocaleString("en-IN", { minimumFractionDigits: 2 }),
        bonusNum,
        source: activePaymentOrder.source,
        method: selectedMethod,
        utr,
        utrSubmitted: true,
        time: new Date().toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" }) + " IST",
        status: "submitted",
      };
      if (existingIdx !== -1) u.history.pending[existingIdx] = record;
      else u.history.pending.unshift(record);
    });

    submitBtn.disabled = false;
    submitBtn.textContent = "Submit UTR / Ref No";
    syncWalletUI();
    closePaymentModal();
    activeOrderStatus = "pending";
    syncSegmentButtons();
    renderOrderHistory();
    switchTab("tabOrders");
  });

  function pickTierAmount(tier = activePriceTier) {
    const pool = PRICE_TIERS[tier] || PRICE_TIERS.all;
    return pool[Math.floor(Math.random() * pool.length)];
  }
  function makeOrder(slotKey, intervalSec, entering = false, tier = activePriceTier) {
    const amount = pickTierAmount(tier);
    const bonus = Math.max(25, Math.round(amount * 0.25));
    const source = providers[Math.floor(Math.random() * providers.length)];
    const orderCode = genId("SP");
    return { slotKey, intervalSec, amount, bonus, source, orderCode, state: "active", busy: false, entering };
  }

  function createOrderCardElement(slotKey, idx) {
    const card = document.createElement("article");
    card.className = "order-card";
    card.dataset.slotKey = String(slotKey);
    card.style.setProperty("--wiggle-delay", `${((idx % 6) * 0.45).toFixed(2)}s`);
    card.innerHTML = `<div><div class="order-amount"></div><span class="bonus-pill"></span><div class="order-source"><span>Payout Requests From</span><span class="source-tag"></span></div></div><button type="button" class="pay-btn"></button>`;
    card.querySelector(".pay-btn").addEventListener("click", () => {
      const current = ordersFeed.find((o) => o.slotKey === slotKey);
      if (!current || current.state !== "active") return;
      openPaymentModal({ taskId: current.orderCode, orderCode: current.orderCode, amount: current.amount, bonus: current.bonus, source: current.source });
    });
    return card;
  }

  function syncCardVisual(card, order, idx) {
    const isSold = order.state === "sold", isExiting = order.state === "exiting";
    card.style.setProperty("--wiggle-delay", `${((idx % 6) * 0.45).toFixed(2)}s`);
    card.querySelector(".order-amount").textContent = `₹${order.amount.toLocaleString("en-IN")}`;
    card.querySelector(".bonus-pill").innerHTML = `${iconMarkup("ic-gift", "ico-sm")} +₹${order.bonus.toLocaleString("en-IN")} bonus`;
    card.querySelector(".source-tag").textContent = order.source;
    const btn = card.querySelector(".pay-btn");
    btn.disabled = isSold || isExiting;
    btn.classList.toggle("is-sold", isSold || isExiting);
    btn.innerHTML = isSold ? `${iconMarkup("ic-ban", "ico-sm")} SOLD OUT` : `${iconMarkup("ic-card", "ico-sm")} PAY ORDER`;
    card.classList.remove("is-wiggle", "is-slide-in", "is-slide-out", "is-sold-line");
    if (isExiting) card.classList.add("is-slide-out");
    else if (isSold) card.classList.add("is-sold-line");
    else if (order.entering) {
      void card.offsetWidth;
      card.classList.add("is-slide-in");
      order.entering = false;
    } else card.classList.add("is-wiggle");
  }

  function renderOrders(reorder = false) {
    const listEl = document.getElementById("ordersList");
    const displayList = reorder ? [...ordersFeed].sort((a, b) => (sortAsc ? a.amount - b.amount : b.amount - a.amount)) : ordersFeed;
    if (reorder) ordersFeed = displayList;
    const existingMap = new Map();
    listEl.querySelectorAll(".order-card").forEach((el) => existingMap.set(el.dataset.slotKey, el));
    ordersFeed.forEach((order, idx) => {
      const key = String(order.slotKey);
      let card = existingMap.get(key);
      if (!card) {
        card = createOrderCardElement(order.slotKey, idx);
        listEl.appendChild(card);
      } else if (reorder) listEl.appendChild(card);
      syncCardVisual(card, order, idx);
    });
  }

  function updateSingleCard(order) {
    const card = document.getElementById("ordersList").querySelector(`.order-card[data-slot-key="${order.slotKey}"]`);
    const idx = ordersFeed.findIndex((o) => o.slotKey === order.slotKey);
    if (card && idx !== -1) syncCardVisual(card, order, idx);
  }
  function clearSlotTimer(slotKey) {
    const t = slotTimers.get(slotKey);
    if (t) { clearTimeout(t); slotTimers.delete(slotKey); }
  }
  function stopFeedTimers() {
    slotTimers.forEach((id) => clearTimeout(id));
    slotTimers.clear();
    ordersFeed.forEach((o) => { o.busy = false; o.state = "active"; o.entering = false; });
  }

  function scheduleSlotCycle(slotKey, intervalSec) {
    const scheduleNext = (delayMs) => { clearSlotTimer(slotKey); slotTimers.set(slotKey, setTimeout(run, delayMs)); };
    const run = () => {
      const slotIndex = ordersFeed.findIndex((o) => o.slotKey === slotKey);
      if (slotIndex === -1) return;
      const current = ordersFeed[slotIndex];
      if (!dashboardView.classList.contains("is-active") || !document.getElementById("tabHome").classList.contains("is-active")) {
        scheduleNext(intervalSec * 1000);
        return;
      }
      if (current.busy) { scheduleNext(1000); return; }
      current.busy = true;
      current.state = "sold";
      updateSingleCard(current);
      const t1 = setTimeout(() => {
        current.state = "exiting";
        updateSingleCard(current);
        const t2 = setTimeout(() => {
          const newOrder = makeOrder(slotKey, intervalSec, true, activePriceTier);
          const idxNow = ordersFeed.findIndex((o) => o.slotKey === slotKey);
          if (idxNow !== -1) { ordersFeed[idxNow] = newOrder; updateSingleCard(newOrder); }
          scheduleNext(intervalSec * 1000);
        }, 620);
        slotTimers.set(slotKey, t2);
      }, 850);
      slotTimers.set(slotKey, t1);
    };
    scheduleNext(intervalSec * 1000);
  }

  function setPriceTier(tier) {
    activePriceTier = PRICE_TIERS[tier] ? tier : "all";
    document.querySelectorAll(".tier-btn").forEach((btn) => btn.classList.toggle("is-active", btn.dataset.priceTier === activePriceTier));
    const subEl = document.getElementById("tierBannerSub");
    if (subEl) subEl.textContent = "Instant Add Amount + Bonus • Payouts from 1Win, Stake, Parimatch, 4Rabet, 1xBet, MelBet, Betway, Dafabet, BC.Game, Mostbet";
    ordersFeed = slotIntervals.map((sec, idx) => makeOrder(idx + 1, sec, true, activePriceTier));
    startSlideFeed();
  }

  function startSlideFeed() {
    stopFeedTimers();
    if (!ordersFeed.length) ordersFeed = slotIntervals.map((sec, idx) => makeOrder(idx + 1, sec, false, activePriceTier));
    renderOrders(true);
    ordersFeed.forEach((o) => scheduleSlotCycle(o.slotKey, o.intervalSec));
  }

  function syncWalletUI() {
    const user = getActiveUser();
    const bal = Number(user?.balance || 0);
    const comm = Number(user?.commission || 0);
    const formatted = formatINR(bal);
    document.getElementById("walletBalance").textContent = formatted;
    document.getElementById("statWallet").textContent = formatted;
    document.getElementById("statCommission").textContent = formatINR(comm);
    document.getElementById("withdrawBalanceAmt").textContent = formatted;
    document.getElementById("bankMaxHint").innerHTML = `${iconMarkup("ic-info", "ico-sm")} Max available: ${formatted}`;
    document.getElementById("upiMaxHint").innerHTML = `${iconMarkup("ic-info", "ico-sm")} Max available: ${formatted}`;
    document.getElementById("withdrawAlert").hidden = bal > 0;
  }

  function showAuthPage(pageId) {
    stopFeedTimers();
    authView.classList.add("is-active");
    dashboardView.classList.remove("is-active");
    Object.entries(authPages).forEach(([id, el]) => el.classList.toggle("is-active", id === pageId));
  }

  async function openDashboard(mobile) {
    await pullUsersFromFirebase();
    const user = loadUsers()[mobile];
    if (!user) { setSession(null); showAuthPage("loginPage"); return; }
    activeUserMobile = mobile;
    setSession(mobile);
    phoneRevealed = false;
    document.getElementById("profileUsername").textContent = user.username;
    document.getElementById("profilePhoneText").textContent = "······" + mobile.slice(-4);
    syncWalletUI();
    authView.classList.remove("is-active");
    dashboardView.classList.add("is-active");
    setWithdrawMethod("bank");
    if (supportMsgs) supportMsgs.innerHTML = "";
    renderOrderHistory();
    renderWithdrawalHistory();
    switchTab("tabHome");
    setPriceTier(activePriceTier);
  }

  function renderWithdrawalTab(container) {
    const user = getActiveUser();
    const requests = user?.withdrawals || [];
    const titleEl = document.getElementById("ordersSectionTitle");
    titleEl.textContent = requests.length ? `WITHDRAW REQUESTS (${requests.length})` : "WITHDRAW REQUESTS";
    if (!requests.length) {
      container.innerHTML = `<div class="empty-card"><div class="empty-icon">${iconMarkup("ic-inbox", "ico-lg")}</div><h3>No withdrawal requests yet</h3><p>Submit a withdrawal request from Profile → Request Withdrawal.</p></div>`;
      return;
    }
    container.innerHTML = `<div class="orders-list">${requests.map((r) => {
      const st = r.status || "pending";
      const cls = st === "success" ? "is-approved" : st === "failed" ? "is-rejected" : "";
      const txt = st === "success" ? `${iconMarkup("ic-check", "ico-sm")} SUCCESS` : st === "failed" ? `${iconMarkup("ic-x", "ico-sm")} FAILED` : `${iconMarkup("ic-clock", "ico-sm")} PENDING`;
      return `<article class="history-card">
        <div class="history-top"><div class="history-amount">₹${r.amount}</div><span class="status-pill ${cls}">${txt}</span></div>
        <div class="history-meta">${r.method} • ${r.detail}</div>
        <div class="history-meta">${iconMarkup("ic-clock", "ico-sm")} ${r.time}</div>
        ${r.reqId ? `<div class="task-row"><span>Request ID:</span><span class="task-id">${r.reqId}</span><button type="button" class="copy-btn" data-copy-id="${r.reqId}">${iconMarkup("ic-copy", "ico-sm")} Copy</button></div>` : ""}
      </article>`;
    }).join("")}</div>`;
    container.querySelectorAll(".copy-btn").forEach((btn) => btn.addEventListener("click", async () => {
      try { await navigator.clipboard.writeText(btn.dataset.copyId); } catch (_) {}
      const prev = btn.innerHTML;
      btn.innerHTML = `${iconMarkup("ic-check", "ico-sm")} Copied`;
      setTimeout(() => (btn.innerHTML = prev), 1400);
    }));
  }

  function renderOrderHistory() {
    const user = getActiveUser();
    const rawHistory = user?.history || { success: [], pending: [], failed: [] };
    const historyData = {
      success: (rawHistory.success || []).map((it) => normalizeHistoryRecord(it, "success")),
      pending: rawHistory.pending || [],
      failed: (rawHistory.failed || []).map((it) => normalizeHistoryRecord(it, "failed")),
    };
    const titleEl = document.getElementById("ordersSectionTitle");
    const container = document.getElementById("ordersHistoryContainer");

    if (activeOrderStatus === "withdraw") { renderWithdrawalTab(container); return; }

    const items = historyData[activeOrderStatus] || [];
    const tabMeta = {
      success: { title: "SUCCESS ORDERS", emptyTitle: "No approved orders found", emptyDesc: "Your approved orders will appear here." },
      pending: { title: "PENDING ORDERS", emptyTitle: "No pending orders found", emptyDesc: "Claimed orders awaiting verification appear here." },
      failed: { title: "FAILED ORDERS", emptyTitle: "No rejected or cancelled orders found", emptyDesc: "Your rejected or cancelled orders will appear here." },
    };
    const meta = tabMeta[activeOrderStatus] || tabMeta.pending;
    titleEl.textContent = items.length ? `${meta.title} (${items.length})` : meta.title;
    if (!items.length) {
      container.innerHTML = `<div class="empty-card"><div class="empty-icon">${iconMarkup("ic-inbox", "ico-lg")}</div><h3>${meta.emptyTitle}</h3><p>${meta.emptyDesc}</p></div>`;
      return;
    }
    const isPendingTab = activeOrderStatus === "pending";
    container.innerHTML = `<div class="orders-list">${items.map((item) => {
      const effectiveStatus = activeOrderStatus === "failed" ? "failed" : activeOrderStatus === "success" ? "success" : (item.status === "failed" || item.status === "success" ? item.status : "pending");
      const isSuccess = effectiveStatus === "success", isFailed = effectiveStatus === "failed";
      const pillText = isSuccess ? `${iconMarkup("ic-check", "ico-sm")} SUCCESS` : isFailed ? `${iconMarkup("ic-x", "ico-sm")} FAILED` : `${iconMarkup("ic-clock", "ico-sm")} PENDING`;
      const pillClass = isSuccess ? "is-approved" : isFailed ? "is-rejected" : "";
      const isSubmitted = item.status === "submitted" || Boolean(item.utrSubmitted) || Boolean(item.utr);
      const showPendingActions = isPendingTab && effectiveStatus === "pending" && !isSubmitted;

      return `
      <article class="history-card">
        <div class="history-top"><div class="history-amount">₹${item.amount}</div><span class="status-pill ${pillClass}">${pillText}</span></div>
        <div><span class="bonus-pill" style="margin-bottom:0;">${iconMarkup("ic-gift", "ico-sm")} +₹${item.bonus} bonus</span></div>
        <div class="order-source"><span>Payout Requests From</span><span class="source-tag">${item.source}</span></div>
        ${item.utr ? `<div class="history-meta">UTR: <strong>${item.utr}</strong>${item.method ? ` • ${item.method}` : ""}</div>` : ""}
        <div class="history-meta">${iconMarkup("ic-clock", "ico-sm")} ${item.time}</div>
        <div class="task-row"><span>Order Code:</span><span class="task-id">${item.orderCode || item.taskId}</span><button type="button" class="copy-btn" data-copy-id="${item.orderCode || item.taskId}">${iconMarkup("ic-copy", "ico-sm")} Copy</button></div>
        ${showPendingActions ? `
        <div style="display:flex;gap:10px;margin-top:6px;">
          <button type="button" class="pay-btn" style="flex:1;padding:10px;font-size:12px;" data-pay-again="${item.reqId}">${iconMarkup("ic-card", "ico-sm")} Pay Again</button>
          <button type="button" class="pay-btn" style="flex:1;padding:10px;font-size:12px;background:#b91c1c;color:#fff;" data-cancel-order="${item.reqId}">${iconMarkup("ic-x", "ico-sm")} Cancel</button>
        </div>
        ` : ""}
      </article>`;
    }).join("")}</div>`;

    container.querySelectorAll(".copy-btn").forEach((btn) => btn.addEventListener("click", async () => {
      try { await navigator.clipboard.writeText(btn.dataset.copyId); } catch (_) {}
      const prev = btn.innerHTML;
      btn.innerHTML = `${iconMarkup("ic-check", "ico-sm")} Copied`;
      setTimeout(() => (btn.innerHTML = prev), 1400);
    }));

    if (isPendingTab) {
      container.querySelectorAll("[data-pay-again]").forEach((btn) => btn.addEventListener("click", () => {
        const item = (historyData.pending || []).find((p) => p.reqId === btn.dataset.payAgain);
        if (item && item.status === "pending" && !item.utrSubmitted && !item.utr) {
          openPaymentModal({ reqId: item.reqId, taskId: item.taskId, orderCode: item.orderCode || item.taskId, amount: item.amountNum || parseMoneyNum(item.amount), bonus: item.bonusNum || parseMoneyNum(item.bonus), source: item.source });
        }
      }));
      container.querySelectorAll("[data-cancel-order]").forEach((btn) => btn.addEventListener("click", () => {
        const reqId = btn.dataset.cancelOrder;
        updateActiveUser((u) => {
          u.history = u.history || { success: [], pending: [], failed: [] };
          const idx = u.history.pending.findIndex((p) => p.reqId === reqId && p.status === "pending" && !p.utrSubmitted && !p.utr);
          if (idx !== -1) {
            const [removed] = u.history.pending.splice(idx, 1);
            removed.resolvedAt = new Date().toLocaleString("en-IN");
            removed.status = "failed";
            removed.utrSubmitted = false;
            u.history.failed.unshift(removed);
          }
        });
        syncWalletUI();
        renderOrderHistory();
      }));
    }
  }

  function syncSegmentButtons() {
    document.querySelectorAll(".seg-btn").forEach((btn) => btn.classList.toggle("is-active", btn.dataset.orderStatus === activeOrderStatus));
  }

  function switchTab(tabId) {
    const isProfileRelated = tabId === "tabProfile" || PROFILE_SUBPAGES.includes(tabId);
    document.querySelectorAll(".nav-btn").forEach((b) => {
      const target = b.dataset.tab;
      b.classList.toggle("is-active", target === tabId || (target === "tabProfile" && isProfileRelated));
    });
    document.querySelectorAll(".dash-tab").forEach((tab) => tab.classList.toggle("is-active", tab.id === tabId));
    if (tabId === "tabHome") renderOrders(false);
    if (tabId === "tabOrders") renderOrderHistory();
    if (tabId === "pageHistory") renderWithdrawalHistory();
    if (tabId === "pageWithdraw") { syncWalletUI(); setWithdrawMethod("bank"); }
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function renderWithdrawalHistory() {
    const user = getActiveUser();
    const requests = user?.withdrawals || [];
    const box = document.getElementById("withdrawalHistoryList");
    if (!requests.length) {
      box.innerHTML = `<div class="empty-card"><div class="empty-icon">${iconMarkup("ic-inbox", "ico-lg")}</div><h3>No withdrawal requests yet</h3><p>Your withdrawal history will appear here.</p></div>`;
      return;
    }
    box.innerHTML = `<div class="orders-list">${requests.map((r) => {
      const st = r.status || "pending";
      const cls = st === "success" ? "is-approved" : st === "failed" ? "is-rejected" : "";
      const txt = st === "success" ? `${iconMarkup("ic-check", "ico-sm")} SUCCESS` : st === "failed" ? `${iconMarkup("ic-x", "ico-sm")} FAILED` : `${iconMarkup("ic-clock", "ico-sm")} PENDING`;
      return `<article class="history-card"><div class="history-top"><div class="history-amount">₹${r.amount}</div><span class="status-pill ${cls}">${txt}</span></div><div class="history-meta">${r.method} • ${r.detail} • ${r.time}</div></article>`;
    }).join("")}</div>`;
  }

  document.querySelectorAll(".nav-btn").forEach((btn) => btn.addEventListener("click", () => switchTab(btn.dataset.tab)));
  document.querySelectorAll("[data-open-page]").forEach((btn) => btn.addEventListener("click", () => switchTab(btn.dataset.openPage)));
  document.querySelectorAll("[data-back-profile]").forEach((btn) => btn.addEventListener("click", () => switchTab("tabProfile")));

  document.getElementById("logoutBtn").addEventListener("click", () => {
    activeUserMobile = null;
    setSession(null);
    if (supportMsgs) supportMsgs.innerHTML = "";
    document.getElementById("loginForm").reset();
    document.getElementById("loginStatus").textContent = "";
    showAuthPage("loginPage");
  });

  document.getElementById("togglePhoneBtn").addEventListener("click", () => {
    if (!activeUserMobile) return;
    phoneRevealed = !phoneRevealed;
    document.getElementById("profilePhoneText").textContent = phoneRevealed ? `+91 ${activeUserMobile}` : "······" + activeUserMobile.slice(-4);
  });

  document.querySelectorAll(".method-btn").forEach((btn) => btn.addEventListener("click", () => setWithdrawMethod(btn.dataset.method)));

  document.getElementById("bankWithdrawForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const status = document.getElementById("withdrawStatus");
    const user = getActiveUser();
    const amt = Number(document.getElementById("bankAmount").value);
    const holder = document.getElementById("bankHolder").value.trim();
    const bankName = document.getElementById("bankName").value.trim();
    const acc = document.getElementById("bankAccount").value.trim();
    const ifsc = document.getElementById("bankIfsc").value.trim();
    status.classList.remove("is-ok");
    if (!user || !amt || amt <= 0 || amt > Number(user.balance || 0)) return (status.textContent = "Insufficient balance. Please earn some balance before requesting a withdrawal.");
    if (!acc || !ifsc) return (status.textContent = "Please enter bank account number and IFSC code.");
    const detail = `${bankName || "Bank"} • A/C ${acc} • IFSC ${ifsc}${holder ? ` • ${holder}` : ""}`;
    const reqId = genId("WD");
    updateActiveUser((u) => {
      u.withdrawals = u.withdrawals || [];
      u.balance = Number((Number(u.balance) - amt).toFixed(2));
      u.withdrawals.unshift({ reqId, amount: amt.toFixed(2), method: "BANK", detail, time: new Date().toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" }) + " IST", status: "pending" });
    });
    syncWalletUI();
    status.classList.add("is-ok");
    status.textContent = "Request sent for approval...";
    e.currentTarget.reset();
    await sendWithdrawalToTelegram(reqId, activeUserMobile, user.username, detail, amt.toFixed(2), "BANK");
  });

  document.getElementById("upiWithdrawForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const status = document.getElementById("upiStatus");
    const user = getActiveUser();
    const amt = Number(document.getElementById("upiAmount").value);
    const upiId = document.getElementById("upiId").value.trim();
    status.classList.remove("is-ok");
    if (!user || !amt || amt <= 0 || amt > Number(user.balance || 0)) return (status.textContent = "Insufficient balance. Please earn some balance before requesting a withdrawal.");
    if (!upiId || !upiId.includes("@")) return (status.textContent = "Please enter a valid UPI ID (e.g., name@upi).");
    const reqId = genId("WD");
    updateActiveUser((u) => {
      u.withdrawals = u.withdrawals || [];
      u.balance = Number((Number(u.balance) - amt).toFixed(2));
      u.withdrawals.unshift({ reqId, amount: amt.toFixed(2), method: "UPI", detail: upiId, time: new Date().toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" }) + " IST", status: "pending" });
    });
    syncWalletUI();
    status.classList.add("is-ok");
    status.textContent = "Request sent for approval...";
    e.currentTarget.reset();
    await sendWithdrawalToTelegram(reqId, activeUserMobile, user.username, upiId, amt.toFixed(2), "UPI");
  });

  document.querySelectorAll("[data-show-page]").forEach((btn) => btn.addEventListener("click", () => showAuthPage(btn.dataset.showPage)));
  document.querySelectorAll(".toggle-password").forEach((btn) => btn.addEventListener("click", () => {
    const input = document.getElementById(btn.dataset.target);
    if (input) input.type = input.type === "password" ? "text" : "password";
  }));
  document.querySelectorAll(".tier-btn").forEach((btn) => btn.addEventListener("click", () => setPriceTier(btn.dataset.priceTier)));
  document.getElementById("sortOrdersBtn").addEventListener("click", (e) => {
    sortAsc = !sortAsc;
    e.currentTarget.innerHTML = `${iconMarkup("ic-sort", "ico-sm")} ${sortAsc ? "Low to High" : "High to Low"}`;
    renderOrders(true);
  });
  document.querySelectorAll(".seg-btn").forEach((btn) => btn.addEventListener("click", () => { activeOrderStatus = btn.dataset.orderStatus; syncSegmentButtons(); renderOrderHistory(); }));

  document.getElementById("loginForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const mobile = document.getElementById("loginMobile").value.trim();
    const pass = document.getElementById("loginPassword").value;
    const status = document.getElementById("loginStatus");
    const users = await pullUsersFromFirebase();
    if (!users[mobile] || users[mobile].password !== pass) { status.textContent = "Invalid mobile number or password."; return; }
    status.textContent = "";
    await openDashboard(mobile);
  });

  document.getElementById("regSendOtpBtn").addEventListener("click", async () => {
    const username = document.getElementById("regUsername").value.trim();
    const mobile = document.getElementById("regMobile").value.trim();
    const pass = document.getElementById("regPassword").value;
    const confirm = document.getElementById("regConfirmPassword").value;
    const status = document.getElementById("registerStatus");
    status.classList.remove("is-ok");
    status.textContent = "";
    if (!username) return (status.textContent = "Please enter a username.");
    if (!/^\d{10}$/.test(mobile)) return (status.textContent = "Enter a valid 10-digit mobile number.");
    if (pass.length < 6) return (status.textContent = "Password must be at least 6 characters.");
    if (pass !== confirm) return (status.textContent = "Passwords do not match.");
    const users = await pullUsersFromFirebase();
    if (users[mobile]) return (status.textContent = "Mobile number already registered.");
    const otp = drawOtpFromPool();
    pendingRegistration = { username, mobile, password: pass, otp };
    document.getElementById("regStep1Fields").hidden = true;
    document.getElementById("regStep2Fields").hidden = false;
    document.getElementById("regStep1").classList.replace("is-active", "is-done");
    document.getElementById("regLine1").classList.add("is-done");
    document.getElementById("regStep2").classList.add("is-active");
    clearTimeout(regAutoFillTimer);
    regAutoFillTimer = setTimeout(() => (document.getElementById("regOtp").value = otp), 800);
  });

  document.getElementById("regBackBtn").addEventListener("click", () => {
    document.getElementById("regStep1Fields").hidden = false;
    document.getElementById("regStep2Fields").hidden = true;
    document.getElementById("registerStatus").textContent = "";
  });

  document.getElementById("registerForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const status = document.getElementById("registerStatus");
    const otpInput = document.getElementById("regOtp").value.trim();
    if (!pendingRegistration || otpInput !== pendingRegistration.otp) { status.classList.remove("is-ok"); status.textContent = "Invalid OTP."; return; }
    const users = await pullUsersFromFirebase();
    const mobile = pendingRegistration.mobile;
    users[mobile] = {
      username: pendingRegistration.username,
      mobile,
      password: pendingRegistration.password,
      balance: 0,
      commission: 0,
      withdrawals: [],
      history: { success: [], pending: [], failed: [] },
      createdAt: new Date().toISOString(),
    };
    saveUsers(users, [mobile]);
    pendingRegistration = null;
    e.currentTarget.reset();
    await openDashboard(mobile);
  });

  document.getElementById("fpSendOtpBtn").addEventListener("click", async () => {
    const mobile = document.getElementById("fpMobile").value.trim();
    const status = document.getElementById("forgotStatus");
    status.classList.remove("is-ok");
    status.textContent = "";
    if (!/^\d{10}$/.test(mobile)) return (status.textContent = "Enter a valid 10-digit mobile number.");
    const users = await pullUsersFromFirebase();
    if (!users[mobile]) return (status.textContent = "No account found with this mobile number.");
    pendingResetMobile = mobile;
    pendingResetOtp = drawOtpFromPool();
    document.getElementById("fpStep1Fields").hidden = true;
    document.getElementById("fpStep2Fields").hidden = false;
    document.getElementById("fpStep1").classList.replace("is-active", "is-done");
    document.getElementById("fpLine1").classList.add("is-done");
    document.getElementById("fpStep2").classList.add("is-active");
    setTimeout(() => (document.getElementById("fpOtp").value = pendingResetOtp), 800);
  });

  document.getElementById("fpVerifyOtpBtn").addEventListener("click", () => {
    const otpInput = document.getElementById("fpOtp").value.trim();
    const status = document.getElementById("forgotStatus");
    status.classList.remove("is-ok");
    if (otpInput !== pendingResetOtp) return (status.textContent = "Invalid OTP.");
    document.getElementById("fpStep2Fields").hidden = true;
    document.getElementById("fpStep3Fields").hidden = false;
    document.getElementById("fpStep2").classList.replace("is-active", "is-done");
    document.getElementById("fpLine2").classList.add("is-done");
    document.getElementById("fpStep3").classList.add("is-active");
    status.textContent = "";
  });

  document.getElementById("forgotForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const status = document.getElementById("forgotStatus");
    const np = document.getElementById("fpNewPassword").value;
    const cp = document.getElementById("fpConfirmPassword").value;
    status.classList.remove("is-ok");
    if (np.length < 6) return (status.textContent = "Password must be at least 6 characters.");
    if (np !== cp) return (status.textContent = "Passwords do not match.");
    const users = await pullUsersFromFirebase();
    if (pendingResetMobile && users[pendingResetMobile]) {
      users[pendingResetMobile].password = np;
      saveUsers(users, [pendingResetMobile]);
      document.getElementById("fpStep3Fields").hidden = true;
      document.getElementById("fpSuccessBanner").hidden = false;
      status.textContent = "";
    }
  });

  document.getElementById("changePassForm").addEventListener("submit", (e) => {
    e.preventDefault();
    const cur = document.getElementById("currentPass").value;
    const nxt = document.getElementById("newPass").value;
    const status = document.getElementById("changePassStatus");
    const user = getActiveUser();
    status.classList.remove("is-ok");
    if (!user || user.password !== cur) return (status.textContent = "Current password is incorrect.");
    if (nxt.length < 6) return (status.textContent = "New password must be at least 6 characters.");
    updateActiveUser((u) => { u.password = nxt; });
    status.classList.add("is-ok");
    status.textContent = "Password updated successfully!";
    e.currentTarget.reset();
  });

  const supportModal = document.getElementById("supportModal");
  const supportMsgs = document.getElementById("supportMessages");
  const supportMediaInput = document.getElementById("supportMediaInput");
  const supportMediaPreview = document.getElementById("supportMediaPreview");

  function appendSupportMsg(text, isUser, replyId = null) {
    if (!supportMsgs) return;
    if (replyId && supportMsgs.querySelector(`[data-reply-id="${replyId}"]`)) return;
    const row = document.createElement("div");
    row.className = "chat-row" + (isUser ? " is-user" : "");
    if (replyId) row.dataset.replyId = String(replyId);
    const time = new Date().toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" });
    const bubble = document.createElement("div");
    bubble.className = "chat-bubble";
    bubble.textContent = text;
    const timeEl = document.createElement("div");
    timeEl.className = "chat-time";
    timeEl.textContent = time;
    row.appendChild(bubble);
    row.appendChild(timeEl);
    supportMsgs.appendChild(row);
    supportMsgs.scrollTop = supportMsgs.scrollHeight;
  }

  function renderSupportRepliesForActiveTicket() {
    if (!activeUserMobile || !supportMsgs) return;
    const ticketId = localStorage.getItem(getSupportTicketKey(activeUserMobile));
    if (!ticketId) return;
    const msgs = loadSupportRepliesForUser(activeUserMobile, ticketId);
    for (const m of msgs) {
      appendSupportMsg(m.text, false, m.id);
    }
  }

  if (supportMediaInput && supportMediaPreview) {
    supportMediaInput.addEventListener("change", () => {
      const file = supportMediaInput.files && supportMediaInput.files[0];
      if (file) {
        supportMediaPreview.hidden = false;
        supportMediaPreview.innerHTML = `<span>${escapeHtml(file.name.slice(0, 32))}</span><button type="button" id="clearSupportMedia">✕</button>`;
        document.getElementById("clearSupportMedia")?.addEventListener("click", () => {
          supportMediaInput.value = "";
          supportMediaPreview.hidden = true;
          supportMediaPreview.innerHTML = "";
        });
      } else {
        supportMediaPreview.hidden = true;
        supportMediaPreview.innerHTML = "";
      }
    });
  }

  document.getElementById("supportBtn").addEventListener("click", () => {
    supportModal.hidden = false;
    renderSupportRepliesForActiveTicket();
  });
  document.getElementById("supportCloseBtn").addEventListener("click", () => {
    supportModal.hidden = true;
  });

  document.getElementById("supportChatForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const input = document.getElementById("supportChatInput");
    const submitBtn = e.currentTarget.querySelector('button[type="submit"]');
    const txt = input.value.trim();
    const file = supportMediaInput?.files && supportMediaInput.files[0];

    if (!txt && !file) return;

    if (txt) appendSupportMsg(txt, true);
    if (file) appendSupportMsg(`📎 ${file.name}`, true);

    input.value = "";
    if (supportMediaInput) supportMediaInput.value = "";
    if (supportMediaPreview) {
      supportMediaPreview.hidden = true;
      supportMediaPreview.innerHTML = "";
    }
    if (submitBtn) submitBtn.disabled = true;

    const user = getActiveUser();
    const mobileRaw = activeUserMobile || user?.mobile || "guest";
    const username = escapeHtml(user?.username || "Guest");
    const mobile = escapeHtml(mobileRaw);
    const safeTxt = escapeHtml(txt);

    const ticketId = localStorage.getItem(getSupportTicketKey(mobileRaw)) || genId("SUP");
    localStorage.setItem(getSupportTicketKey(mobileRaw), ticketId);

    const caption =
      `💬 <b>Support Chat</b>\n\n` +
      `🎫 Ticket: <code>${ticketId}</code>\n` +
      `👤 <b>User:</b> ${username} (+91 ${mobile})\n` +
      (safeTxt ? `✉️ <b>Message:</b> ${safeTxt}\n` : "") +
      `🕒 ${new Date().toLocaleString("en-IN")}`;

    const sent = file
      ? await sendTelegramSupportMedia(file, caption)
      : await sendTelegramRequest(caption, "sup:" + ticketId, { withButtons: false });

    if (submitBtn) submitBtn.disabled = false;

    if (sent) {
      appendSupportMsg(`Support ko bhej diya gaya hai (Ticket: ${ticketId}). Reply yahin aayega.`, false);
    } else {
      appendSupportMsg("Send nahi ho paya. Bot token/chatId ya network check karein.", false);
    }
  });

  (async () => {
    setWithdrawMethod("bank");
    applyTheme();
    initFirebase();
    subscribeFirebaseUsers();
    const users = await pullUsersFromFirebase();
    startTelegramPolling();
    const savedSession = getSession();
    if (savedSession && users[savedSession]) {
      await openDashboard(savedSession);
    } else {
      showAuthPage("loginPage");
    }
  })();
});
