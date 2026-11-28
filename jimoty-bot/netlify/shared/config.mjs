// ====== EDITA AQUÍ ======

// maxPrice en yenes (null = sin límite). moto: true = marca si falta llave/papeles
export const QUERIES = [
  // Motos
  { keyword: "バイク 無料", maxPrice: 30000, moto: true },
  { keyword: "原付", maxPrice: 30000, moto: true },
  { keyword: "不動車", maxPrice: 20000, moto: true },
  // Maquinaria
  { keyword: "トラクター", maxPrice: 100000 },
  { keyword: "ユンボ", maxPrice: 150000 },
  { keyword: "ミニショベル", maxPrice: 150000 },
  { keyword: "耕運機", maxPrice: 20000 },
  { keyword: "フォークリフト", maxPrice: 100000 },
  { keyword: "発電機", maxPrice: 10000 },
  { keyword: "草刈機", maxPrice: 10000 },
  { keyword: "農機具 無料", maxPrice: null },
  { keyword: "工具 無料", maxPrice: null },
];

// Si el título tiene alguna de estas palabras, se descarta
export const EXCLUDE = [
  "鍵なし", "鍵無し", "鍵紛失", "キーなし",
  "書類なし", "書類無し", "書類紛失", "車検証なし", "標識なし",
  "部品取り", "パーツ取り", "ジャンク",
];

// Palabras que indican que SÍ hay llave/papeles
export const GOOD_WORDS = ["鍵あり", "鍵付", "キーあり", "書類あり", "車検証あり", "標識あり"];

// ====== MODO "TODO" ======
// Además de las búsquedas de arriba, el bot revisa TODAS las publicaciones nuevas de Jimoty
// y avisa de las que sean GRATIS o cuesten hasta "maxPrice" yenes (20000 = 20 mil yenes).
export const BROAD = {
  enabled: true,          // false = apaga este modo
  maxPrice: 20000,        // precio máximo en yenes (gratis siempre entra)
  pages: 3,               // cuántas páginas de publicaciones nuevas revisar en cada vuelta
  sections: ["sale"],     // "sale" = Jimoty "売ります・あげます". Puedes agregar "car" (autos)
};

// Máximo de avisos a Telegram por vuelta (lo que sobre se manda en la siguiente vuelta, no se pierde)
export const MAX_SEND_PER_RUN = 30;

// Si alguien sube otra vez la misma publicación (mismo título y precio), no se vuelve a avisar
// durante estos días. Pon 0 para apagar esto.
export const DEDUP_TITULO_DIAS = 3;
