import * as cheerio from "cheerio";
import { getStore } from "@netlify/blobs";
import { QUERIES, EXCLUDE, GOOD_WORDS, BROAD, MAX_SEND_PER_RUN } from "./config.mjs";

const AREA = process.env.AREA || "all"; // ej: "aichi", "tokyo", "osaka"
const UA = "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TIME_BUDGET_MS = 22000; // las funciones programadas de Netlify cortan a los ~30 s

// Lee el precio de una publicación. Devuelve 0 (gratis), un número, o null (no visible).
export function leerPrecio($, boxEl, text) {
  // 1) Primero busca un texto que sea SOLO el precio ("15,000円", "無料")
  let precio;
  boxEl.find("*").each((_, el) => {
    if (precio !== undefined || $(el).children().length > 0) return;
    const t = $(el).text().replace(/\s+/g, " ").trim();
    if (/^(無料|0\s*円)$/.test(t)) precio = 0;
    else {
      const m = t.match(/^([\d,]+)\s*円$/);
      if (m) precio = parseInt(m[1].replace(/,/g, ""), 10);
    }
  });
  if (precio !== undefined) return precio;
  // 2) Plan B: todo el texto, sin confundir "10,000円" con "0円" ni "送料無料" con gratis
  const limpio = text.replace(/送料無料|送料込み?/g, "");
  if (/(^|[^\d,])0\s*円/.test(limpio) || /無料|あげます/.test(limpio)) return 0;
  const m = limpio.match(/([\d,]+)\s*円/);
  return m ? parseInt(m[1].replace(/,/g, ""), 10) : null;
}

// Saca las publicaciones de una página de listado de Jimoty
export function parseItems(html, meta) {
  const $ = cheerio.load(html);
  const items = new Map();
  $('a[href*="/article-"]').each((_, a) => {
    const href = $(a).attr("href") || "";
    const m = href.match(/article-([a-z0-9]+)/i);
    if (!m) return;
    const id = m[1];
    const link = href.startsWith("http") ? href : `https://jmty.jp${href}`;
    const title = $(a).text().replace(/\s+/g, " ").trim();
    const box = $(a).closest("li, article");
    const boxEl = box.length ? box : $(a).parent();
    const text = boxEl.text().replace(/\s+/g, " ");
    const price = leerPrecio($, boxEl, text);
    const img = boxEl.find("img").first();
    const image = img.attr("data-src") || img.attr("src") || null;

    const prev = items.get(id);
    if (!prev || title.length > prev.title.length) {
      items.set(id, { id, link, title: title || prev?.title || "(sin título)", price, image, ...meta });
    }
  });
  return [...items.values()];
}

async function getHtml(url) {
  const res = await fetch(url, {
    headers: { "User-Agent": UA, "Accept-Language": "ja,es;q=0.8" },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return res.text();
}

async function fetchList(q) {
  const url = `https://jmty.jp/${AREA}/sale?keyword=${encodeURIComponent(q.keyword)}`;
  return parseItems(await getHtml(url), { keyword: q.keyword, moto: !!q.moto, maxPrice: q.maxPrice });
}

// Modo "todo": publicaciones nuevas sin filtrar por palabra
async function fetchBroad({ section, page }) {
  const url = `https://jmty.jp/${AREA}/${section}${page > 1 ? `?page=${page}` : ""}`;
  return parseItems(await getHtml(url), { keyword: "todo", moto: false, maxPrice: BROAD.maxPrice, broad: true });
}

export function passes(item) {
  if (item.broad) {
    // en modo "todo" no se descarta por palabras: solo gratis o hasta el precio máximo
    return item.price != null && item.price <= item.maxPrice;
  }
  if (EXCLUDE.some((w) => item.title.includes(w))) return false;
  if (item.maxPrice != null && item.price != null && item.price > item.maxPrice) return false;
  return true;
}

async function telegram(text) {
  const { TELEGRAM_TOKEN, TELEGRAM_CHAT_ID } = process.env;
  const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: TELEGRAM_CHAT_ID, text }),
  });
  if (!res.ok) throw new Error(`Telegram ${res.status}: ${await res.text()}`);
}

export function format(i) {
  const precio = i.price === 0 ? "GRATIS 🎁" : i.price != null ? `${i.price.toLocaleString()} 円` : "precio no visible";
  let nota = "";
  if (i.moto) {
    nota = GOOD_WORDS.some((w) => i.title.includes(w))
      ? "\n✅ Dice que tiene llave/papeles"
      : "\n⚠️ Pregunta por llave y papeles";
  }
  return `🔔 ${i.title}\n💴 ${precio}  (${i.keyword})${nota}\n${i.link}`;
}

// opciones: dry = solo muestra lo encontrado; force = manda hasta 3 aunque ya estén vistos
export async function run({ dry = false, force = false } = {}) {
  const t0 = Date.now();
  const store = getStore("jimoty-seen");
  const stored = await store.get("ids", { type: "json" });
  const firstRun = !stored;
  const seen = new Set(stored || []);
  // La primera vez que se enciende el modo "todo" se guarda lo que ya hay en silencio
  // (si no, llegarían cientos de avisos de golpe).
  const silenciarTodo = BROAD.enabled && !firstRun && !(await store.get("broad-ready", { type: "json" }));

  const tareas = QUERIES.map((q) => () => fetchList(q));
  if (BROAD.enabled) {
    for (const section of BROAD.sections) {
      for (let page = 1; page <= BROAD.pages; page++) tareas.push(() => fetchBroad({ section, page }));
    }
  }

  const found = [];
  const errors = [];
  for (let i = 0; i < tareas.length; i += 3) {
    const results = await Promise.allSettled(tareas.slice(i, i + 3).map((f) => f()));
    results.forEach((r) => (r.status === "fulfilled" ? found.push(...r.value) : errors.push(String(r.reason))));
    await sleep(800);
  }

  // Si una publicación salió en una búsqueda por palabra y también en "todo", se queda la de la palabra
  const unique = new Map();
  found.forEach((x) => {
    const prev = unique.get(x.id);
    if (!prev || (prev.broad && !x.broad)) unique.set(x.id, x);
  });
  const all = [...unique.values()].filter(passes);

  if (dry) {
    return {
      total: all.length,
      gratis: all.filter((x) => x.price === 0).length,
      de_modo_todo: all.filter((x) => x.broad).length,
      errors,
      sample: all.slice(0, 10),
    };
  }

  if (silenciarTodo && !force) all.filter((x) => x.broad).forEach((x) => seen.add(x.id));
  const fresh = force ? all.slice(0, 3) : all.filter((x) => !seen.has(x.id));
  const enviados = new Set();

  // Primera vez: guarda todo en silencio para no recibir cientos de avisos
  if (!firstRun || force) {
    for (const item of fresh.slice(0, MAX_SEND_PER_RUN)) {
      if (Date.now() - t0 > TIME_BUDGET_MS) break;
      try {
        await telegram(format(item));
        enviados.add(item.id);
      } catch (e) {
        errors.push(String(e));
        break; // si Telegram falla, lo pendiente se reintenta en la próxima vuelta
      }
    }
  }

  // Solo se marca como visto lo que ya se avisó (y lo que ya estaba visto).
  // Lo que no alcanzó a enviarse sigue pendiente para la próxima vuelta.
  if (firstRun && !force) all.forEach((x) => seen.add(x.id));
  else {
    enviados.forEach((id) => seen.add(id));
    if (force) fresh.forEach((x) => seen.add(x.id));
  }
  await store.setJSON("ids", [...seen].slice(-6000));
  if (BROAD.enabled && (firstRun || silenciarTodo)) await store.setJSON("broad-ready", true);

  const pendientes = firstRun && !force ? 0 : fresh.filter((x) => !enviados.has(x.id)).length;
  return { total: all.length, nuevos: firstRun && !force ? 0 : fresh.length, enviados: enviados.size, pendientes, primeraVez: firstRun, errors };
}
