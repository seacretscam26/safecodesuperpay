window.SUPERPAY_CONFIG = {
  // Move Telegram bot tokens & polling to a backend/serverless proxy in production.
  TELEGRAM_BOTS: [
    {
      token: "",
      chatId: "",
      offsetKey: "superpay_tg_offset_1",
    },
    {
      token: "",
      chatId: "",
      offsetKey: "superpay_tg_offset_2",
    },
  ],
  STORAGE_KEYS: {
    USERS: "superpay_users_v1",
    SESSION: "superpay_session_v1",
    THEME: "superpay_theme_v1",
  },
  MERCHANT_UPI_ID: "ravi9956@fam",
  QR_BY_AMOUNT: {
    100: "https://i.ibb.co/v4xfpgQX/Ravi-qr-code.png",
    150: "https://i.ibb.co/G3vzh3Ct/Ravi-qr-code-1.png",
    200: "https://i.ibb.co/B5kLNsty/Ravi-qr-code-2.png",
    250: "https://i.ibb.co/RpKGS3r9/Ravi-qr-code-3.png",
    300: "https://i.ibb.co/d0T3Dz3H/Ravi-qr-code-4.png",
    350: "https://i.ibb.co/HT36zXMC/Ravi-qr-code-5.png",
    400: "https://i.ibb.co/8nBL9rWg/Ravi-qr-code-6.png",
    450: "https://i.ibb.co/KzqbjGMC/Ravi-qr-code-7.png",
    500: "https://i.ibb.co/HfSkzX1L/Ravi-qr-code-8.png",
    550: "https://i.ibb.co/tp6zcfFx/Ravi-qr-code-9.png",
    600: "https://i.ibb.co/HLkPdMXk/Ravi-qr-code-10.png",
    650: "https://i.ibb.co/1YZX2sbd/Ravi-qr-code-11.png",
    700: "https://i.ibb.co/PZnzRpnx/Ravi-qr-code-12.png",
    750: "https://i.ibb.co/LXLLKpHx/Ravi-qr-code-13.png",
    800: "https://i.ibb.co/4g1pSPg3/Ravi-qr-code-14.png",
    850: "https://i.ibb.co/FLQpyRGn/Ravi-qr-code-15.png",
    900: "https://i.ibb.co/WvLqpC9V/Ravi-qr-code-16.png",
    950: "https://i.ibb.co/Cpwndh0Q/Ravi-qr-code-17.png",
    1000: "https://i.ibb.co/bM4DtRhH/Ravi-qr-code-18.png",
  },
  PRICE_TIERS: {
    all: [100, 150, 200, 250, 300, 350, 400, 450, 500, 550, 600, 650, 700, 750, 800, 850, 900, 950, 1000],
    low: [100, 150, 200, 250, 300, 350, 400, 450, 500],
    high: [550, 600, 650, 700, 750, 800, 850, 900, 950, 1000],
  },
  PROVIDERS: [
    "BC.GAME",
    "BETWAY",
    "1WIN",
    "1XBET",
    "PARIMATCH",
    "STAKE",
    "4RABET",
    "MELBET",
    "MOSTBET",
    "DAFABET",
  ],
  SLOT_INTERVALS: [6, 9, 6, 9, 6, 9, 6, 9, 6, 9, 6, 9, 6, 9, 6, 9, 6, 9],
};

// Firebase Realtime Database & Auth config
window.firebaseConfig = {
  apiKey: "AIzaSyCMfqE7ypq2Ze1yVc_4lVbxx7SZbOrGxhQ",
  authDomain: "superpayout.firebaseapp.com",
  databaseURL: "https://superpayout-default-rtdb.asia-southeast1.firebasedatabase.app",
  projectId: "superpayout",
  storageBucket: "superpayout.firebasestorage.app",
  messagingSenderId: "1076707342478",
  appId: "1:1076707342478:web:f96a634bfc25ac9f8bf1df",
  measurementId: "G-9SHM91209P",
};
