
import http from "node:http";
import { readFile } from "node:fs/promises";
import { timingSafeEqual, createHash } from "node:crypto";

// ======================================================
// ASTRA 2.0 SERVER
// Tundra Labs API
// No ENV required
// ======================================================

// SERVER SETTINGS
const PORT = 3000;
const HOST = "0.0.0.0";

// ВСТАВЬ СВОЙ API KEY
const API_URL = "https://ai.starimg.ru/v1";
const API_KEY = "sk-star-6ef087da276a1de89f08c2f38665188f41b1103c92069c7e6e1a299ffc7fa455";

// ПАРОЛЬ ДЛЯ ВХОДА В ASTRA
const PASSWORD = "K9vR4xT7mQ2pL8nW5zA1cF6hJ3sD0bYx";

// HTML
const index = await readFile(
  new URL("./public/index.html", import.meta.url)
);

// ======================================================
// STATE
// ======================================================

let modelsCache = [];
let modelsExpires = 0;
let modelRequest = null;

let activeRequests = 0;

const buckets = new Map();

// ======================================================
// RATE LIMIT
// ======================================================

function limit(key, max, interval = 60000) {
  const now = Date.now();

  let bucket = buckets.get(key);

  if (!bucket || bucket.expires <= now) {
    bucket = {
      count: 0,
      expires: now + interval
    };

    buckets.set(key, bucket);
  }

  bucket.count++;

  return bucket.count <= max;
}

setInterval(() => {
  const now = Date.now();

  for (const [key, value] of buckets) {
    if (value.expires <= now) {
      buckets.delete(key);
    }
  }
}, 60000).unref();

// ======================================================
// AUTH
// ======================================================

function digest(value) {
  return createHash("sha256")
    .update(value)
    .digest();
}

function authorized(req) {
  const auth = req.headers.authorization || "";

  if (!auth.startsWith("Basic ")) {
    return false;
  }

  if (
    !PASSWORD ||
    PASSWORD.startsWith("ВСТАВЬ_")
  ) {
    return false;
  }

  try {
    const supplied = Buffer.from(
      auth.slice(6),
      "base64"
    ).toString("utf8");

    const expected = "astra:" + PASSWORD;

    return timingSafeEqual(
      digest(supplied),
      digest(expected)
    );
  } catch {
    return false;
  }
}

// ======================================================
// HTTP HELPERS
// ======================================================

function json(res, status, data) {
  if (res.destroyed || res.writableEnded) return;

  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });

  res.end(JSON.stringify(data));
}

function error(status, message) {
  return Object.assign(
    new Error(message),
    { status }
  );
}

async function readBody(req) {
  const chunks = [];
  let size = 0;

  for await (const chunk of req) {
    size += chunk.length;

    if (size > 256 * 1024) {
      throw error(413, "Слишком большой запрос");
    }

    chunks.push(chunk);
  }

  try {
    return JSON.parse(
      Buffer.concat(chunks).toString("utf8")
    );
  } catch {
    throw error(400, "Некорректный JSON");
  }
}

// ======================================================
// TUNDRA API
// ======================================================

async function tundra(path, body, signal) {
  if (
    !API_KEY ||
    API_KEY.startsWith("ВСТАВЬ_")
  ) {
    throw error(
      500,
      "Не указан API KEY Tundra Labs в server.js"
    );
  }

  const timeout = AbortSignal.timeout(120000);

  const signals = signal
    ? AbortSignal.any([timeout, signal])
    : timeout;

  let response;

  try {
    response = await fetch(API_URL + path, {
      method: body ? "POST" : "GET",

      redirect: "error",
      signal: signals,

      headers: {
        Authorization: `Bearer ${API_KEY}`,
        "Content-Type": "application/json",
        Accept: "application/json"
      },

      body: body
        ? JSON.stringify(body)
        : undefined
    });
  } catch (err) {
    if (err.name === "TimeoutError") {
      throw error(504, "Истекло время ожидания Tundra Labs");
    }

    if (err.name === "AbortError") {
      throw error(499, "Запрос отменён");
    }

    throw error(502, "Не удалось подключиться к Tundra Labs");
  }

  const raw = await response.text();

  let result;

  try {
    result = JSON.parse(raw);
  } catch {
    result = { raw };
  }

  if (!response.ok) {
    console.error(
      "[TUNDRA ERROR]",
      response.status,
      JSON.stringify(result).slice(0, 3000)
    );

    const messages = {
      400: "Провайдер отклонил запрос. Проверь параметры модели.",
      401: "Неверный API KEY Tundra Labs.",
      402: "Недостаточно средств у провайдера.",
      403: "Провайдер запретил доступ.",
      404: "Маршрут или модель не найдены.",
      429: "Превышен лимит запросов провайдера."
    };

    throw error(
      response.status === 429 ? 429 : 502,
      messages[response.status] ||
      `Ошибка Tundra Labs: HTTP ${response.status}`
    );
  }

  if (result?.error) {
    console.error("[TUNDRA RESPONSE ERROR]", result.error);

    throw error(
      502,
      typeof result.error === "string"
        ? result.error
        : result.error.message || "Ошибка модели"
    );
  }

  return result;
}

// ======================================================
// MODEL CATALOG
// ======================================================

async function getModels() {
  if (
    modelsCache.length &&
    Date.now() < modelsExpires
  ) {
    return modelsCache;
  }

  if (!modelRequest) {
    modelRequest = (async () => {
      const result = await tundra("/models");

      const data =
        Array.isArray(result)
          ? result
          : Array.isArray(result.data)
            ? result.data
            : Array.isArray(result.models)
              ? result.models
              : Array.isArray(result.data?.data)
                ? result.data.data
                : [];

      const models = data
        .filter(m =>
          typeof m?.id === "string" &&
          m.id.length > 0 &&
          m.id.length <= 250
        )
        .map(m => ({
          id: m.id,
          owner:
            typeof m.owned_by === "string"
              ? m.owned_by
              : "Tundra Labs"
        }));

      if (!models.length) {
        console.error(
          "[ASTRA MODELS]",
          JSON.stringify(result).slice(0, 3000)
        );

        throw error(
          502,
          "Tundra Labs вернул пустой или неизвестный каталог моделей"
        );
      }

      modelsCache = models;
      modelsExpires = Date.now() + 300000;

      console.log(
        `[ASTRA] Загружено моделей: ${models.length}`
      );

      return models;
    })().finally(() => {
      modelRequest = null;
    });
  }

  return modelRequest;
}

// ======================================================
// RESPONSE PARSER
// ======================================================

function extractModelText(result) {
  function extract(value) {
    if (typeof value === "string") {
      return value.trim() || null;
    }

    if (Array.isArray(value)) {
      const parts = value
        .map(item => {
          if (typeof item === "string") {
            return item;
          }

          if (
            item &&
            typeof item.text === "string"
          ) {
            return item.text;
          }

          if (
            item &&
            typeof item.content === "string"
          ) {
            return item.content;
          }

          return "";
        })
        .filter(Boolean);

      return parts.join("").trim() || null;
    }

    return null;
  }

  const candidates = [
    result?.choices?.[0]?.message?.content,
    result?.choices?.[0]?.text,
    result?.data?.choices?.[0]?.message?.content,
    result?.data?.choices?.[0]?.text,
    result?.output_text,
    result?.data?.output_text,
    result?.response,
    result?.data?.response,
    result?.text,
    result?.data?.text,
    result?.message?.content,
    result?.data?.message?.content
  ];

  for (const candidate of candidates) {
    const text = extract(candidate);

    if (text) return text;
  }

  // Responses API
  const output = result?.output || result?.data?.output;

  if (Array.isArray(output)) {
    const parts = [];

    for (const item of output) {
      if (typeof item?.text === "string") {
        parts.push(item.text);
      }

      if (Array.isArray(item?.content)) {
        for (const block of item.content) {
          if (typeof block?.text === "string") {
            parts.push(block.text);
          }
        }
      }
    }

    if (parts.length) {
      return parts.join("\n").trim();
    }
  }

  return null;
}

// ======================================================
// MESSAGE VALIDATION
// ======================================================

function validateMessages(messages) {
  if (
    !Array.isArray(messages) ||
    messages.length < 1 ||
    messages.length > 25
  ) {
    throw error(400, "Некорректная история сообщений");
  }

  let total = 0;

  const result = messages.map(m => {
    if (
      !m ||
      !["user", "assistant"].includes(m.role) ||
      typeof m.content !== "string" ||
      m.content.length > 20000
    ) {
      throw error(400, "Некорректное сообщение");
    }

    total += m.content.length;

    return {
      role: m.role,
      content: m.content
    };
  });

  if (total > 60000) {
    throw error(413, "Слишком большой контекст");
  }

  if (result.at(-1).role !== "user") {
    throw error(400, "Ожидается сообщение пользователя");
  }

  return result;
}

// ======================================================
// ASTRA CHAT ENGINE
// ======================================================

async function chat(body, signal) {
  const models = await getModels();

  if (
    typeof body?.model !== "string" ||
    !models.some(m => m.id === body.model)
  ) {
    throw error(400, "Выбранная модель недоступна");
  }

  const messages = validateMessages(body.messages);

  const profile = body.profile || {};

  const personality = String(
    profile.personality || "Дружелюбный"
  ).slice(0, 100);

  const instructions = String(
    profile.instructions || ""
  ).slice(0, 4000);

  const levels = [
    "Отвечай максимально кратко.",
    "Дай сбалансированный ответ.",
    "Подробно объясняй существенные детали.",
    "Дай развёрнутый ответ с проверяемыми выводами."
  ];

  const level = Number.isInteger(profile.level)
    ? Math.min(4, Math.max(1, profile.level))
    : 2;

  const system = [
    "Ты ассистент приложения ASTRA.",
    "Отвечай на языке пользователя.",
    `Стиль общения: ${personality}.`,
    levels[level - 1],
    "Не заявляй о действиях, которые не выполнял.",
    instructions
  ].filter(Boolean).join("\n");

  const result = await tundra(
    "/chat/completions",
    {
      model: body.model,

      messages: [
        {
          role: "system",
          content: system
        },
        ...messages
      ],

      stream: false,
      max_tokens: 4096
    },
    signal
  );

  const text = extractModelText(result);

  if (!text) {
    console.error(
      "[ASTRA UNKNOWN RESPONSE]",
      JSON.stringify({
        keys: Object.keys(result || {}),
        dataKeys: Object.keys(result?.data || {}),
        choices: result?.choices?.length || 0,
        response: JSON.stringify(result).slice(0, 5000)
      })
    );

    throw error(
      502,
      "Модель вернула ответ в неизвестном формате. Проверь логи сервера."
    );
  }

  return {
    text,
    model: body.model
  };
}

// ======================================================
// HTTP SERVER
// ======================================================

const server = http.createServer(async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");

  res.setHeader(
    "Content-Security-Policy",
    "frame-ancestors 'none'; base-uri 'none'; object-src 'none'"
  );

  try {
    const ip = req.socket.remoteAddress || "unknown";

    const url = new URL(
      req.url,
      `http://${req.headers.host || "localhost"}`
    );

    const path = url.pathname;

    // AUTH
    if (!authorized(req)) {
      if (!limit("login:" + ip, 20)) {
        return json(res, 429, {
          error: "Слишком много попыток входа"
        });
      }

      res.setHeader(
        "WWW-Authenticate",
        'Basic realm="ASTRA"'
      );

      return json(res, 401, {
        error: "Требуется авторизация"
      });
    }

    // FRONTEND
    if (
      req.method === "GET" &&
      ["/", "/index.html"].includes(path)
    ) {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8"
      });

      return res.end(index);
    }

    // REQUEST PROTECTION
    if (
      req.headers["sec-fetch-site"] === "cross-site"
    ) {
      return json(res, 403, {
        error: "Запрос запрещён"
      });
    }

    // HEALTH
    if (
      req.method === "GET" &&
      path === "/api/health"
    ) {
      return json(res, 200, {
        status: "online",
        server: "ASTRA",
        provider: "Tundra Labs",
        activeRequests
      });
    }

    // MODELS
    if (
      req.method === "GET" &&
      path === "/api/models"
    ) {
      if (!limit("models:" + ip, 60)) {
        throw error(429, "Слишком много запросов");
      }

      const models = await getModels();

      return json(res, 200, {
        data: models
      });
    }

    // CHAT
    if (
      req.method === "POST" &&
      path === "/api/chat"
    ) {
      if (
        req.headers["x-astra-client"] !== "web" ||
        !req.headers["content-type"]
          ?.startsWith("application/json")
      ) {
        throw error(403, "Недопустимый запрос");
      }

      if (!limit("chat:" + ip, 20)) {
        throw error(429, "Слишком много запросов");
      }

      if (!limit("daily:" + ip, 500, 86400000)) {
        throw error(429, "Дневной лимит исчерпан");
      }

      if (activeRequests >= 3) {
        throw error(429, "Сервер занят");
      }

      activeRequests++;

      const controller = new AbortController();

      res.on("close", () => {
        if (!res.writableEnded) {
          controller.abort();
        }
      });

      try {
        const body = await readBody(req);

        const result = await chat(
          body,
          controller.signal
        );

        return json(res, 200, result);

      } finally {
        activeRequests--;
      }
    }

    return json(res, 404, {
      error: "Маршрут не найден"
    });

  } catch (err) {
    if (res.destroyed || res.writableEnded) return;

    console.error(
      "[ASTRA SERVER ERROR]",
      err.message
    );

    return json(
      res,
      err.status || 502,
      {
        error: err.message || "Внутренняя ошибка сервера"
      }
    );
  }
});

// ======================================================
// START
// ======================================================

server.listen(PORT, HOST, () => {
  console.log("--------------------------------");
  console.log(" ASTRA 2.0 SERVER");
  console.log("--------------------------------");
  console.log(` Port: ${PORT}`);
  console.log(` Host: ${HOST}`);
  console.log(" Provider: Tundra Labs");
  console.log(" Models API: /api/models");
  console.log(" Chat API: /api/chat");
  console.log(" Health: /api/health");
  console.log("--------------------------------");
});
