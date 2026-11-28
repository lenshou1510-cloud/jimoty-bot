import * as cheerio from "cheerio";
import { getStore } from "@netlify/blobs";
import { QUERIES, EXCLUDE, GOOD_WORDS, BROAD, MAX_SEND_PER_RUN, DEDUP_TITULO_DIAS } from "./config.mjs";

const AREA = process.env.AREA || "all"; // ej: "aichi", "tokyo", "osaka"
const UA = "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TIME_BUDGET_MS = 22000; // las funciones programadas de Netlify cortan a los ~30 s
const FETCH_BUDGET_MS = 12000; // tiempo máximo para buscar antes de pasar a enviar
const LOCK_MS = 4 * 60 * 1000; // si otra vuelta empezó hace menos de esto, se espera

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

// Clave para detectar la misma publicación subida otra vez (mismo título y precio)
export function claveTitulo(x) {
  const t = String(x.title || "").toLowerCase().replace(/[\s\u3000!！?？・、。,.\-~〜★☆※【】\[\]()（）「」]/g, "");
  return t.length >= 10 ? `${t}|${x.price}` : null;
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

  // Candado: si otra vuelta empezó hace pocos minutos, esta no corre (así no salen avisos dobles)
  if (!dry && !force) {
    const lock = await store.get("lock", { type: "json" });
    if (lock && Date.now() - lock < LOCK_MS) return { saltada: "hay otra vuelta en curso" };
    await store.setJSON("lock", Date.now());
  }
  try {
    return await vuelta({ dry, force, t0, store });
  } finally {
    if (!dry && !force) await store.setJSON("lock", 0);
  }
}

async function vuelta({ dry, force, t0, store }) {
  const stored = await store.get("ids", { type: "json" });
  const firstRun = !stored;
  const seen = new Set(stored || []);
  // La primera vez que se enciende el modo "todo" se guarda lo que ya hay en silencio
  // (si no, llegarían cientos de avisos de golpe).
  const silenciarTodo = BROAD.enabled && !firstRun && !(await store.get("broad-ready", { type: "json" }));

  // Títulos ya avisados (para no repetir la misma publicación que alguien sube otra vez)
  const titulos = (await store.get("titles", { type: "json" })) || {};
  const limite = DEDUP_TITULO_DIAS * 86400000;
  for (const k of Object.keys(titulos)) if (Date.now() - titulos[k] > limite) delete titulos[k];

  const tareas = QUERIES.map((q) => () => fetchList(q));
  if (BROAD.enabled) {
    for (const section of BROAD.sections) {
      for (let page = 1; page <= BROAD.pages; page++) tareas.push(() => fetchBroad({ section, page }));
    }
  }

  const found = [];
  const errors = [];
  for (let i = 0; i < tareas.length; i += 4) {
    if (Date.now() - t0 > FETCH_BUDGET_MS) { errors.push("se acabó el tiempo de búsqueda; el resto va en la próxima vuelta"); break; }
    const results = await Promise.allSettled(tareas.slice(i, i + 4).map((f) => f()));
    results.forEach((r) => (r.status === "fulfilled" ? found.push(...r.value) : errors.push(String(r.reason))));
    await sleep(300);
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

  const recordarTitulo = (x) => {
    const k = DEDUP_TITULO_DIAS > 0 ? claveTitulo(x) : null;
    if (k && !titulos[k]) titulos[k] = Date.now();
  };

  // Primera vez (o primera vez con el modo "todo"): se guarda lo que ya hay, en silencio
  if (firstRun && !force) all.forEach((x) => { seen.add(x.id); recordarTitulo(x); });
  else if (silenciarTodo && !force) all.filter((x) => x.broad).forEach((x) => { seen.add(x.id); recordarTitulo(x); });

  const fresh = force ? all.slice(0, 3) : all.filter((x) => !seen.has(x.id));
  const enviados = new Set();
  let repetidos = 0;

  if (!firstRun || force) {
    let intentos = 0;
    for (const item of fresh) {
      if (intentos >= MAX_SEND_PER_RUN || Date.now() - t0 > TIME_BUDGET_MS) break;
      const k = DEDUP_TITULO_DIAS > 0 ? claveTitulo(item) : null;
      if (k && titulos[k] && !force) { seen.add(item.id); repetidos++; continue; } // misma publicación subida otra vez
      try {
        await telegram(format(item));
      } catch (e) {
        errors.push(String(e));
        break; // si Telegram falla, lo pendiente se reintenta en la próxima vuelta
      }
      intentos++;
      enviados.add(item.id);
      seen.add(item.id);
      if (k) titulos[k] = Date.now();
      // Se guarda DE INMEDIATO lo ya enviado: si algo corta la función a la mitad, no se repite
      await store.setJSON("ids", [...seen].slice(-6000));
    }
  }

  if (force) fresh.forEach((x) => seen.add(x.id));
  await store.setJSON("ids", [...seen].slice(-6000));
  await store.setJSON("titles", titulos);
  if (BROAD.enabled && (firstRun || silenciarTodo)) await store.setJSON("broad-ready", true);

  const pendientes = firstRun && !force ? 0 : fresh.filter((x) => !seen.has(x.id)).length;
  return { total: all.length, nuevos: firstRun && !force ? 0 : fresh.length, enviados: enviados.size, repetidos, pendientes, primeraVez: firstRun, errors };
}
