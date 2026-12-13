// Transaction categories and the logic that picks one for a new record.
//
// Order of decision (first match wins):
//   1. explicit  — the note contains #<category>, e.g. "-120 lunch #อาหาร"
//   2. memory    — the user picked a category for this same note before
//                  (table CATEGORY_MEMORY, per user, written whenever the user
//                  sets or changes a category)
//   3. shared    — the same note is in the shared mapping for everyone
//                  (table CATEGORY_MAP, edited on the admin site; source
//                  'admin' or 'ai'), or the note starts with a 'prefix' row
//   4. keyword   — the note contains a known word, e.g. กาแฟ → drink
//   5. fallback  — other_expense / other_income
// A category must match the sign of the amount (expense < 0, income > 0);
// a remembered or explicit category of the wrong kind is ignored.

const { executeQuery } = require("./db");

// key: stored in EXPENSE.CATEGORY (VARCHAR2(30)); keys never change.
// aliases: words accepted after # (lower-case, besides key and label).
// keywords: what was bought/paid for — checked first.
// places: shops and places (7-11, hi-life, night market...) — only used when
//   no keyword matches, so "snacks from hi-life" is food, not household.
// Thai/Chinese words match anywhere in the note; Latin words must be whole
// words. When several match, the one written first wins (ties: longest).
const CATEGORIES = [
  // ---- expense
  { key: "food", kind: "expense", label: "อาหาร", icon: "🍚", aliases: ["food", "กิน", "ข้าว"],
    keywords: ["ข้าว", "อาหาร", "กับข้าว", "ก๋วยเตี๋ยว", "ก๋วยจั๊บ", "หมูกระทะ", "ชาบู", "สุกี้", "ส้มตำ", "ไก่", "หมู", "ผัด", "แกง", "ต้ม", "ขนม", "เบเกอรี่", "พิซซ่า", "เบอร์เกอร์", "บุฟเฟ่", "บุฟเฟ่ต์", "มื้อ", "อาหารเช้า", "อาหารกลางวัน", "อาหารเย็น", "ข้าวเช้า", "ข้าวเที่ยง", "ข้าวเย็น", "ปิ้งย่าง", "ซูชิ", "ราเมง", "ไอศกรีม", "ไอติม", "ขนมปัง", "เค้ก", "โดนัท", "ของหวาน", "ไข่", "กะเพรา", "หมาล่า", "ชาบู", "早餐", "午餐", "晚餐", "便當", "小籠包", "麵", "飯",
      "lunch", "dinner", "breakfast", "beakfast", "brunch", "food", "foods", "meal", "snack", "snacks", "rice", "noodle", "noodles", "pizza", "burger", "kfc", "mcdonald", "sushi", "ramen", "bbq", "barbeq", "bar b q", "buffet", "lineman", "foodpanda", "grabfood", "robinhood", "mk",
      "bakery", "bekery", "bread", "breads", "bun", "buns", "toast", "sandwich", "cake", "cakes", "cookie", "cookies", "donut", "donuts", "waffle", "pancake", "pancakes", "tart", "egg tart", "pudding", "tiramisu", "dessert", "desserts", "ice cream", "icecream", "shaved ice", "snow ice", "chocolate", "candy", "cracker", "crackers", "doritos", "cheetos", "chetos", "pringles", "mentos", "nuggets", "dorayaki", "yogurt", "yogert", "egg", "eggs",
      "hotpot", "hot pot", "shabu", "steak", "pork", "pork chop", "beef", "chicken", "fried chicken", "cuttlefish", "seafood", "curry", "poke", "xiao long bao", "tang bao", "dumpling", "dumplings", "krapow", "kra pao", "pad thai", "mala", "bagel", "lays", "bao", "onigiri", "ricola", "corndog", "corn dog", "hotdog", "hot dog", "pasta", "pie", "doughnut", "doughnuts", "fried banana", "sweet potato", "taro", "taro ball", "donburi", "don buri", "twix", "twixs", "mcdonal", "mcdonalds", "luncj", "lunch box", "onikiri", "soup", "wonton", "side dish", "macaron", "jelly", "crepe", "crape", "breaks fast", "fried snacks", "afternoon break", "pre workout", "preworkout", "post workout", "postworkout",
      "bingsu", "shave ice", "ice shave", "hongtou bing", "croissant", "sandwiches", "waffles", "waffet", "sukiyaki", "tangyuan", "biscoff", "oreo wafer", "nutella", "biscuit", "biscuits", "pringle", "popcorn", "guava", "pastry", "pasty", "yamasaki", "yamazaki", "donkki", "fam ice", "haidilao", "instant noodles", "instant noddles", "noddles", "lunches", "breakfasr", "dinne", "刨冰", "湯圓", "紅豆湯", "豆沙", "餛飩", "菠蘿包", "巧克力", "snowbro"],
    places: ["night market", "canteen", "restaurant", "food court", "fish market", "ตลาดนัด", "夜市", "raohe"] },
  { key: "drink", kind: "expense", label: "เครื่องดื่ม/กาแฟ", icon: "☕", aliases: ["drink", "กาแฟ", "เครื่องดื่ม", "coffee"],
    keywords: ["กาแฟ", "ชา", "ชานม", "ชาไข่มุก", "ชาไทย", "น้ำ", "นม", "โกโก้", "เบียร์", "เหล้า", "ไวน์", "สมูทตี้", "น้ำปั่น", "โค้ก", "奶茶", "豆漿", "咖啡", "茶",
      "coffee", "cafe", "café", "latte", "americano", "espresso", "cappuccino", "mocha", "arabica", "tea", "milk tea", "cha thai", "matcha", "milk", "soymilk", "boba", "drink", "drinks", "beer", "wine", "alcohol", "starbucks", "starbuck", "amazon", "cafe amazon", "louisa", "smoothie", "smoothies", "juice", "frappe", "water", "coke", "coke zero", "pepsi", "sprite", "soda", "ovaltine", "sidra", "soy milk", "soy milks", "cocoa", "black tea", "oolong", "coffe", "milktea", "chagee", "chunshui tang", "comebuy", "可樂", "一瓶水", "礦泉水", "guava drink", "guava juice", "50lan", "50嵐", "guiji", "可可"] },
  { key: "transport", kind: "expense", label: "เดินทาง", icon: "🚗", aliases: ["transport", "travel", "เดินทาง", "รถ"],
    keywords: ["รถ", "แท็กซี่", "วิน", "มอไซค์", "รถไฟ", "รถเมล์", "เรือ", "ทางด่วน", "น้ำมัน", "เติมน้ำมัน", "ค่าน้ำมัน", "ยาง", "ยางรถ", "ปะยาง", "เปลี่ยนยาง", "ชาร์จรถ", "ที่จอดรถ", "จอดรถ", "ค่าทาง", "ตั๋ว", "เครื่องบิน", "บีทีเอส", "เอ็มอาร์ที", "悠遊卡",
      "grab", "bolt", "taxi", "uber", "bts", "mrt", "arl", "bus", "train", "ferry", "toll", "gas", "fuel", "petrol", "parking", "flight", "airasia", "ticket", "muvmi", "youbike",
      "easy card", "easycard", "student card", "rabbit card", "hsr", "hrs to", "fare", "boat bike", "wulai cart", "coin locker", "car park"],
    places: ["top up", "topup"] },
  { key: "shopping", kind: "expense", label: "ช้อปปิ้ง", icon: "🛍️", aliases: ["shopping", "shop", "ช้อป", "ช้อปปิ้ง"],
    keywords: ["เสื้อ", "กางเกง", "รองเท้า", "กระเป๋า", "ช้อป", "ของขวัญ", "เครื่องสำอาง", "หูฟัง", "มือถือ", "โทรศัพท์",
      "shopee", "lazada", "amazon.com", "uniqlo", "h&m", "zara", "shirt", "shoes", "bag", "gift", "clothes", "jacket", "jackets", "shopping", "shoping", "airpods", "hair dryer", "skin care", "skincare", "nivea", "nivia", "lotion", "decathlon", "present", "souvenir", "graduation gown", "shorts", "pants", "shirts", "long sleeves", "ear rings", "earrings", "shopp", "nevia", "aloe vera", "eyebrow", "eyebrow pencil", "delivery fee", "delivery box", "parcel", "parcels", "shipping", "badminton shoes", "kuang nan", "kuangnan"],
    places: ["ikea", "central", "robinson", "outlet", "mall"] },
  { key: "housing", kind: "expense", label: "ที่พัก/ค่าน้ำไฟ", icon: "🏠", aliases: ["housing", "bills", "ที่พัก", "บ้าน", "ค่าห้อง"],
    keywords: ["ค่าห้อง", "ค่าเช่า", "เช่าห้อง", "ค่าบ้าน", "ผ่อนบ้าน", "คอนโด", "ค่าน้ำ", "ค่าไฟ", "ค่าเน็ต", "อินเทอร์เน็ต", "เน็ตบ้าน", "ค่าโทรศัพท์", "ค่าส่วนกลาง", "ค่าโทร", "เติมเงิน", "เติมเงินมือถือ", "เติมเงินโทรศัพท์",
      "rent", "electric", "electricity", "water bill", "internet", "wifi", "ais", "true", "dtac", "3bb", "condo", "mortgage", "utility", "utilities", "dorm", "dormitory", "ac fee", "air con", "aircon", "mattress", "sim card", "chunghwa", "chunghua", "telecom", "monthly fee", "telephone bill", "phone bill", "ture", "chung hua", "chunghwa telecom"] },
  { key: "health", kind: "expense", label: "สุขภาพ", icon: "💊", aliases: ["health", "สุขภาพ", "หมอ"],
    keywords: ["ยา", "หมอ", "โรงพยาบาล", "คลินิก", "ทำฟัน", "หมอฟัน", "ตรวจสุขภาพ", "ฟิตเนส", "ยิม", "นวด", "วิตามิน", "ตัดผม",
      "hospital", "clinic", "doctor", "dentist", "medicine", "medical", "nhi", "pharmacy", "gym", "fitness", "massage", "vitamin", "boots", "watsons", "bandage", "protein", "swimming", "barber", "haircut", "hair cut", "dental", "dental cleaning", "ponstan", "mask", "masks", "tester kit", "test kit"] },
  { key: "entertainment", kind: "expense", label: "บันเทิง", icon: "🎬", aliases: ["entertainment", "fun", "บันเทิง"],
    keywords: ["หนัง", "ดูหนัง", "คอนเสิร์ต", "เกม", "เกมส์", "เติมเงินเกม", "เที่ยว", "ปาร์ตี้", "คาราโอเกะ", "สมาชิก", "หวย", "ลอตเตอรี่",
      "movie", "cinema", "netflix", "spotify", "youtube", "disney", "game", "steam", "concert", "party", "karaoke", "major", "sf cinema", "trip", "hotel", "agoda", "booking", "night club", "nightclub", "museum", "club", "pub", "lottery", "entrance fee", "ticket to", "movies", "badminton", "tennis", "tennis court", "racket", "e7play", "eplay", "zoo", "gondola", "park", "livebox"] },
  { key: "education", kind: "expense", label: "การศึกษา", icon: "📚", aliases: ["education", "study", "การศึกษา", "เรียน"],
    keywords: ["หนังสือ", "เรียน", "คอร์ส", "ค่าเทอม", "ติว", "สอบ", "เครื่องเขียน", "ปริ้น", "พิมพ์งาน", "ยางลบ",
      "book", "course", "tuition", "class", "udemy", "coursera", "exam", "stationery", "printing", "print", "printed", "turnitin", "midterm", "registration"] },
  { key: "household", kind: "expense", label: "ของใช้ในบ้าน", icon: "🧴", aliases: ["household", "ของใช้", "grocery"],
    keywords: ["ของใช้", "สบู่", "แชมพู", "ยาสีฟัน", "ผงซักฟอก", "ทิชชู่", "กระดาษชำระ", "ซักผ้า", "น้ำยาปรับผ้านุ่ม", "ร่ม", "น้ำมันพืช", "น้ำมันหอย", "น้ำตาล", "ค่าน้ำตาล",
      "grocery", "groceries", "laundry", "landry", "tissue", "tissues", "detergent", "softener", "shampoo", "soap", "toothpaste", "washing", "umbrella", "pillow", "desiccant", "shower cream", "clipper", "stuff", "stuffs", "dry clothes", "luandry", "ethanol", "wet wipe", "wet wipes"],
    places: ["ร้านสะดวกซื้อ", "ซุปเปอร์", "ตลาด", "全聯", "全联", "萊爾富", "全家",
      "7-11", "7-eleven", "seven", "711", "lotus", "big c", "bigc", "tops", "makro", "family mart", "familymart", "familiymart", "lawson", "villa", "gourmet", "supermarket",
      "hi-life", "hilife", "hi life", "ok mart", "poya", "px mart", "pxmart", "px store", "carrefour", "carefour", "costco", "watsons"] },
  { key: "insurance", kind: "expense", label: "ประกัน", icon: "🛡️", aliases: ["insurance", "ประกัน"],
    keywords: ["ประกัน", "ประกันชีวิต", "ประกันสุขภาพ", "ประกันรถ", "ประกันภัย", "ประกันสังคม", "เบี้ยประกัน", "พ.ร.บ.", "พรบ", "保險",
      "insurance", "aia", "fwd", "allianz", "axa", "prudential"] },
  { key: "other_expense", kind: "expense", label: "รายจ่ายอื่นๆ", icon: "📦", aliases: ["other", "อื่นๆ", "อื่น"], keywords: [] },

  // ---- income
  { key: "salary", kind: "income", label: "เงินเดือน", icon: "💼", aliases: ["salary", "เงินเดือน"],
    keywords: ["เงินเดือน", "ค่าจ้าง", "โบนัส", "salary", "payroll", "bonus", "wage", "stipend", "stipends", "scholarship"] },
  { key: "side_income", kind: "income", label: "รายได้เสริม", icon: "💡", aliases: ["side", "freelance", "รายได้เสริม"],
    keywords: ["ฟรีแลนซ์", "งานเสริม", "ขายของ", "ค่าคอม", "ปันผล", "ดอกเบี้ย", "เงินคืน", "คืนเงิน", "ขาย", "ถูกหวย", "รางวัล",
      "freelance", "commission", "dividend", "interest", "refund", "cashback", "sale", "sold", "side", "profit", "prize", "lottery", "subsidy"] },
  { key: "other_income", kind: "income", label: "รายรับอื่นๆ", icon: "💰", aliases: ["other", "อื่นๆ", "อื่น"], keywords: [] },
];

const BY_KEY = new Map(CATEGORIES.map((c) => [c.key, c]));
// AI rows added automatically (updated_by 'auto') below this are only
// suggestions waiting for an admin; they are not used.
const AI_MIN_CONFIDENCE = 0.7;
// A user who changed the category the AI gave puts the row back to waiting
// (updated_by 'disputed', see disputeAi) — also not used until an admin
// confirms it.
const isPending = (source, updatedBy, confidence) =>
  source === "ai" &&
  (updatedBy === "disputed" || (updatedBy === "auto" && !(Number(confidence) >= AI_MIN_CONFIDENCE)));

const kindOf = (amount) => (amount > 0 ? "income" : "expense");
const fallbackFor = (amount) => (amount > 0 ? "other_income" : "other_expense");

// Note as remembered in CATEGORY_MEMORY: lower-case, single spaces, no #tags.
function noteKey(note) {
  return String(note || "")
    .replace(/#\S+/g, " ")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}

// The same normalisation as noteKey(), in SQL, for matching EXPENSE.NOTE
// against CATEGORY_MEMORY.NOTE_KEY.
const NOTE_KEY_SQL =
  "SUBSTR(TRIM(REGEXP_REPLACE(REGEXP_REPLACE(LOWER(note), '#[^[:space:]]+', ' '), '[[:space:]]+', ' ')), 1, 200)";

function isValidFor(key, amount) {
  const c = BY_KEY.get(key);
  return !!c && c.kind === kindOf(amount);
}

// "#อาหาร" / "#food" / "#Food" → category key of the right kind, or null.
function resolveTag(tag, amount) {
  const t = String(tag || "").replace(/^#/, "").toLowerCase().trim();
  if (!t) return null;
  const kind = kindOf(amount);
  for (const c of CATEGORIES) {
    if (c.kind !== kind) continue;
    if (c.key === t || c.label.toLowerCase() === t || c.aliases.includes(t)) return c.key;
  }
  return null;
}

// Split "lunch #อาหาร" into { note: "lunch", tagCategory: "food" }. Unknown
// tags stay in the note untouched.
function extractTag(note, amount) {
  let tagCategory = null;
  const cleaned = String(note || "").replace(/(^|\s)#(\S+)/g, (m, sp, tag) => {
    const key = resolveTag(tag, amount);
    if (key && !tagCategory) {
      tagCategory = key;
      return sp;
    }
    return m;
  });
  let rest = cleaned.replace(/\s+/g, " ").trim();
  // Only a tag ("-120 #food"): the category's name is the note
  if (!rest && tagCategory) rest = BY_KEY.get(tagCategory).label;
  return { note: rest, tagCategory };
}

// Thai has no spaces between words, so Thai keywords match anywhere in the
// note; Latin keywords must be whole words ("tea" must not match "steak").
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// test(text) returns the position of the word in the note, or -1.
const toMatcher = (k) => {
  const w = k.trim();
  const latin = /^[\x20-\x7e]+$/.test(w);
  const re = latin ? new RegExp(`(^|[^a-z0-9])(${escapeRe(w)})($|[^a-z0-9])`) : null;
  return {
    word: w,
    len: w.length,
    test: re
      ? (t) => { const m = re.exec(t); return m ? m.index + m[1].length : -1; }
      : (t) => thaiIndex(t, w),
  };
};
// A Thai keyword must not start or end in the middle of a syllable: "นม" is
// not in "เงินมือ" (a vowel mark follows), "ชา" is not in "ชาร์จ" (the next
// letter is silent), "ยา" is not in "เยาว์" (a leading vowel comes before).
const THAI_MARK = /[\u0e31\u0e34-\u0e3a\u0e47-\u0e4e]/;
const THAI_LEAD = /[\u0e40-\u0e44]/;
function thaiIndex(t, w) {
  for (let i = t.indexOf(w); i >= 0; i = t.indexOf(w, i + 1)) {
    const after = t[i + w.length] || "", after2 = t[i + w.length + 1] || "";
    if (THAI_MARK.test(after) || after2 === "\u0e4c") continue;
    if (i > 0 && THAI_LEAD.test(t[i - 1])) continue;
    return i;
  }
  return -1;
}
const MATCHERS = CATEGORIES.map((c) => ({
  key: c.key,
  kind: c.kind,
  words: c.keywords.map(toMatcher),
  places: (c.places || []).map(toMatcher),
}));

// The word that starts first in the note wins (people usually write what they
// bought first: "taxi to dorm after night party" → transport); at the same
// position the longer word wins ("ค่าน้ำ" beats "น้ำ", "coke zero" beats "coke").
function bestMatch(text, kind, field) {
  let best = null;
  for (const m of MATCHERS) {
    if (m.kind !== kind) continue;
    for (const w of m[field]) {
      const pos = w.test(text);
      if (pos < 0) continue;
      if (!best || pos < best.pos || (pos === best.pos && w.len > best.len)) best = { key: m.key, pos, len: w.len, word: w.word };
    }
  }
  return best;
}

// What was bought decides; places (shops) are only a fallback.
// Returns { key, word, field } (the keyword that matched) or null.
function keywordMatch(note, amount) {
  const text = noteKey(note);
  const kind = kindOf(amount);
  for (const field of ["words", "places"]) {
    const m = bestMatch(text, kind, field);
    if (m) return { key: m.key, word: m.word, field };
  }
  return null;
}
const byKeyword = (note, amount) => keywordMatch(note, amount)?.key || null;

async function fromMemory(connection, uname, note, amount) {
  const key = noteKey(note);
  if (!key) return null;
  const r = await executeQuery(
    connection,
    "SELECT category FROM category_memory WHERE uname = :uname AND note_key = :note_key",
    { uname, note_key: key }
  );
  const cat = r.rows[0] && r.rows[0][0];
  return cat && isValidFor(cat, amount) ? cat : null;
}

// Shared mapping (same for every user). An exact row (whole note) wins;
// otherwise the longest 'prefix' row the note starts with (Latin prefixes only
// at a word boundary: "tea" matches "tea time", not "teapot"; Thai has no
// spaces, so a Thai prefix matches anywhere it starts the note).
// Returns { category, source, pending, confidence, match, prefix } or null.
// A pending row (automatic AI answer with low confidence) must not be used;
// it is still returned (when nothing usable matched) so explain() can show it.
const WORD_CHAR = /[a-z0-9]/;
function prefixFits(key, prefix) {
  if (!key.startsWith(prefix) || key.length === prefix.length) return false;
  return !(WORD_CHAR.test(prefix[prefix.length - 1]) && WORD_CHAR.test(key[prefix.length]));
}
async function sharedRow(connection, note, amount) {
  const key = noteKey(note);
  if (!key) return null;
  const kind = kindOf(amount);
  let r;
  try {
    r = await executeQuery(
      connection,
      "SELECT category, source, updated_by, confidence FROM category_map WHERE note_key = :note_key AND kind = :kind",
      { note_key: key, kind }
    );
  } catch (e) {
    // Table not created yet (migration 002 not applied): skip this step
    // rather than fail the whole add.
    if (e && e.errorNum === 942) return null;
    throw e;
  }
  const row = r.rows[0];
  const exact = row && isValidFor(row[0], amount)
    ? { category: row[0], source: row[1], pending: isPending(row[1], row[2], row[3]), confidence: row[3], match: "exact", prefix: null }
    : null;
  if (exact && !exact.pending) return exact;

  let p;
  try {
    p = await executeQuery(
      connection,
      `SELECT note_key, category, source, updated_by, confidence FROM category_map
        WHERE kind = :kind AND match_mode = 'prefix'
          AND LENGTH(note_key) < LENGTH(:note_key)
          AND SUBSTR(:note_key, 1, LENGTH(note_key)) = note_key
        ORDER BY LENGTH(note_key) DESC`,
      { note_key: key, kind }
    );
  } catch (e) {
    if (e && e.errorNum === 904) return exact; // migration 008 not applied yet
    throw e;
  }
  for (const [prefix, category, source, updatedBy, confidence] of p.rows) {
    if (!prefixFits(key, prefix) || !isValidFor(category, amount) || isPending(source, updatedBy, confidence)) continue;
    return { category, source, pending: false, confidence, match: "prefix", prefix };
  }
  return exact;
}
const fromShared = async (connection, note, amount) => {
  const row = await sharedRow(connection, note, amount);
  return row && !row.pending ? row.category : null;
};

// Decide the category of a record. Returns { category, source, note } where
// note is the text to store (with a recognised #tag removed).
async function categorize(connection, uname, rawNote, amount) {
  const { note, tagCategory } = extractTag(rawNote, amount);
  if (tagCategory) {
    await remember(connection, uname, note, tagCategory);
    return { category: tagCategory, source: "explicit", note };
  }
  const remembered = await fromMemory(connection, uname, note, amount);
  if (remembered) return { category: remembered, source: "memory", note };
  const shared = await fromShared(connection, note, amount);
  if (shared) return { category: shared, source: "shared", note };
  const keyword = byKeyword(note, amount);
  if (keyword) return { category: keyword, source: "keyword", note };
  return { category: fallbackFor(amount), source: "fallback", note };
}

// Same decision as categorize(), but read-only and showing every step, for
// the admin "try a note" tool. uname may be null (skip the memory step).
// Every step is evaluated even after one has matched, so the admin can see
// what would happen if an earlier step were removed.
async function explain(connection, uname, rawNote, amount) {
  const { note, tagCategory } = extractTag(rawNote, amount);
  const steps = [];
  steps.push({ step: "explicit", category: tagCategory || null });
  steps.push(uname
    ? { step: "memory", category: await fromMemory(connection, uname, note, amount) }
    : { step: "memory", category: null, skipped: true });
  const shared = await sharedRow(connection, note, amount);
  if (shared && shared.pending) {
    steps.push({ step: "shared", category: null, source: "ai", pending: { category: shared.category, confidence: shared.confidence } });
  } else {
    steps.push({ step: "shared", category: shared ? shared.category : null, source: shared ? shared.source : null, match: shared ? shared.match : null, prefix: shared ? shared.prefix : null });
  }
  const kw = keywordMatch(note, amount);
  steps.push({ step: "keyword", category: kw ? kw.key : null, word: kw ? kw.word : null, field: kw ? kw.field : null });
  steps.push({ step: "fallback", category: fallbackFor(amount) });
  const chosen = steps.find((s) => s.category);
  for (const s of steps) s.used = s === chosen;
  return { note, note_key: noteKey(note), kind: kindOf(amount), category: chosen.category, source: chosen.step, steps };
}

// Remember the user's choice for this note. Choosing "other" forgets what
// was remembered instead, so the note goes back to keyword guessing (an
// "other" memory would otherwise override keywords forever).
async function remember(connection, uname, note, category) {
  const key = noteKey(note);
  if (!key) return;
  if (category === "other_expense" || category === "other_income") {
    await executeQuery(
      connection,
      "DELETE FROM category_memory WHERE uname = :uname AND note_key = :note_key",
      { uname, note_key: key }
    );
    return;
  }
  await executeQuery(
    connection,
    `MERGE INTO category_memory m
     USING (SELECT :uname AS uname, :note_key AS note_key FROM dual) s
        ON (m.uname = s.uname AND m.note_key = s.note_key)
      WHEN MATCHED THEN UPDATE SET m.category = :category, m.updated_at = SYSDATE
      WHEN NOT MATCHED THEN INSERT (uname, note_key, category, updated_at)
           VALUES (s.uname, s.note_key, :category, SYSDATE)`,
    { uname, note_key: key, category }
  );
}

// A user changed a category by hand (record, or their remembered note) to
// `category`. If the shared table has an automatic AI answer for this note
// that says something else, the AI was probably wrong: stop using the row
// for everyone (updated_by 'disputed' = pending) until an admin confirms or
// changes it. Admin/history rows and rows an admin saved are never touched.
// Returns true if a row was put back to waiting.
async function disputeAi(connection, note, category) {
  const key = noteKey(note);
  const kind = BY_KEY.get(category) && BY_KEY.get(category).kind;
  if (!key || !kind) return false;
  try {
    const r = await executeQuery(
      connection,
      `UPDATE category_map SET updated_by = 'disputed', updated_at = SYSDATE
        WHERE note_key = :note_key AND kind = :kind AND source = 'ai'
          AND updated_by = 'auto' AND category <> :category`,
      { note_key: key, kind, category }
    );
    return r.rowsAffected > 0;
  } catch (e) {
    if (e && e.errorNum === 942) return false; // no shared table yet
    throw e;
  }
}

// After a record is deleted: forget the note's category if no other record
// of this user still has the same note. Returns true if something was forgotten.
async function forgetIfUnused(connection, uname, note) {
  const key = noteKey(note);
  if (!key) return false;
  const still = await executeQuery(
    connection,
    `SELECT 1 FROM expense WHERE uname = :uname AND ${NOTE_KEY_SQL} = :note_key FETCH FIRST 1 ROWS ONLY`,
    { uname, note_key: key }
  );
  if (still.rows.length) return false;
  const r = await executeQuery(
    connection,
    "DELETE FROM category_memory WHERE uname = :uname AND note_key = :note_key",
    { uname, note_key: key }
  );
  return r.rowsAffected > 0;
}

// What the API returns for a category key (null-safe for old records).
function describe(key, amount) {
  const c = BY_KEY.get(key) || BY_KEY.get(fallbackFor(amount));
  return { key: c.key, label: c.label, icon: c.icon, kind: c.kind, assigned: !!key };
}

// Full list for the admin site: every #tag word, keyword and place.
function adminList() {
  return CATEGORIES.map(({ key, kind, label, icon, aliases, keywords, places }) => ({
    key, kind, label, icon,
    tags: [...new Set([key, label.toLowerCase(), ...aliases])],
    keywords: [...new Set(keywords)],
    places: [...new Set(places || [])],
  }));
}

// Public list for the web app (no keywords).
function publicList() {
  return CATEGORIES.map(({ key, kind, label, icon }) => ({ key, kind, label, icon }));
}

module.exports = {
  AI_MIN_CONFIDENCE,
  disputeAi,
  isPending,
  adminList,
  explain,
  kindOf,
  NOTE_KEY_SQL,
  forgetIfUnused,
  CATEGORIES,
  categorize,
  remember,
  describe,
  publicList,
  isValidFor,
  noteKey,
  prefixFits,
  byKeyword,
  extractTag,
  fallbackFor,
};
