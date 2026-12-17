/* =========================================================
   ASCA RAG API - CLOUDFLARE WORKER (VERSI DEPLOYMENT LIVE)
   =========================================================
   STACK:
   - Cloudflare Workers AI (@cf/baai/bge-m3, embedding 1024 dimensi)
   - Supabase PostgreSQL / REST RPC (match_academic_chunks_bge_m3)
   - LLM: Gemini (primary) + Groq openai/gpt-oss-20b (failover)
   - Telegram Bot Webhook + Logging ke tabel telegram_chat_logs

   =========================================================
   PETA BARIS / DAFTAR ISI CODINGAN (PANDUAN BEDAH KODE SIDANG)
   =========================================================
   - Baris   41 –   71 | BAGIAN 1  : Konstanta Global (Allowed Institutions, Intent & Category Labels)
   - Baris   72 –  211 | BAGIAN 2  : Deteksi Kampus Natural Language (CAMPUS_ALIASES, identifyCampus, identifyCampuses)
   - Baris  212 –  294 | BAGIAN 3  : Normalisasi Nama & Kode Institusi (normalizeInstitution, resolveInstitutionCode)
   - Baris  295 –  431 | BAGIAN 4  : Normalisasi Teks & Bahasa Santai/Slang (normalizeText, normalizeIntentText, normalizeUserColloquialQuery)
   - Baris  432 –  611 | BAGIAN 5  : Intent Classifier Rule-Based 6 Kategori (INTENT_PATTERNS, isHistoricalDateQuestion, classifyIntent)
   - Baris  612 – 1189 | BAGIAN 6  : Category Classifier & Query Expansion (classifyCategory, deteksi direktori/kelulusan/matkul, expandAcademicRetrievalQuery, getRetrievalMatchCount)
   - Baris 1190 – 1234 | BAGIAN 7  : Validasi Hasil Klasifikasi (validateClassification)
   - Baris 1235 – 1418 | BAGIAN 8  : Intent Retrieval Terms & Scoring (INTENT_RETRIEVAL_TERMS, calculateIntentScore)
   - Baris 1419 – 2292 | BAGIAN 8B : Retrieval Relevance & Reranking (calculateCalendarRelevanceScore, ekstraksi entitas akademik, calculateStructuredRelevanceScore, rerankRetrievalMatches)
   - Baris 2293 – 2317 | BAGIAN 9  : Safe JSON Helper (safeJson)
   - Baris 2318 – 2601 | BAGIAN 10 : Supabase Logging & Format Sumber (saveChatLog, extractAnswerStatus, formatSourceList)
   - Baris 2602 – 2777 | BAGIAN 10C: Telegram Presentation Helpers (formatTelegramHTML, splitTelegramMessage)
   - Baris 2778 – 3154 | BAGIAN 10D: Katalog PDF, Log Fallback, Klarifikasi Kampus & Panduan KRS (TELEGRAM_PDF_CATALOG, isPdfDownloadRequest, saveChatLogWithFallback, needsInstitutionClarification, fetchKrsGuideChunks)
   - Baris 3155 – 3567 | BAGIAN 10E: Shared Retrieval Pipeline (fetchAcademicChunksByFilter, fetchSupplementaryAcademicChunks, retrieveAcademicMatches)
   - Baris 3568 – 4428 | BAGIAN 11 : Fungsi Utama RAG — generateASCAAnswer (Context + 45 Aturan Prompt, Gemini/Groq Failover, Sumber Terverifikasi)
   - Baris 4429 – 6054 | BAGIAN 12 : Cloudflare Worker Entrypoint & Routing Endpoint:
       * Baris 4454 – 5340 | Endpoint 12A: POST /telegram-webhook (Webhook Telegram, /start, kirim PDF, RAG, auto-split, log DB)
       * Baris 5341 – 5363 | Endpoint 12B: GET  / (Health Check)
       * Baris 5364 – 5387 | Middleware  : API Key Authentication (x-api-key)
       * Baris 5388 – 5456 | Endpoint 12C: GET  /test-supabase
       * Baris 5457 – 5520 | Endpoint 12D: GET  /test-embedding (BGE-M3 1024d)
       * Baris 5521 – 5650 | Endpoint 12E: POST /test-classification (+ placeholder /migrate-embedding-test)
       * Baris 5651 – 5815 | Endpoint 12F: POST /test-retrieval
       * Baris 5816 – 5886 | Endpoint 12G: POST /ask
       * Baris 5887 – 6054 | Endpoint 12H: POST /admin/rechunk (+ 404 fallback)
   ========================================================= */


/* =========================================================
   BAGIAN 1: CONSTANTS (KONSTANTA GLOBAL)
   Fungsi: Menyimpan daftar nilai resmi yang diperbolehkan untuk
   kode institusi, label Intent (6 kategori + uncategorized),
   dan label kategori dokumen Knowledge Base.
========================================================= */

const ALLOWED_INSTITUTIONS = [
    "UMB",
    "UNJ",
    "TRISAKTI"
];

const INTENT_LABELS = [
    "definition",
    "procedure",
    "requirements",
    "schedule",
    "consequence",
    "general",
    "uncategorized"
];

const CATEGORY_LABELS = [
    "PANDUAN AKADEMIK",
    "KALENDER AKADEMIK",
    "PANDUAN KRS",
    "general"
];


/* =========================================================
   BAGIAN 2: CAMPUS / INSTITUTION DETECTION (DETEKSI KAMPUS)
   Fungsi: Mengenali nama kampus (UMB, UNJ, TRISAKTI) langsung
   dari kalimat natural language pengguna menggunakan daftar
   alias dan regex batas kata (word boundary).
========================================================= */

// Kamus alias/variasi penulisan nama tiap kampus
const CAMPUS_ALIASES = {
    UMB: [
        "UMB",
        "Universitas Mercu Buana",
        "Mercu Buana",
        "umb",
        "mercu",
        "mercubuana",
        "universitas mercu buana",
        "universitas mercubuana"
    ],

    UNJ: [
        "UNJ",
        "Universitas Negeri Jakarta",
        "Negeri Jakarta",
        "unj",
        "universitas negeri jakarta",
        "negeri jakarta"
    ],

    TRISAKTI: [
        "TRISAKTI",
        "Universitas Trisakti",
        "trisakti",
        "Trisakti",
        "usakti",
        "universitas trisakti"
    ]
};


/*
 * Fungsi: identifyCampus(query)
 * Kegunaan: Mendeteksi satu institusi dari pertanyaan user.
 * Output:
 *   - "UMB" / "UNJ" / "TRISAKTI" jika tepat 1 kampus terdeteksi
 *   - "unknown" jika tidak ada kampus disebut
 *   - "multiple" jika lebih dari 1 kampus disebut sekaligus
 */
function identifyCampus(query) {

    if (
        typeof query !== "string" ||
        !query.trim()
    ) {
        return "unknown";
    }

    const text = query.toLowerCase();

    const detectedCampuses = [];

    for (const [campus, aliases] of Object.entries(
        CAMPUS_ALIASES
    )) {

        for (const alias of aliases) {

            const escapedAlias = alias
                .toLowerCase()
                .replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

            const pattern =
                new RegExp(
                    `(?<!\\w)${escapedAlias}(?!\\w)|(?<!\\w)${escapedAlias}(?=\\d{1,2}:\\d{2}(?!\\d))`
                );

            if (pattern.test(text)) {
                detectedCampuses.push(campus);
                break;
            }
        }
    }

    if (detectedCampuses.length === 0) {
        return "unknown";
    }

    if (detectedCampuses.length > 1) {
        return "multiple";
    }

    return detectedCampuses[0];
}

/*
 * Fungsi: identifyCampuses(query)
 * Kegunaan: Mengembalikan daftar (array unik) seluruh kode kampus
 * yang terdeteksi di pertanyaan, misal ["UMB", "UNJ"]. Dipakai saat
 * pertanyaan membandingkan lebih dari satu kampus sekaligus.
 */
function identifyCampuses(query) {

    if (
        typeof query !== "string" ||
        !query.trim()
    ) {
        return [];
    }

    const text = query.toLowerCase();

    const detectedCampuses = [];

    for (const [campus, aliases] of Object.entries(
        CAMPUS_ALIASES
    )) {

        for (const alias of aliases) {

            const escapedAlias = alias
                .toLowerCase()
                .replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

            const pattern =
                new RegExp(
                    `(?<!\\w)${escapedAlias}(?!\\w)|(?<!\\w)${escapedAlias}(?=\\d{1,2}:\\d{2}(?!\\d))`
                );

            if (pattern.test(text)) {
                detectedCampuses.push(campus);
                break;
            }
        }
    }

    return [
        ...new Set(detectedCampuses)
    ];
}

/* =========================================================
   BAGIAN 3: NORMALIZE INSTITUTION (NORMALISASI NAMA KAMPUS)
   Fungsi: Menyeragamkan singkatan/variasi nama kampus menjadi
   nama resmi atau kode standar agar cocok dengan Metadata DB.
========================================================= */

// Pemetaan singkatan/variasi ke nama resmi universitas
const INSTITUTION_ALIASES = {
    "UNJ": "Universitas Negeri Jakarta",
    "UNIVERSITAS NEGERI JAKARTA": "Universitas Negeri Jakarta",

    "UMB": "Universitas Mercu Buana",
    "MERCU BUANA": "Universitas Mercu Buana",
    "UNIVERSITAS MERCU BUANA": "Universitas Mercu Buana",

    "TRISAKTI": "Universitas Trisakti",
    "UNIVERSITAS TRISAKTI": "Universitas Trisakti"
};


/*
 * Fungsi: normalizeInstitution(institution)
 * Kegunaan: Mengubah kode/variasi nama (mis. "UMB") menjadi nama resmi
 * universitas (mis. "Universitas Mercu Buana") untuk keperluan logging.
 */
function normalizeInstitution(institution) {

    if (
        institution === null ||
        institution === undefined
    ) {
        return null;
    }

    const value = String(institution)
        .trim();

    if (!value) {
        return null;
    }

    return (
        INSTITUTION_ALIASES[value.toUpperCase()] ||
        value
    );
}


/*
 * Fungsi: resolveInstitutionCode(institution)
 * Kegunaan: Mengubah input institusi apa pun menjadi kode standar
 * ("UMB", "UNJ", atau "TRISAKTI") untuk filter metadata di database.
 */
function resolveInstitutionCode(institution) {

    if (
        institution === null ||
        institution === undefined
    ) {
        return null;
    }

    const value = String(institution)
        .trim();

    if (!value) {
        return null;
    }

    const upper = value.toUpperCase();

    if (ALLOWED_INSTITUTIONS.includes(upper)) {
        return upper;
    }

    const detected = identifyCampuses(value);

    return detected.length === 1
        ? detected[0]
        : value;
}


/* =========================================================
   BAGIAN 4: TEXT NORMALIZATION (NORMALISASI TEKS & BAHASA SANTAI)
   Fungsi: Membersihkan teks, mengubah singkatan/bahasa non-formal
   menjadi istilah baku agar klasifikasi Intent dan pencarian akurat.
========================================================= */

/*
 * Fungsi: normalizeText(text)
 * Kegunaan: Normalisasi teks dasar (Unicode NFKC, huruf kecil,
 * hapus karakter tak terlihat/zero-width, dan rapikan spasi ganda).
 */
function normalizeText(text) {

    if (typeof text !== "string") {
        return "";
    }

    return text
        .normalize("NFKC")
        .toLowerCase()
        .replace(/[\u200B-\u200D\uFEFF]/g, "")
        .trim()
        .replace(/\s+/g, " ");
}


/*
 * Fungsi: normalizeIntentText(query)
 * Kegunaan: Mengubah bahasa non-formal/singkatan (mis. "gimana", "kpn",
 * "matkul", "ngisi", "do", "ukt") menjadi kata baku Indonesia agar
 * pola regex Intent dan Category tetap cocok. Tidak mengubah teks asli log.
 */
function normalizeIntentText(query) {

    let text = normalizeText(query);

    const replacements = [
        [/\b(gimana|gmn|gmana|bgmn|bgm)\b/g, "bagaimana"],
        [/\bkpn\b/g, "kapan"],
        [/\btgl\b/g, "tanggal"],
        [/\bbrp\b/g, "berapa"],
        [/\b(knp|knapa|kenape)\b/g, "kenapa"],
        [/\bdmn\b/g, "dimana"],
        [/\b(ngisi|isiin)\b/g, "mengisi"],
        [/\b(ngajuin|ajuin)\b/g, "mengajukan"],
        [/\b(ngurus|urusin)\b/g, "mengurus"],
        [/\b(ngambil|ambilin)\b/g, "mengambil"],
        [/\bngulang\b/g, "mengulang"],
        [/\b(matakuliah|matkul|mk)\b/g, "mata kuliah"],
        [/\b(smt|smstr|smester)\b/g, "semester"],
        [/\bsem(?=\s*(?:[:\-]?\s*)?(?:1[0-2]|[1-9]|i{1,3}|iv|vi{0,3}|ix|xi{0,2}|ganjil|gasal|genap|antara)\b)/g, "semester"],
        [/\bprodi\b/g, "program studi"],
        [/\bdisemester\b/g, "di semester"],
        [/\b(kalo|klo|klau)\b/g, "kalau"],
        [/\b(kagak|kaga|enggak|nggak|gak|ga|gk|tdk)\b/g, "tidak"],
        [/\b(aja|aj)\b/g, "saja"],
        [/(?<=\bapa\s)ae\b/g, "saja"],
        [/\b(udah|udh|sdh)\b/g, "sudah"],
        [/\b(belom|blm)\b/g, "belum"],
        [/\b(krn|karna)\b/g, "karena"],
        [/\bbs\b/g, "bisa"],
        [/\b(dpt|dapet)\b/g, "dapat"],
        [/\bblh\b/g, "boleh"],
        [/\b(hrs|hrus|kudu|mesti)\b/g, "harus"],
        [/\b(maks|max)\b/g, "maksimal"],
        [/\byg\b/g, "yang"],
        [/\b(utk|bwt)\b/g, "untuk"],
        [/\b(dgn|dg)\b/g, "dengan"],
        [/\b(spill|sebutin|kasih tau|kasi tau)\b/g, "apa saja"],
        [/\b(off kuliah|istirahat kuliah)\b/g, "cuti akademik"],
        [/\b(drop out|dikeluarin)\b/g, "putus studi"],
        [/\b(kena|dapat|status|syarat)\s+do\b/g, "$1 putus studi"],
        [/\b(kelar kuliah|tamat kuliah)\b/g, "lulus"],
        [/\b(diapain|kena apa)\b/g, "apa yang terjadi konsekuensi"],
        [/\b(resikonya|resiko)\b/g, "risiko"],
        [/\befeknya\b/g, "dampak"],
        [/\b(ukt|spp|bayar kuliah)\b/g, "biaya kuliah pembayaran"],
        [/\b(bolos|alpa)\b/g, "kehadiran absen"],
        [/\bakutansi\b/g, "akuntansi"],
        [/\bpsikolog\b/g, "psikologi"]
    ];

    for (const [pattern, replacement] of replacements) {
        text = text.replace(pattern, replacement);
    }

    return text
        .replace(/[?!.,;:()[\]{}]/g, " ")
        .replace(/\s+/g, " ")
        .trim();
}


/*
 * Fungsi: normalizeUserColloquialQuery(query)
 * Kegunaan: Normalisasi lanjutan khusus pertanyaan user (bukan chunk):
 * menghapus kata filler santai ("bro", "gue", "dong", "wkwk") dan
 * memperluas singkatan jurusan ("ti", "si", "ilkom", dll.) pada konteks akademik.
 */
function normalizeUserColloquialQuery(query) {
    let text = normalizeIntentText(query);
    if (!text) {
        return "";
    }

    // Hapus filler tongkrongan yang tidak membawa makna akademik
    text = text.replace(
        /\b(?:eh|bro|bang|gan|cuy|bre|min|bos|kak|wkwk\w*|dong|sih|yak|nih|tuh|deh|plis|pls|trs|gw|gue|gua|lu|lo)\b/g,
        " "
    );

    const hasCourseOrMajorContext =
        /\b(?:mata kuliah|jurusan|program studi|kurikulum|semester|anak|kuliah|umb|mercu|mercubuana|unj|trisakti|usakti)\b/.test(text);

    if (hasCourseOrMajorContext) {
        text = text
            .replace(/\b(?:ti|if)\b/g, "teknik informatika")
            .replace(/\bsisfo\b/g, "sistem informasi")
            .replace(/\bilkom\b/g, "ilmu komunikasi")
            .replace(/\barsi\b/g, "arsitektur")
            .replace(/\bpsiko\b/g, "psikologi")
            .replace(/\bbroadcast\b/g, "broadcasting penyiaran");

        // Singkatan 2 huruf sensitif ("si", "te", "tm", "ts") hanya diperluas pada konteks eksplisit prodi/matkul
        if (/\b(?:mata kuliah|jurusan|program studi|kurikulum|anak|semester)\b/.test(text)) {
            text = text
                .replace(/(?<!\bm\s)\bsi\b/g, "sistem informasi")
                .replace(/\bte\b/g, "teknik elektro")
                .replace(/\btm\b/g, "teknik mesin")
                .replace(/\bts\b/g, "teknik sipil");
        }
    }

    return text.replace(/\s+/g, " ").trim();
}


/* =========================================================
   BAGIAN 5: INTENT CLASSIFIER (KLASIFIKASI MAKSUD PERTANYAAN)
   Fungsi: Mengelompokkan maksud pertanyaan pengguna secara
   rule-based (regex) ke 6 kategori utama:
   definition, procedure, requirements, schedule, consequence,
   general (+ uncategorized jika di luar topik akademik).
========================================================= */

// Daftar pola regex kata kunci untuk 5 kategori Intent spesifik
const INTENT_PATTERNS = {

    consequence: [
        /\b(?:apa|bagaimana)\s+(?:yang\s+)?(?:akibat|konsekuensi|dampak|risiko)(?:nya)?\b/,
        /\b(?:akibat|konsekuensi|dampak|risiko)(?:nya)?\b/,
        /\bsanksi(?:nya)?\b/,
        /\bapa yang terjadi jika\b/,
        /\bapa yang terjadi apabila\b/,
        /\b(?:jika|kalau|apabila)\b.*\b(?:tidak|terlambat|melebihi|melampaui|lebih dari|gagal|belum memenuhi|putus studi|kehadiran)\b/,
        /\b(?:kena|terkena|dapat)\s+(?:putus studi|sanksi)\b/,
        /\b(?:tidak|terlambat)\b.*\b(?:akibat|dampak|sanksi|konsekuensi)\b/
    ],

    requirements: [
        /\bsyarat(?:nya)?\b/,
        /\bpersyaratan\b/,
        /\bketentuan\b/,
        /\bprasyarat\b/,
        /\bdokumen apa yang diperlukan\b/,
        /\bdokumen apa saja\b/,
        /\bdokumen yang diperlukan\b/,
        /\bdokumen yang dibutuhkan\b/,
        /\bberkas apa\b/,
        /\bberkas yang diperlukan\b/,
        /\bberkas yang dibutuhkan\b/,
        /\bapa saja yang dibutuhkan\b/,
        /\bapa saja yang diperlukan\b/,
        /\bapa saja persyaratannya\b/,
        /\bapa yang harus dipenuhi\b/,
        /\bapa saja yang harus dipenuhi\b/,
        /\b(?:apakah|apa)\b.*\b(?:wajib|harus)\b/,
        /\b(?:berapa|apa)\b.*\b(?:batas|maksimal|maksimum|minimal|minimum)\b.*\b(?:sks|mata kuliah|pengambilan)\b/,
        /\b(?:batas|maksimal|maksimum|minimal|minimum)\b.*\b(?:pengambilan|mengambil|diambil)\b.*\b(?:sks|mata kuliah)\b/
    ],

    procedure: [
        // Bentuk formal dan nonformal: "bagaimana cara...", "gimana cara...", "gmn caranya..."
        /\bbagaimana\s+(?:cara|proses|alur)(?:nya)?\b/,
        // Termasuk "cara isi KRS", bukan hanya "cara mengisi KRS"
        /\bcara\s+(?:isi|mengisi|mengajukan|melakukan|mendaftar|mendapatkan|memperoleh|membayar|mengunduh|download|lulus|menyelesaikan)\b/,
        // Menangkap susunan santai seperti "ngisi KRS gimana?" atau "ngajuin cuti unj gmn?"
        /\b(?:isi|mengisi|mengajukan|mengurus|mengambil|mendaftar|membayar|mengubah|membatalkan)\b.*\bbagaimana\b/,
        /\bbagaimana\b.*\b(?:isi|mengisi|mengajukan|mengurus|melakukan|mendaftar|mendapatkan|memperoleh|membayar|mengunduh|download)\b/,
        /\blangkah(?:-langkah)?\b/,
        /\bprosedur\b/,
        /\btata cara\b/,
        /\balur\s+(?:pengajuan|pengisian|pendaftaran|registrasi)\b/,
        /\btahapan\b/,
        /\bproses\s+(?:pengisian|pengajuan|pendaftaran|registrasi)\b/,
        /\bbagaimana\s+(?:mengurus|mengajukan|mengisi|mendapatkan)\b/
    ],

    schedule: [
        /\bkapan\b/,
        /\btanggal\s+berapa\b/,
        /\bjadwal\b/,
        /\bbatas\s+waktu\b/,
        /\bbatas\s+akhir\b/,
        /\btenggat\b/,
        /\bperiode\b/,
        /\bwaktu\s+pelaksanaan\b/,
        /\bjam\s+berapa\b/,
        /\bbulan\s+apa\b/,
        /\bmulai\s+(?:tanggal|kapan)\b/,
        /\bkapan\s+.*\b(?:dimulai|berakhir|dibuka|ditutup)\b/
    ],

    definition: [
        /\bapa\s+itu\b/,
        /\bapa\s+arti(?:nya)?\b/,
        /\bapa\s+pengertian\b/,
        /\bpengertian\b/,
        /\bdefinisi\b/,
        /\barti\s+dari\b/,
        /\byang\s+dimaksud\s+dengan\b/,
        /\bjelaskan\s+(?:pengertian|definisi)\b/
    ]
};


/*
 * Fungsi: isHistoricalDateQuestion(query)
 * Kegunaan: Pengecualian agar pertanyaan sejarah kampus (mis. "kapan UMB berdiri?")
 * tidak salah masuk kategori Intent "schedule" atau dokumen "KALENDER AKADEMIK"
 * walaupun mengandung kata "kapan".
 */
function isHistoricalDateQuestion(query) {

    const text = normalizeIntentText(query);

    const hasDateCue =
        /\b(?:kapan|tahun\s+berapa|sejak\s+kapan|tanggal\s+berapa)\b/.test(text);

    const hasHistoricalCue =
        /\b(?:berdiri|berdirinya|didirikan|didirikannya|diresmikan|mulai\s+beroperasi|beroperasi|sejarah|asal\s+usul|awal\s+mula|dibentuk)\b/.test(text);

    const hasAcademicScheduleContext =
        /\b(?:jadwal|kalender\s+akademik|perkuliahan|semester|uts|uas|ujian|krs|perwalian|registrasi|libur\s+akademik|awal\s+kuliah|akhir\s+kuliah)\b/.test(text);

    return hasDateCue && hasHistoricalCue && !hasAcademicScheduleContext;
}


/*
 * Pertanyaan akademik yang tidak meminta definisi, prosedur,
 * persyaratan, jadwal, atau konsekuensi masuk intent general.
 * Pertanyaan di luar cakupan / tidak dapat dikenali masuk uncategorized.
 */
const GENERAL_ACADEMIC_PATTERNS = [
    /\b(?:universitas|perguruan tinggi|kampus|akademik|mahasiswa)\b/,
    /\b(?:program studi|jurusan|fakultas|prodi|kurikulum)\b/,
    /\b(?:mata kuliah|matkul|krs|khs|sks|ipk|ips|semester)\b/,
    /\b(?:kuliah|perkuliahan|registrasi|daftar ulang|cuti)\b/,
    /\b(?:ujian|uts|uas|skripsi|tesis|disertasi|yudisium|wisuda)\b/,
    /\b(?:beasiswa|ukt|biaya kuliah|pembayaran|tagihan|siakad|sia)\b/,
    /\b(?:rektor|dekan|dosen|pembimbing akademik|dosen wali|nilai|transkrip)\b/
];


/*
 * Fungsi: classifyIntent(query)
 * Kegunaan: Menentukan kategori Intent pertanyaan berdasarkan urutan prioritas:
 *   consequence -> requirements -> procedure -> schedule -> definition
 * Jika tidak cocok namun masih bertopik akademik -> "general".
 * Jika di luar cakupan akademik / kosong -> "uncategorized".
 */
function classifyIntent(query) {

    const text = normalizeIntentText(query);

    if (!text) {
        return "uncategorized";
    }

    if (isHistoricalDateQuestion(query)) {
        return "general";
    }

    const priority = [
        "consequence",
        "requirements",
        "procedure",
        "schedule",
        "definition"
    ];

    for (const intent of priority) {

        const patterns =
            INTENT_PATTERNS[intent];

        for (const pattern of patterns) {

            if (pattern.test(text)) {
                return intent;
            }
        }
    }

    if (
        GENERAL_ACADEMIC_PATTERNS.some(
            pattern => pattern.test(text)
        )
    ) {
        return "general";
    }

    return "uncategorized";
}


/* =========================================================
   BAGIAN 6: CATEGORY CLASSIFIER & QUERY EXPANSION
   Fungsi: Menentukan jenis dokumen sumber (KALENDER AKADEMIK,
   PANDUAN KRS, PANDUAN AKADEMIK, general), mendeteksi tipe
   pertanyaan terstruktur (direktori, kelulusan, daftar matkul),
   serta memperkaya query sebelum embedding (query expansion).
========================================================= */

/*
 * Fungsi: classifyCategory(query)
 * Kegunaan: Menentukan kategori dokumen sumber yang paling sesuai
 * dengan pertanyaan: "KALENDER AKADEMIK", "PANDUAN KRS",
 * "PANDUAN AKADEMIK", atau "general" (sapaan/umum).
 */
function classifyCategory(query) {

    const text = normalizeIntentText(query);

    if (!text) {
        return "general";
    }

    // Informasi sejarah kampus bukan kalender akademik.
    if (isHistoricalDateQuestion(query)) {
        return "general";
    }


    /* -----------------------------------------
       A. GENERAL / SALUTATION (hanya jika murni sapaan tanpa topik akademik/jadwal/KRS)
    ----------------------------------------- */

    const generalPatterns = [
        /^halo\b/,
        /^hai\b/,
        /^hello\b/,
        /^hei\b/,
        /^selamat pagi\b/,
        /^selamat siang\b/,
        /^selamat sore\b/,
        /^selamat malam\b/,
        /^terima kasih\b/
    ];

    const hasSalutation = generalPatterns.some(
        pattern => pattern.test(text)
    );


    /* -----------------------------------------
       B. KALENDER AKADEMIK
    ----------------------------------------- */

    const schedulePatterns = [
        /\bkalender akademik\b/,
        /\bjadwal\b/,
        /\bkapan\b/,
        /\btanggal berapa\b/,
        /\bjam berapa\b/,
        /\bbulan\s+apa\b/,
        /\bwaktu\s+pelaksanaan\b/,
        /\bmulai\s+(?:tanggal|kapan)\b/,
        /\btanggal\s+(?:mulai|pelaksanaan|masuk|ujian|uts|pts|uas|pas|krs)\b/,
        /\bbatas waktu\b/,
        /\bbatas akhir\b/,
        /\btenggat\b/,
        /\bperiode\b/,
        /\bawal\s+(?:perkuliahan|kuliah)\b/,
        /\bmulai\s+(?:perkuliahan|kuliah)\b/,
        /\bmasuk\s+kuliah\b/,
        /\bakhir perkuliahan\b/,
        /\bujian tengah semester\b/,
        /\bpenilaian tengah semester\b/,
        /\bujian akhir semester\b/,
        /\bpenilaian akhir semester\b/,
        /\blibur akademik\b/,
        /\bkapan .* dimulai\b/,
        /\bkapan .* berakhir\b/
    ];

    if (
        schedulePatterns.some(
            pattern => pattern.test(text)
        )
    ) {
        return "KALENDER AKADEMIK";
    }


    /* -----------------------------------------
       C. PANDUAN KRS
    ----------------------------------------- */

    const krsPatterns = [
        /\bkrs\b/,
        /kartu rencana studi/,
        /pengisian rencana studi/,
        /pengisian mata kuliah/,
        /pemilihan mata kuliah/
    ];

    if (
        krsPatterns.some(
            pattern => pattern.test(text)
        )
    ) {
        return "PANDUAN KRS";
    }


    /* -----------------------------------------
       D. PANDUAN AKADEMIK
    ----------------------------------------- */

    const academicPatterns = [
        /\bakademik\b/,
        /\bkampus\b/,
        /\bmahasiswa\b/,
        /\bcuti\b/,
        /\bregistrasi\b/,
        /\bwisuda\b/,
        /\bbeasiswa\b/,
        /\bkhs\b/,
        /\bsks\b/,
        /\bipk\b/,
        /\bips\b/,
        /\bsemester\b/,
        /\bkuliah\b/,
        /\bperkuliahan\b/,
        /\bmata kuliah\b/,
        /\bmatkul\b/,
        /\bprogram studi\b/,
        /\bjurusan\b/,
        /\bfakultas\b/,
        /\bkurikulum\b/,
        /\brektor\b/,
        /\bdosen\b/,
        /\buts\b/,
        /\buas\b/,
        /\btugas akhir\b/,
        /\bskripsi\b/,
        /\btesis\b/,
        /\bdisertasi\b/,
        /\blulus\b/,
        /\bkelulusan\b/,
        /\borganisasi\b/,
        /\bkemahasiswaan\b/,
        /\bormawa\b/,
        /\bukm\b/,
        /\bbem\b/,
        /\bhimpunan\b/,
        /\bunit kegiatan mahasiswa\b/,
        /\bbiaya kuliah\b/,
        /\btagihan\b/,
        /\bpembayaran\b/
    ];

    if (
        academicPatterns.some(
            pattern => pattern.test(text)
        )
    ) {
        return "PANDUAN AKADEMIK";
    }


    /* -----------------------------------------
       E. DOKUMEN / PANDUAN
    ----------------------------------------- */

    const documentPatterns = [
        /\bfile\b/,
        /\bpdf\b/,
        /\bdokumen\b/,
        /\bberkas\b/,
        /\bpanduan\b/,
        /\bdownload\b/,
        /\bunduh\b/
    ];

    if (
        documentPatterns.some(
            pattern => pattern.test(text)
        )
    ) {
        return "PANDUAN AKADEMIK";
    }


    if (hasSalutation) {
        return "general";
    }


    return "general";
}


// Kamus pemetaan akronim fakultas (mis. FIKOM, FASILKOM, FIP) ke nama resmi
const FACULTY_ACRONYM_MAP = {
    fikom: "fakultas ilmu komunikasi",
    fasilkom: "fakultas ilmu komputer",
    fip: "fakultas ilmu pendidikan",
    fbs: "fakultas bahasa dan seni",
    fmipa: "fakultas matematika dan ilmu pengetahuan alam",
    fis: "fakultas ilmu sosial",
    fik: "fakultas ilmu keolahragaan",
    fpp: "fakultas pendidikan psikologi",
    feb: "fakultas ekonomi dan bisnis",
    fe: "fakultas ekonomi",
    fpsi: "fakultas psikologi",
    fdsk: "fakultas desain dan seni kreatif",
    fh: "fakultas hukum",
    fk: "fakultas kedokteran",
    fkg: "fakultas kedokteran gigi",
    fti: "fakultas teknologi industri",
    ftke: "fakultas teknologi kebumian dan energi",
    ftsp: "fakultas teknik sipil dan perencanaan",
    fsrd: "fakultas seni rupa dan desain",
    faltl: "fakultas arsitektur lanskap dan teknologi lingkungan"
};

const SEMESTER_ROMAN_MAP = {
    "1": "i",
    "2": "ii",
    "3": "iii",
    "4": "iv",
    "5": "v",
    "6": "vi",
    "7": "vii",
    "8": "viii",
    "9": "ix",
    "10": "x",
    "11": "xi",
    "12": "xii"
};

const ROMAN_TO_SEMESTER_NUMBER = Object.fromEntries(
    Object.entries(SEMESTER_ROMAN_MAP).map(([num, roman]) => [roman, num])
);

const PROGRAM_ALIAS_GROUPS = [
    ["pendidikan teknik informatika dan komputer", "ptik"],
    ["pendidikan guru sekolah dasar", "pgsd"],
    ["pendidikan bahasa inggris", "pendidikan bahasa inggris"],
    ["pendidikan bahasa indonesia", "pendidikan bahasa indonesia"],
    ["pendidikan matematika", "pendidikan matematika"],
    ["pendidikan fisika", "pendidikan fisika"],
    ["pendidikan kimia", "pendidikan kimia"],
    ["pendidikan biologi", "pendidikan biologi"],
    ["desain komunikasi visual", "dkv"],
    ["teknik perminyakan", "teknik perminyakan"],
    ["teknik pertambangan", "teknik pertambangan"],
    ["teknik informatika", "informatika"],
    ["teknik arsitektur", "arsitektur"],
    ["teknik lingkungan", "teknik lingkungan"],
    ["teknik industri", "teknik industri"],
    ["teknik elektro", "teknik elektro"],
    ["teknik geologi", "teknik geologi"],
    ["teknik mesin", "teknik mesin"],
    ["teknik sipil", "teknik sipil"],
    ["teknik kimia", "teknik kimia"],
    ["sistem informasi", "sistem informasi"],
    ["ilmu komputer", "ilmu komputer"],
    ["ilmu komunikasi", "ilmu komunikasi"],
    ["public relations", "hubungan masyarakat", "humas"],
    ["desain interior", "desain interior"],
    ["desain produk", "desain produk"],
    ["kedokteran gigi", "kedokteran gigi"],
    ["broadcasting", "penyiaran"],
    ["periklanan", "advertising", "komunikasi pemasaran", "marcomm"],
    ["komunikasi digital", "digital communication"],
    ["ilmu hukum", "hukum"],
    ["kedokteran", "kedokteran"],
    ["manajemen", "manajemen"],
    ["akuntansi", "akutansi"],
    ["psikologi", "psikolog"],
    ["farmasi", "farmasi"]
];

/*
 * Fungsi: escapeRegex(value) & containsTerm(text, term)
 * Kegunaan: Helper pencocokan kata utuh (word boundary) agar istilah pendek
 * seperti "pas" atau "uts" tidak salah cocok di dalam kata "pasal"/"keputusan".
 */
function escapeRegex(value) {
    return String(value || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function containsTerm(text, term) {
    if (!text || !term) {
        return false;
    }
    const pattern = new RegExp(`(?<!\\w)${escapeRegex(term)}(?!\\w)`, "i");
    return pattern.test(text);
}


/*
 * Fungsi: isInstitutionDirectoryQuestion(query)
 * Kegunaan: Mendeteksi pertanyaan direktori kampus (jumlah/daftar fakultas,
 * program studi, struktur unit, dan organisasi kemahasiswaan) agar sistem
 * menarik kandidat chunk lebih banyak sebelum reranking.
 */
function isInstitutionDirectoryQuestion(query) {

    const text = normalizeIntentText(query);

    const hasFacultyAcronym = Object.keys(FACULTY_ACRONYM_MAP)
        .some(acronym => containsTerm(text, acronym)) || /\bft\b/.test(text);

    const hasDirectoryEntity =
        hasFacultyAcronym ||
        /\b(?:fakultas|program studi|jurusan|organisasi|kemahasiswaan|ormawa|ukm|bem|himpunan|unit kegiatan mahasiswa)\b/.test(text);

    const hasDirectoryCue =
        /\b(?:apa saja|apa aja|berapa|ada berapa|daftar|sebutkan|struktur|organisasi)\b/.test(text) ||
        /\b(?:fakultas|program studi|jurusan)\s+apa\b/.test(text) ||
        /\bada\s+(?:fakultas|program studi|jurusan)\s+apa\b/.test(text);

    return hasDirectoryEntity && hasDirectoryCue;
}


/*
 * Fungsi: isGraduationQuestion(query)
 * Kegunaan: Mendeteksi pertanyaan syarat kelulusan, yudisium, atau lulus
 * tepat waktu agar retrieval mengambil konteks beban/masa studi lebih luas.
 */
function isGraduationQuestion(query) {

    const text = normalizeIntentText(query);

    if (
        /\b(?:lulus|kelulusan)\s+(?:mata kuliah|matkul|ujian|uts|uas)\b/.test(text) &&
        !/\b(?:tepat waktu|akhir masa studi|yudisium|program studi)\b/.test(text)
    ) {
        return false;
    }

    const hasGraduationTerm =
        /\b(?:lulus|kelulusan|tepat waktu|akhir masa studi|yudisium)\b/.test(text);

    const hasQuestionCue =
        /\b(?:syarat|persyaratan|ketentuan|kriteria|bagaimana|cara|apa|dapat)\b/.test(text);

    return hasGraduationTerm && hasQuestionCue;
}


/*
 * Fungsi: isCourseListQuestion(query)
 * Kegunaan: Mendeteksi pertanyaan daftar/jumlah/rekomendasi mata kuliah
 * pada prodi atau semester tertentu (dipakai di /ask dan /test-retrieval).
 */
function isCourseListQuestion(query) {

    const text = normalizeIntentText(query);

    const hasCourseTerm =
        /\b(?:mata kuliah|matkul)\b/.test(text);

    if (!hasCourseTerm) {
        return false;
    }

    const hasListCue =
        /\b(?:apa saja|apa aja|daftar|sebutkan|berikan|beri|rekomendasi|rekomendasikan|jumlah)\b/.test(text) ||
        /\b(?:mata kuliah|matkul)\s+apa\b/.test(text);

    const hasQuantityCue =
        /\bberapa\s+(?:jumlah|banyak|total|mata kuliah|matkul)\b/.test(text);

    const hasTakingPlanCue =
        /\b(?:perlu|harus|boleh|bisa)\s+(?:untuk\s+)?(?:diambil|mengambil)\b/.test(text);

    const hasSemesterNumber =
        /\bsemester\s*(?:[:\-]?\s*)?(?:[1-9]|1[0-2]|i{1,3}|iv|vi{0,3}|ix|xi{0,2})\b/.test(text);

    return (
        hasListCue ||
        hasQuantityCue ||
        hasTakingPlanCue ||
        (hasSemesterNumber && classifyIntent(query) === "general")
    );
}


/*
 * Fungsi: expandAcademicRetrievalQuery(query)
 * Kegunaan: Memperkaya query pengguna (Query Expansion) sebelum diubah
 * menjadi embedding, dengan menambahkan sinonim istilah resmi PDF
 * (mis. UTS <-> PTS, Ganjil <-> Gasal, akronim fakultas, semester angka <-> romawi).
 */
function expandAcademicRetrievalQuery(query) {

    const originalQuery = String(query || "");
    const normalizedQuery = normalizeText(originalQuery);
    const intentText = normalizeUserColloquialQuery(originalQuery);
    const additions = [];

    const addTerm = (term) => {
        if (term && !normalizedQuery.includes(normalizeText(term))) {
            additions.push(term);
        }
    };

    const addGroup = (aliases, canonicalTerms) => {
        if (aliases.some(alias => containsTerm(normalizedQuery, alias) || containsTerm(intentText, alias))) {
            for (const term of canonicalTerms) {
                addTerm(term);
            }
        }
    };

    // UTS / PTS harus dipetakan ke semua istilah yang mungkin dipakai dokumen.
    addGroup(
        ["pts", "uts", "ujian tengah semester", "penilaian tengah semester"],
        ["PTS", "UTS", "Ujian Tengah Semester", "Penilaian Tengah Semester"]
    );

    // UAS / PAS juga memakai beberapa istilah berbeda di kalender.
    addGroup(
        ["pas", "uas", "ujian akhir semester", "penilaian akhir semester"],
        ["PAS", "UAS", "Ujian Akhir Semester", "Penilaian Akhir Semester"]
    );

    // Perkuliahan awal/masuk kuliah sering ditulis dengan istilah berbeda.
    addGroup(
        [
            "awal perkuliahan",
            "kuliah dimulai",
            "masuk kuliah",
            "perkuliahan dimulai",
            "jadwal masuk",
            "masuk semester",
            "mulai kuliah",
            "awal kuliah"
        ],
        ["Awal Perkuliahan", "Kuliah Dimulai", "Masuk Kuliah", "Perkuliahan Dimulai"]
    );

    // KRS kalender dapat muncul sebagai pengisian/perwalian/registrasi KRS.
    addGroup(
        ["krs", "pengisian krs", "perwalian"],
        ["KRS", "Pengisian KRS", "Perwalian"]
    );

    // Ganjil dan Gasal dipakai bergantian di dokumen kalender akademik.
    if (containsTerm(intentText, "ganjil") && !containsTerm(intentText, "gasal")) {
        addTerm("Gasal");
    } else if (containsTerm(intentText, "gasal") && !containsTerm(intentText, "ganjil")) {
        addTerm("Ganjil");
    }

    if (
        classifyIntent(originalQuery) === "schedule" &&
        classifyCategory(originalQuery) === "KALENDER AKADEMIK"
    ) {
        addTerm("Kalender Akademik");
    }

    // Akronim fakultas (mis. FIKOM, FASILKOM, FIP) diperluas ke nama lengkap.
    for (const [acronym, fullName] of Object.entries(FACULTY_ACRONYM_MAP)) {
        if (containsTerm(intentText, acronym)) {
            addTerm(
                fullName.replace(/\b\w/g, char => char.toUpperCase())
            );
        }
    }

    if (containsTerm(intentText, "ft") && (isInstitutionDirectoryQuestion(originalQuery) || isCourseListQuestion(originalQuery))) {
        addTerm("Fakultas Teknik");
    }

    if (isCourseListQuestion(originalQuery)) {
        if (
            containsTerm(normalizedQuery, "matkul") ||
            containsTerm(normalizedQuery, "matakuliah") ||
            containsTerm(normalizedQuery, "mk")
        ) {
            addTerm("mata kuliah");
        }

        const semMatches = intentText.matchAll(/\bsemester\s*(?:[:\-]?\s*)?([1-9]|1[0-2])\b/g);
        for (const match of semMatches) {
            addTerm(`Semester ${match[1]}`);
            const roman = SEMESTER_ROMAN_MAP[match[1]];
            if (roman) {
                addTerm(`Semester ${roman.toUpperCase()}`);
            }
        }

        const romanMatches = intentText.matchAll(/\bsemester\s*(?:[:\-]?\s*)?(i{1,3}|iv|vi{0,3}|ix|xi{0,2})\b/g);
        for (const match of romanMatches) {
            const num = ROMAN_TO_SEMESTER_NUMBER[match[1].toLowerCase()];
            if (num) {
                addTerm(`Semester ${num}`);
            }
        }

        if (containsTerm(intentText, "informatika") && !containsTerm(intentText, "teknik informatika")) {
            addTerm("Teknik Informatika");
        }

        addGroup(["teknik informatika", "informatika"], ["Teknik Informatika"]);
        addGroup(["sistem informasi", "sisfo"], ["Sistem Informasi"]);
        addGroup(["teknik elektro"], ["Teknik Elektro"]);
        addGroup(["teknik mesin"], ["Teknik Mesin"]);
        addGroup(["teknik sipil"], ["Teknik Sipil"]);
        addGroup(["teknik industri"], ["Teknik Industri"]);
        addGroup(["arsitektur"], ["Arsitektur"]);
        addGroup(["ilmu komunikasi"], ["Ilmu Komunikasi"]);
        addGroup(["broadcasting", "penyiaran"], ["Penyiaran", "Broadcasting", "Ilmu Komunikasi"]);
        addGroup(["akutansi", "akuntansi"], ["Akuntansi"]);
        addGroup(["psikolog", "psikologi"], ["Psikologi"]);
        addGroup(["dkv"], ["Desain Komunikasi Visual"]);
        addGroup(["humas", "public relations", "hubungan masyarakat"], ["Hubungan Masyarakat", "Ilmu Komunikasi"]);
        addGroup(["advertising", "marcomm", "periklanan", "komunikasi pemasaran"], ["Periklanan", "Komunikasi Pemasaran", "Ilmu Komunikasi"]);
        addGroup(["komunikasi digital", "digital communication"], ["Komunikasi Digital", "Ilmu Komunikasi"]);

        addTerm("kurikulum");
    }

    // Ekspansi istilah non-formal / bahasa tongkrongan kampus ke istilah resmi dokumen PDF
    addGroup(["kehadiran", "absen", "bolos", "alpa"], ["kehadiran minimal presensi"]);
    addGroup(["cuti akademik", "off kuliah"], ["cuti akademik"]);
    addGroup(["putus studi", "drop out"], ["putus studi evaluasi keberhasilan studi"]);
    addGroup(["biaya kuliah pembayaran", "ukt", "spp"], ["pembayaran biaya pendidikan administrasi keuangan"]);
    addGroup(["skripsi"], ["Tugas Akhir Skripsi"]);
    if (/\bta\b(?!\s*20\d{2})/i.test(intentText) && !/\b(?:kalender|jadwal|libur)\b/i.test(intentText)) {
        addTerm("Tugas Akhir Skripsi");
    }
    if (/\bnilai\s+d\b/i.test(intentText) || containsTerm(intentText, "mengulang")) {
        addTerm("sistem penilaian nilai D kelulusan");
    }

    if (isGraduationQuestion(originalQuery)) {
        addTerm("syarat kelulusan");
        addTerm("yudisium");
        addTerm("beban studi");
        addTerm("masa studi");
        addTerm("IPK");
    }

    if (additions.length === 0) {
        return originalQuery;
    }

    return `${originalQuery} ${[...new Set(additions)].join(" ")}`;
}


/*
 * Fungsi: getRetrievalMatchCount(query, institutionCount)
 * Kegunaan: Menentukan jumlah kandidat chunk awal (match_count) dari Vector DB:
 *   - 30 (atau 20 jika multi-kampus) untuk pertanyaan kalender/kurikulum/direktori/kelulusan
 *   - 12 untuk pertanyaan akademik umum lainnya
 */
function getRetrievalMatchCount(query, institutionCount = 1) {

    const isStructuredOrCalendar =
        isCourseListQuestion(query) ||
        isInstitutionDirectoryQuestion(query) ||
        isGraduationQuestion(query) ||
        (
            classifyIntent(query) === "schedule" &&
            classifyCategory(query) === "KALENDER AKADEMIK"
        );

    if (isStructuredOrCalendar) {
        return institutionCount > 1 ? 20 : 30;
    }

    return 12;
}


/* =========================================================
   BAGIAN 7: VALIDATION (VALIDASI HASIL KLASIFIKASI)
   Fungsi: Memastikan output classifyCategory() dan classifyIntent()
   selalu valid dan sesuai daftar label resmi.
========================================================= */

/*
 * Fungsi: validateClassification(question)
 * Kegunaan: Menjalankan klasifikasi category & intent lalu melempar Error
 * jika nilainya keluar dari CATEGORY_LABELS atau INTENT_LABELS.
 */
function validateClassification(
    question
) {

    const category =
        classifyCategory(question);

    const intent =
        classifyIntent(question);

    if (
        !CATEGORY_LABELS.includes(category)
    ) {
        throw new Error(
            `Category tidak valid: ${category}`
        );
    }

    if (
        !INTENT_LABELS.includes(intent)
    ) {
        throw new Error(
            `Intent tidak valid: ${intent}`
        );
    }

    return {
        question,
        category,
        intent
    };
}


/* =========================================================
   BAGIAN 8: INTENT RETRIEVAL TERMS & INTENT SCORING
   Fungsi: Kamus kata kunci indikator per Intent dan perhitungan
   skor kesesuaian isi chunk + metadata terhadap Intent pertanyaan.
========================================================= */

// Kamus kata kunci karakteristik dokumen untuk setiap kategori Intent
const INTENT_RETRIEVAL_TERMS = {

    definition: [
        "adalah",
        "merupakan",
        "pengertian",
        "definisi",
        "dimaksud dengan",
        "diartikan"
    ],

    procedure: [
        "cara",
        "prosedur",
        "langkah",
        "mekanisme",
        "alur",
        "mengisi",
        "mengajukan",
        "mendaftar",
        "mengurus",
        "memperoleh",
        "membayar",
        "mengunduh"
    ],

    requirements: [
        "syarat",
        "persyaratan",
        "ketentuan",
        "wajib",
        "dokumen",
        "berkas",
        "diperlukan",
        "dibutuhkan",
        "harus memenuhi"
    ],

    schedule: [
        "jadwal",
        "tanggal",
        "kalender",
        "periode",
        "semester",
        "uts",
        "uas",
        "ujian",
        "batas waktu",
        "batas akhir",
        "tenggat",
        "pelaksanaan"
    ],

    consequence: [
        "akibat",
        "konsekuensi",
        "dampak",
        "risiko",
        "sanksi",
        "terlambat",
        "dibatalkan",
        "tidak diperbolehkan",
        "tidak dapat",
        "gagal"
    ],

    general: []
};


/*
 * Fungsi: calculateIntentScore(intent, content, metadata)
 * Kegunaan: Menghitung skor kesesuaian (0..1) antara Intent pertanyaan
 * dengan isi chunk (bobot 85%) dan metadata filename/category (bobot 15%),
 * ditambah bonus +0.25 untuk jadwal di Kalender Akademik dan +0.08 untuk Panduan.
 */
function calculateIntentScore(
    intent,
    content,
    metadata = {}
) {

    if (
        !INTENT_LABELS.includes(intent) ||
        intent === "general" ||
        intent === "uncategorized"
    ) {
        return 0;
    }

    const contentText =
        normalizeText(String(content || ""));

    const filenameText =
        normalizeText(
            String(metadata.filename || "")
        );

    const categoryText =
        normalizeText(
            String(metadata.category || "")
        );

    const terms =
        INTENT_RETRIEVAL_TERMS[intent] || [];

    if (!terms.length) {
        return 0;
    }

    let contentHits = 0;
    let metadataHits = 0;

    for (const term of terms) {

        if (contentText.includes(term)) {
            contentHits++;
        }

        const metadataText =
            `${filenameText} ${categoryText}`;

        if (metadataText.includes(term)) {
            metadataHits++;
        }
    }

    const contentScore =
        contentHits / terms.length;

    const metadataScore =
        metadataHits / terms.length;

    let score =
        (0.85 * contentScore) +
        (0.15 * metadataScore);


    /*
     * Bonus sesuai notebook
     */

    if (
        intent === "schedule" &&
        categoryText.includes(
            "kalender akademik"
        )
    ) {
        score += 0.25;
    }

    if (
        [
            "procedure",
            "requirements",
            "definition",
            "consequence"
        ].includes(intent)
    ) {

        if (
            categoryText.includes("panduan") ||
            filenameText.includes("panduan")
        ) {
            score += 0.08;
        }
    }

    return Math.min(
        Math.max(score, 0),
        1
    );
}




/* =========================================================
   BAGIAN 8B: RETRIEVAL RELEVANCE & RERANKING
   Fungsi: Menilai ulang (reranking) kandidat chunk hasil pencarian
   vektor dengan menggabungkan semantic similarity + bonus/penalti
   topik kalender, entitas akademik (fakultas/prodi/semester), dan Intent.
========================================================= */

// Kelompok topik jadwal kalender (UAS, UTS/PTS, KRS, Perkuliahan, Registrasi, Libur, Wisuda, Nilai)
const CALENDAR_TOPIC_GROUPS = [
    {
        key: "uas",
        terms: [
            "penilaian akhir semester",
            "ujian akhir semester",
            "evaluasi akhir semester",
            "penilaian akhir",
            "ujian akhir",
            "evaluasi akhir",
            "uas",
            "pas"
        ]
    },
    {
        key: "uts_pts",
        terms: [
            "penilaian tengah semester",
            "ujian tengah semester",
            "penilaian tengah",
            "uts",
            "pts"
        ]
    },
    {
        key: "krs",
        terms: [
            "pengisian kartu rencana studi",
            "pengisian rencana studi",
            "kartu rencana studi",
            "pengisian krs",
            "perwalian",
            "krs"
        ]
    },
    {
        key: "perkuliahan",
        terms: [
            "perkuliahan dimulai",
            "hari pertama kuliah",
            "awal perkuliahan",
            "akhir perkuliahan",
            "masa perkuliahan",
            "perkuliahan semester",
            "mulai perkuliahan",
            "kuliah dimulai",
            "kuliah perdana",
            "masuk kuliah",
            "mulai kuliah",
            "awal kuliah"
        ]
    },
    {
        key: "registrasi",
        terms: [
            "registrasi mahasiswa",
            "herregistrasi",
            "daftar ulang",
            "registrasi"
        ]
    },
    {
        key: "libur",
        terms: [
            "libur akademik",
            "hari libur",
            "libur"
        ]
    },
    {
        key: "wisuda",
        terms: [
            "upacara wisuda",
            "wisuda"
        ]
    },
    {
        key: "nilai",
        terms: [
            "pemasukan nilai",
            "pengumuman nilai",
            "perbaikan nilai",
            "nilai mata kuliah",
            "penilaian"
        ]
    }
];

/*
 * Fungsi: isCalendarSourceItem(item)
 * Kegunaan: Mengecek apakah sebuah chunk berasal dari dokumen Kalender Akademik
 * berdasarkan metadata category, filename, atau document_type.
 */
function isCalendarSourceItem(item) {

    const metadata = item?.metadata || {};

    const sourceDescription = normalizeText(
        [
            metadata.category,
            metadata.filename,
            item?.source_file,
            item?.document_type
        ]
            .filter(Boolean)
            .join(" ")
    ).replace(/[_-]+/g, " ");

    return /kalender akademik|kalender/.test(
        sourceDescription
    );
}

/*
 * Fungsi: calculateCalendarRelevanceScore(query, item)
 * Kegunaan: Menghitung skor reranking khusus pertanyaan jadwal/kalender akademik.
 * Mempertimbangkan: similarity dasar + bonus sumber kalender + kecocokan topik
 * (UTS/UAS/KRS/kuliah) + semester (ganjil/gasal vs genap/antara) + tahun ajaran.
 */
function calculateCalendarRelevanceScore(
    query,
    item
) {

    const contentText =
        normalizeText(String(item?.content || ""));

    const metadataText =
        normalizeText(
            [
                item?.metadata?.filename,
                item?.metadata?.category
            ]
                .filter(Boolean)
                .join(" ")
        ).replace(/[_-]+/g, " ");

    const combinedText = `${contentText} ${metadataText}`;

    const hasSimilarity =
        item?.similarity !== null &&
        item?.similarity !== undefined &&
        !Number.isNaN(Number(item.similarity));

    const isCalendarSource = isCalendarSourceItem(item);
    const hasCalendarContentCue = /\bkalender akademik\b/.test(contentText);
    const isCalendarLike = isCalendarSource || hasCalendarContentCue;

    const hasDateCue =
        /\b(?:januari|februari|maret|april|mei|juni|juli|agustus|september|oktober|november|desember)\b/.test(contentText) ||
        /\b\d{1,2}\s*(?:-|–|s\.?d\.?|hingga|sampai)\s*\d{1,2}\b/.test(contentText);

    let bonus = 0;

    if (isCalendarSource) {
        bonus += 0.20;
    } else if (hasCalendarContentCue) {
        bonus += 0.12;
    }

    if (isCalendarLike && hasDateCue) {
        bonus += 0.06;
    } else if (!isCalendarLike && /\bpasal\s+\d+\b/.test(contentText) && !hasDateCue) {
        bonus -= 0.08;
    }

    const matchedQuery =
        normalizeIntentText(query);

    const expandedQuery =
        normalizeIntentText(expandAcademicRetrievalQuery(query));

    /*
     * Cari topik kalender yang sebenarnya ditanyakan menggunakan word boundary
     * agar istilah pendek seperti "pas" atau "uts" tidak cocok di dalam kata
     * lain seperti "pasal" atau "keputusan".
     */
    const activeTopics =
        CALENDAR_TOPIC_GROUPS.filter(topic =>
            topic.terms.some(term =>
                containsTerm(expandedQuery, term)
            )
        );

    let topicBonus = 0;
    let matchedAnyTopic = false;

    for (const topic of activeTopics) {

        let matchedTerm =
            topic.terms.find(term =>
                containsTerm(contentText, term)
            );

        if (
            !matchedTerm &&
            topic.key === "perkuliahan" &&
            isCalendarLike &&
            containsTerm(contentText, "perkuliahan")
        ) {
            matchedTerm = "perkuliahan";
        }

        if (!matchedTerm) {
            continue;
        }

        matchedAnyTopic = true;

        // Di dokumen kalender (tabel jadwal), singkatan seperti PTS/UAS/KRS
        // sama validnya dengan frasa panjang, sedangkan di panduan umum
        // bobot dibuat lebih moderat agar uraian aturan tidak mengalahkan jadwal.
        if (isCalendarLike) {
            topicBonus += 0.22;
        } else if (matchedTerm.length >= 12) {
            topicBonus += 0.16;
        } else if (matchedTerm.length >= 5) {
            topicBonus += 0.13;
        } else {
            topicBonus += 0.10;
        }
    }

    bonus += Math.min(topicBonus, 0.30);

    // Bedakan "pengisian KRS" dari "pengesahan KRS" saat user spesifik menanyakan pengisian.
    if (containsTerm(matchedQuery, "pengisian krs")) {
        if (containsTerm(contentText, "pengisian krs") || /\bpengisian\b.*\bkrs\b/.test(contentText)) {
            bonus += 0.08;
        } else if (containsTerm(contentText, "pengesahan krs")) {
            bonus -= 0.06;
        }
    }

    /*
     * Kecocokan jenis semester: "ganjil" dan "gasal" diperlakukan setara.
     * Jika pertanyaan menyebut ganjil/gasal dan chunk lebih dominan genap
     * (atau sebaliknya), beri penalti agar semester yang salah tidak menang.
     */
    const asksGanjil =
        containsTerm(expandedQuery, "ganjil") ||
        containsTerm(expandedQuery, "gasal");
    const asksGenap = containsTerm(expandedQuery, "genap");
    const asksAntara = containsTerm(expandedQuery, "antara");

    let ganjilCount =
        (combinedText.match(/\b(?:ganjil|gasal)\b/g) || []).length;
    let genapCount =
        (combinedText.match(/\bgenap\b/g) || []).length;
    const antaraCount =
        (combinedText.match(/\bantara\b/g) || []).length;

    if (isCalendarLike) {
        if (/\b(?:semester|smt\.?)\s+i\b/.test(combinedText)) ganjilCount += 1;
        if (/\b(?:semester|smt\.?)\s+ii\b/.test(combinedText)) genapCount += 1;
    }

    if (asksGanjil) {
        if (ganjilCount > 0 && ganjilCount >= genapCount) {
            bonus += 0.10;
        } else if (genapCount > ganjilCount || antaraCount > 0) {
            bonus -= 0.14;
        }
    } else if (asksGenap) {
        if (genapCount > 0 && genapCount >= ganjilCount) {
            bonus += 0.10;
        } else if (ganjilCount > ganjilCount || antaraCount > 0) {
            bonus -= 0.14;
        }
    } else if (asksAntara) {
        if (antaraCount > 0) {
            bonus += 0.10;
        } else if (ganjilCount > 0 || genapCount > 0) {
            bonus -= 0.12;
        }
    }

    /*
     * Kecocokan tahun/periode membantu membedakan kalender yang
     * benar ketika beberapa tahun tersedia dalam satu basis data.
     */
    const queryYears =
        matchedQuery.match(/\b20\d{2}\b/g) || [];

    const queryYearPairs =
        matchedQuery.match(/\b20\d{2}\s*\/\s*20\d{2}\b/g) || [];

    if (
        queryYearPairs.some(pair =>
            contentText.includes(pair.replace(/\s+/g, "")) ||
            contentText.includes(pair)
        )
    ) {
        bonus += 0.05;
    } else if (
        queryYears.some(year =>
            containsTerm(contentText, year)
        )
    ) {
        bonus += 0.025;
    }

    /*
     * Token overlap kecil sebagai tie-breaker tambahan.
     */
    const stopwords = new Set([
        "apa", "apakah", "bagaimana", "kapan", "berapa", "yang",
        "di", "ke", "dari", "dan", "atau", "untuk", "pada", "dalam",
        "semester", "jadwal", "universitas", "kampus", "ini", "itu"
    ]);

    const queryTokens = [
        ...new Set(
            matchedQuery
                .replace(/[^a-z0-9\s]/g, " ")
                .split(/\s+/)
                .filter(token =>
                    token.length >= 3 &&
                    !stopwords.has(token)
                )
        )
    ];

    let tokenHits = 0;

    for (const token of queryTokens) {
        if (containsTerm(contentText, token)) {
            tokenHits++;
        }
    }

    if (queryTokens.length > 0) {
        bonus += Math.min(
            tokenHits * 0.015,
            0.075
        );
    }

    const baseScore = hasSimilarity
        ? Number(item.similarity)
        : (isCalendarLike || matchedAnyTopic ? 0.56 : 0.30);

    return baseScore + bonus;
}

/*
 * Fungsi: stripFacultySpans, detectFacultiesInText, detectProgramsInText,
 *         detectSemestersInText, extractAcademicEntities
 * Kegunaan: Kumpulan helper ekstraksi entitas akademik (fakultas, program studi,
 * nomor/romawi semester, dan tahun ajaran) dari query user maupun isi chunk
 * untuk mendukung penilaian relevansi terstruktur.
 */
function stripFacultySpans(text) {
    return String(text || "").replace(
        /\bfakultas\s+[a-z\s]+?(?=\s+(?:di|pada|universitas|umb|unj|trisakti|usakti|mercu|apa|berapa|yang|ada|dan\s+program|program|jurusan|semester)|$)/gi,
        " "
    );
}

function detectFacultiesInText(text) {
    const normalized = normalizeIntentText(text).replace(/[_-]+/g, " ");
    const groups = [];
    const seenCanonicals = new Set();

    const addGroup = (canonical, extraAliases = []) => {
        const cleanCanonical = normalizeText(canonical);
        if (!cleanCanonical || seenCanonicals.has(cleanCanonical)) {
            return;
        }
        seenCanonicals.add(cleanCanonical);
        const aliases = [cleanCanonical, ...extraAliases.map(a => normalizeText(a))];
        for (const [acronym, fullName] of Object.entries(FACULTY_ACRONYM_MAP)) {
            if (fullName === cleanCanonical) {
                aliases.push(acronym);
            }
        }
        if (cleanCanonical === "fakultas teknik") {
            aliases.push("ft");
        }
        groups.push({
            canonical: cleanCanonical,
            aliases: [...new Set(aliases.filter(Boolean))]
        });
    };

    for (const [acronym, fullName] of Object.entries(FACULTY_ACRONYM_MAP)) {
        if (containsTerm(normalized, acronym) || containsTerm(normalized, fullName)) {
            addGroup(fullName, [acronym]);
        }
    }

    if (containsTerm(normalized, "ft") && /\b(?:fakultas|program studi|jurusan|di|dari|umb|unj|trisakti)\b/.test(normalized)) {
        addGroup("fakultas teknik", ["ft"]);
    }

    const facultyRegex = /\bfakultas\s+([a-z\s]{3,55}?)(?=\s+(?:di|pada|universitas|umb|unj|trisakti|usakti|mercu|apa|berapa|yang|ada|dan\s+program|program|jurusan|semester)|[,.;:?!]|$)/gi;
    for (const match of normalized.matchAll(facultyRegex)) {
        const tail = match[1].trim();
        if (
            tail &&
            !/^(?:di|pada|yang|apa|berapa|ada|dan|atau|untuk|dari|ke|mana|ini|itu|tersebut|universitas|umb|unj|trisakti|usakti|mercu)\b/.test(tail)
        ) {
            addGroup(`fakultas ${tail}`);
        }
    }

    return groups;
}

function detectProgramsInText(text) {
    const normalized = normalizeIntentText(text).replace(/[_-]+/g, " ");
    let cleanText = stripFacultySpans(normalized);
    const groups = [];
    const seenCanonicals = new Set();

    const addGroup = (canonical, aliases) => {
        if (seenCanonicals.has(canonical)) {
            return;
        }
        seenCanonicals.add(canonical);
        groups.push({
            canonical,
            aliases: [...new Set(aliases)]
        });
    };

    for (const group of PROGRAM_ALIAS_GROUPS) {
        const matchedAlias = group.find(alias => containsTerm(cleanText, alias));
        if (matchedAlias) {
            addGroup(group[0], group);
            // Hilangkan span terpanjang yang sudah cocok agar sub-frasa
            // seperti "kedokteran" tidak ikut memicu "kedokteran gigi".
            for (const alias of group) {
                cleanText = cleanText.replace(
                    new RegExp(`(?<!\\w)${escapeRegex(alias)}(?!\\w)`, "gi"),
                    " "
                );
            }
        }
    }

    const explicitProdiRegex = /\b(?:program studi|jurusan)\s+([a-z\s]{3,45}?)(?=\s+(?:di|pada|fakultas|semester|universitas|umb|unj|trisakti|usakti|mercu|apa|berapa|yang|ada)|[,.;:?!]|$)/gi;
    for (const match of cleanText.matchAll(explicitProdiRegex)) {
        const candidate = match[1].trim();
        if (
            candidate &&
            !/^(?:di|pada|yang|apa|berapa|ada|dan|atau|untuk|dari|ke|mana|ini|itu|tersebut|universitas|umb|unj|trisakti|usakti|mercu)\b/.test(candidate)
        ) {
            addGroup(candidate, [candidate]);
        }
    }

    return groups;
}

function detectSemestersInText(text) {
    const normalized = normalizeIntentText(text);
    const infos = [];
    const seenNumbers = new Set();

    const semRegex = /\bsemester\s*(?:[:\-]?\s*)?(1[0-2]|[1-9]|i{1,3}|iv|vi{0,3}|ix|xi{0,2})\b/gi;
    for (const match of normalized.matchAll(semRegex)) {
        const raw = match[1].toLowerCase();
        const number = SEMESTER_ROMAN_MAP[raw] ? raw : ROMAN_TO_SEMESTER_NUMBER[raw];
        const roman = number ? SEMESTER_ROMAN_MAP[number] : null;
        if (number && !seenNumbers.has(number)) {
            seenNumbers.add(number);
            infos.push({ number, roman });
        }
    }

    return infos;
}

function extractAcademicEntities(query) {

    const text = normalizeUserColloquialQuery(query);

    const facultyGroups = detectFacultiesInText(text);
    const programGroups = detectProgramsInText(text);
    const semesterInfos = detectSemestersInText(text);

    const yearMatches = text.match(/\b20\d{2}(?:\s*\/\s*20\d{2})?\b/g) || [];

    return {
        faculties: facultyGroups.map(group => group.canonical),
        programs: programGroups.map(group => group.canonical),
        semesters: semesterInfos.map(info => `semester ${info.number}`),
        years: [...new Set(yearMatches)],
        terms: [],
        facultyGroups,
        programGroups,
        semesterInfos
    };
}

/*
 * Fungsi: chunkMatchesProgramGroup, chunkMatchesFacultyGroup, chunkMatchesSemesterInfo
 * Kegunaan: Helper untuk mengecek apakah chunk mengandung entitas prodi,
 * fakultas, atau nomor semester yang cocok dengan permintaan pengguna.
 */
function chunkMatchesProgramGroup(contentText, metadataText, group) {
    const cleanContent = stripFacultySpans(contentText);
    const cleanMeta = stripFacultySpans(metadataText);
    return group.aliases.some(alias =>
        containsTerm(cleanContent, alias) || containsTerm(cleanMeta, alias)
    );
}

function chunkMatchesFacultyGroup(contentText, metadataText, group) {
    return group.aliases.some(alias =>
        containsTerm(contentText, alias) || containsTerm(metadataText, alias)
    );
}

function chunkMatchesSemesterInfo(contentText, info) {
    const pattern = new RegExp(
        `\\b(?:semester|smt\\.?)\\s*(?:[:\\-]?\\s*)?(?:${info.number}|${info.roman})\\b`,
        "i"
    );
    return pattern.test(contentText);
}

/*
 * Fungsi: calculateStructuredRelevanceScore(query, item, intent, category, contextInfo)
 * Kegunaan: Menghitung skor reranking untuk pertanyaan non-kalender (kurikulum,
 * direktori fakultas/prodi, syarat kelulusan, definisi, persyaratan, prosedur).
 * Memberi bonus jika fakultas/prodi/semester cocok dan penalti jika beda entitas.
 */
function calculateStructuredRelevanceScore(
    query,
    item,
    intent,
    category,
    contextInfo = {}
) {

    const contentText = normalizeText(String(item?.content || ""));
    const metadataText = normalizeText([
        item?.metadata?.filename,
        item?.metadata?.category,
        item?.metadata?.document_type
    ].filter(Boolean).join(" ")).replace(/[_-]+/g, " ");

    const hasSimilarity =
        item?.similarity !== null &&
        item?.similarity !== undefined &&
        !Number.isNaN(Number(item.similarity));

    const entities = contextInfo.entities || extractAcademicEntities(query);
    const isCourseList = contextInfo.isCourseList ?? isCourseListQuestion(query);
    const isDirectory = contextInfo.isDirectory ?? (isInstitutionDirectoryQuestion(query) && !isCourseList);
    const isGraduation = contextInfo.isGraduation ?? isGraduationQuestion(query);

    let bonus = 0;
    let hasPositiveTargetSignal = false;

    // 1. Kecocokan fakultas (termasuk akronim seperti FIKOM <-> Fakultas Ilmu Komunikasi)
    if (entities.facultyGroups.length > 0) {
        const matchedRequestedFaculty = entities.facultyGroups.some(group =>
            chunkMatchesFacultyGroup(contentText, metadataText, group)
        );
        if (matchedRequestedFaculty) {
            bonus += 0.22;
            hasPositiveTargetSignal = true;
        } else {
            const chunkFaculties = detectFacultiesInText(`${contentText} ${metadataText}`);
            if (chunkFaculties.length > 0) {
                bonus -= 0.16;
            }
        }
    }

    // 2. Kecocokan program studi (termasuk alias & pewarisan halaman sebelumnya)
    if (entities.programGroups.length > 0) {
        const matchedRequestedProgram = entities.programGroups.some(group =>
            chunkMatchesProgramGroup(contentText, metadataText, group)
        );
        if (matchedRequestedProgram) {
            bonus += 0.22;
            hasPositiveTargetSignal = true;
        } else if (contextInfo.adjacentProgramChunkIds?.has(item?.chunk_id)) {
            bonus += 0.14;
            hasPositiveTargetSignal = true;
        } else {
            const chunkPrograms = detectProgramsInText(`${contentText} ${metadataText}`);
            if (chunkPrograms.length > 0) {
                bonus -= 0.22;
            }
        }
    }

    // 3. Kecocokan semester (angka & romawi) + penalti jika chunk membahas semester lain saja
    if (entities.semesterInfos.length > 0) {
        const matchedRequestedSemester = entities.semesterInfos.some(info =>
            chunkMatchesSemesterInfo(contentText, info)
        );
        if (matchedRequestedSemester) {
            bonus += 0.24;
            hasPositiveTargetSignal = true;
        } else {
            const chunkSemesters = detectSemestersInText(contentText);
            if (chunkSemesters.length > 0) {
                bonus -= 0.18;
            }
        }
    }

    for (const year of entities.years) {
        if (contentText.includes(year.replace(/\s+/g, "")) || containsTerm(contentText, year)) {
            bonus += 0.05;
        }
    }

    // 4. Pertanyaan direktori fakultas/prodi
    if (isDirectory) {
        const queryIntentNorm = normalizeIntentText(query);
        const asksFacultyOnly =
            containsTerm(queryIntentNorm, "fakultas") &&
            !/\b(?:program studi|jurusan)\b/.test(queryIntentNorm);

        const fakultasCount = (contentText.match(/\bfakultas\b/g) || []).length;
        const prodiCount = (contentText.match(/\b(?:program studi|prodi|jurusan|sarjana|magister|doktor|diploma|s1|d3|d4|s2|s3)\b/g) || []).length;

        if (fakultasCount > 0) bonus += 0.04;
        if (prodiCount > 0 && !asksFacultyOnly) bonus += 0.05;

        if (asksFacultyOnly) {
            if (fakultasCount >= 2) {
                bonus += Math.min(fakultasCount * 0.04, 0.24);
                hasPositiveTargetSignal = true;
            }
        } else if (fakultasCount >= 3 || prodiCount >= 4) {
            bonus += Math.min((fakultasCount + prodiCount) * 0.025, 0.20);
            hasPositiveTargetSignal = true;
        }

        if (
            /\b(?:cuti|sanksi|pelanggaran|tagihan|pembayaran|skorsing|drop out)\b/.test(contentText) &&
            fakultasCount < 2 &&
            prodiCount < 3
        ) {
            bonus -= 0.06;
        }
    }

    // 5. Pertanyaan daftar/jumlah mata kuliah
    if (isCourseList) {
        if (/\bmata kuliah\b|\bmatakuliah\b|\bkurikulum\b/.test(contentText)) {
            bonus += 0.06;
        }
        const sksOrCodeHits =
            (contentText.match(/\bsks\b/g) || []).length +
            (contentText.match(/\b[a-z]{1,5}\d{3,6}\b/g) || []).length;
        if (sksOrCodeHits >= 2) {
            bonus += Math.min(sksOrCodeHits * 0.015, 0.08);
            hasPositiveTargetSignal = true;
        }
    }

    // 6. Kelulusan: prioritaskan syarat kelulusan / yudisium / beban & masa studi,
    // jangan sampai chunk tugas akhir saja mengalahkan ketentuan kelulusan umum.
    if (isGraduation) {
        const coreGraduationTerms = [
            "syarat kelulusan",
            "persyaratan kelulusan",
            "ketentuan kelulusan",
            "dinyatakan lulus",
            "syarat lulus",
            "yudisium",
            "beban studi",
            "masa studi",
            "lama studi",
            "tepat waktu",
            "predikat kelulusan",
            "wisuda",
            "ipk",
            "sks"
        ];
        const graduationHits = coreGraduationTerms
            .filter(term => containsTerm(contentText, term))
            .length;

        if (graduationHits > 0) {
            bonus += Math.min(graduationHits * 0.048, 0.28);
            hasPositiveTargetSignal = true;
        }

        const queryAsksThesis = /\b(?:tugas akhir|skripsi|tesis|disertasi)\b/.test(
            normalizeIntentText(query)
        );
        const hasGeneralGraduationRule =
            /\b(?:syarat kelulusan|persyaratan kelulusan|ketentuan kelulusan|dinyatakan lulus|yudisium|masa studi|tepat waktu)\b/.test(contentText);

        if (!queryAsksThesis && !hasGeneralGraduationRule) {
            if (/\blulus mata kuliah\b/.test(contentText)) {
                bonus -= 0.10;
            }
            if (/\b(?:tugas akhir|skripsi)\b/.test(contentText)) {
                bonus -= 0.10;
            }
        }
    }

    // Definisi harus mengutamakan chunk yang benar-benar menjelaskan istilah.
    if (intent === "definition") {
        const definitionHits = [
            "adalah", "merupakan", "pengertian", "definisi", "yang dimaksud"
        ].filter(term => contentText.includes(term)).length;
        bonus += Math.min(definitionHits * 0.025, 0.10);
        if (metadataText.includes("panduan")) bonus += 0.02;
    }

    // Requirements/procedure juga diberi bonus ringan pada panduan akademik/KRS.
    if (intent === "requirements" && /panduan/.test(metadataText)) bonus += 0.03;
    if (intent === "procedure" && /panduan/.test(metadataText)) bonus += 0.03;

    const baseScore = hasSimilarity
        ? Number(item.similarity)
        : (hasPositiveTargetSignal ? 0.56 : 0.30);

    return baseScore + bonus;
}


/*
 * Fungsi: rerankRetrievalMatches(query, matches, intent, category)
 * Kegunaan: FUNGSI UTAMA RERANKING.
 * Mengurutkan ulang seluruh kandidat chunk dari skor tertinggi ke terendah:
 *   - Jika pertanyaan jadwal Kalender Akademik -> pakai calculateCalendarRelevanceScore()
 *   - Selain itu -> pakai calculateStructuredRelevanceScore() + pewarisan halaman
 *     lanjutan prodi (halaman berikutnya dalam dokumen yang sama).
 */
function rerankRetrievalMatches(
    query,
    matches,
    intent,
    category
) {

    if (!Array.isArray(matches)) {
        return [];
    }

    const isCalendarQuestion =
        intent === "schedule" &&
        category === "KALENDER AKADEMIK";

    if (!isCalendarQuestion) {
        const entities = extractAcademicEntities(query);
        const isCourseList = isCourseListQuestion(query);
        const isDirectory = isInstitutionDirectoryQuestion(query) && !isCourseList;
        const isGraduation = isGraduationQuestion(query);

        // Bangun indeks halaman yang langsung cocok dengan program studi target
        // agar chunk halaman berikutnya dalam dokumen yang sama (tanpa header prodi)
        // tetap dapat dikenali selama tidak menyebut program studi lain.
        const directProgramPages = new Set();
        const adjacentProgramChunkIds = new Set();

        if (entities.programGroups.length > 0) {
            for (const item of matches) {
                const cText = normalizeText(String(item?.content || ""));
                const mText = normalizeText([
                    item?.metadata?.filename,
                    item?.metadata?.category,
                    item?.metadata?.document_type
                ].filter(Boolean).join(" ")).replace(/[_-]+/g, " ");

                if (entities.programGroups.some(group => chunkMatchesProgramGroup(cText, mText, group))) {
                    const inst = String(item?.metadata?.institution_code || item?._retrieval_institution || "").toUpperCase();
                    const filename = String(item?.metadata?.filename || "");
                    const page = Number(item?.metadata?.page_number);
                    if (filename && Number.isFinite(page)) {
                        directProgramPages.add(`${inst}|${filename}|${page}`);
                    }
                }
            }

            for (const step of [1, 2]) {
                for (const item of matches) {
                    const cText = normalizeText(String(item?.content || ""));
                    const mText = normalizeText([
                        item?.metadata?.filename,
                        item?.metadata?.category,
                        item?.metadata?.document_type
                    ].filter(Boolean).join(" ")).replace(/[_-]+/g, " ");

                    if (detectProgramsInText(`${cText} ${mText}`).length === 0) {
                        const inst = String(item?.metadata?.institution_code || item?._retrieval_institution || "").toUpperCase();
                        const filename = String(item?.metadata?.filename || "");
                        const page = Number(item?.metadata?.page_number);
                        if (
                            filename &&
                            Number.isFinite(page) &&
                            (
                                directProgramPages.has(`${inst}|${filename}|${page}`) ||
                                directProgramPages.has(`${inst}|${filename}|${page - 1}`)
                            )
                        ) {
                            adjacentProgramChunkIds.add(item.chunk_id);
                            if (step === 1) {
                                directProgramPages.add(`${inst}|${filename}|${page}`);
                            }
                        }
                    }
                }
            }
        }

        const contextInfo = {
            entities,
            isCourseList,
            isDirectory,
            isGraduation,
            adjacentProgramChunkIds
        };

        return matches
            .map(item => ({
                ...item,
                _retrieval_score:
                    calculateStructuredRelevanceScore(
                        query,
                        item,
                        intent,
                        category,
                        contextInfo
                    )
            }))
            .sort((a, b) => {
                const scoreDifference =
                    (b._retrieval_score || 0) - (a._retrieval_score || 0);

                if (scoreDifference !== 0) return scoreDifference;

                return (b.similarity || 0) - (a.similarity || 0);
            });
    }

    return matches
        .map(item => ({
            ...item,
            _retrieval_score:
                calculateCalendarRelevanceScore(
                    query,
                    item
                )
        }))
        .sort((a, b) => {

            const scoreDifference =
                (b._retrieval_score || 0) -
                (a._retrieval_score || 0);

            if (scoreDifference !== 0) {
                return scoreDifference;
            }

            return (
                (b.similarity || 0) -
                (a.similarity || 0)
            );
        });
}

/* =========================================================
   BAGIAN 9: SAFE JSON HELPER
   Fungsi: Parsing teks respons HTTP menjadi JSON secara aman
   agar tidak crash dengan pesan error yang membingungkan.
========================================================= */

/*
 * Fungsi: safeJson(response)
 * Kegunaan: Membaca response.text() lalu JSON.parse(); melempar error
 * informatif berisi 500 karakter pertama jika respons bukan JSON valid.
 */
async function safeJson(response) {

    const text =
        await response.text();

    try {
        return JSON.parse(text);
    } catch {
        throw new Error(
            `Response bukan JSON: ${text.slice(0, 500)}`
        );
    }
}

/* =========================================================
   BAGIAN 10: SUPABASE LOGGING, HELPER FORMAT, PDF & RETRIEVAL PIPELINE
   Fungsi: Mencatat log ke tabel telegram_chat_logs, parsing status &
   sumber jawaban LLM, format HTML & split pesan Telegram, kirim file
   PDF langsung, cek klarifikasi kampus, dan jalankan pipeline retrieval.
========================================================= */

/*
 * Fungsi: saveChatLog(env, data)
 * Kegunaan: Mengirim (POST) satu baris aktivitas percakapan chatbot ke tabel
 * `telegram_chat_logs` di Supabase lewat REST API (dipakai untuk monitoring).
 */
async function saveChatLog(env, data) {
    const baseUrl = env.SUPABASE_URL.replace(/\/+$/, "");

    const payload = {
        question: data.question || null,
        institution: data.institution || null,
        category: data.category || "general",
        intent: data.intent || "general",
        status: data.status || "success",
        answer: data.answer || null,
        source_file: data.source_file || null,
        retrieval_count: data.retrieval_count || 0,
        response_time_ms: data.response_time_ms ?? null,
        error_message: data.error_message || null
    };

    console.log("========== SUPABASE LOGGING ==========");
    console.log("LOG PAYLOAD:", JSON.stringify(payload));

    const response = await fetch(
        `${baseUrl}/rest/v1/telegram_chat_logs`,
        {
            method: "POST",
            headers: {
                apikey: env.SUPABASE_SECRET_KEY,
                Authorization: `Bearer ${env.SUPABASE_SECRET_KEY}`,
                "Content-Type": "application/json",
                Prefer: "return=minimal"
            },
            body: JSON.stringify(payload)
        }
    );

    const responseText = await response.text();

    console.log("SUPABASE LOG STATUS:", response.status);
    console.log("SUPABASE LOG RESPONSE:", responseText);

    if (!response.ok) {
        throw new Error(
            `Supabase logging error ${response.status}: ${responseText}`
        );
    }

    console.log("SUPABASE LOG INSERT BERHASIL");

    return {
        success: true,
        status: response.status
    };
}


/* =========================================================
   10b. HELPER PERBAIKAN (H1, H3, H4)
   Ditambahkan sebagai fungsi baru. Fungsi lama tidak diubah.
========================================================= */

/* ---------------------------------------------------------
   H3: penanda status jawaban + format sumber + status log
--------------------------------------------------------- */

/*
 * Status log untuk jawaban "informasi tidak ditemukan".
 * Jika tabel/dashboard hanya mengenal "success",
 * ubah nilainya menjadi "success" (perilaku lama).
 */
const LOG_STATUS_NOT_FOUND = "not_found";

/*
 * Fungsi: extractAnswerStatus(rawAnswer, maxSources)
 * Kegunaan: Memisahkan penanda internal dari jawaban mentah LLM:
 *   - Baris 1: [STATUS: FULL|PARTIAL|NONE]
 *   - Baris 2: [USED_SOURCES: 1, 3] atau [USED_SOURCES: NONE]
 * Validasi nomor sumber agar hanya sumber valid yang tampil ke user (fail-closed),
 * lalu menghapus tag internal tersebut agar jawaban yang tampil bersih.
 */
function extractAnswerStatus(rawAnswer, maxSources = 0) {

    const text =
        String(rawAnswer || "");

    const statusMatch =
        /\[\s*STATUS\s*:\s*(FULL|PARTIAL|NONE)\s*\]/i
            .exec(text);

    const sourcesMatch =
        /\[\s*USED_SOURCES\s*:\s*(NONE|[0-9]+(?:\s*,\s*[0-9]+)*)\s*\]/i
            .exec(text);

    const usedSourceIds = [];

    if (
        sourcesMatch &&
        sourcesMatch[1].toUpperCase() !== "NONE"
    ) {

        const parsedIds =
            sourcesMatch[1]
                .split(",")
                .map(value => Number(value.trim()))
                .filter(value =>
                    Number.isInteger(value) &&
                    value >= 1 &&
                    value <= maxSources
                );

        usedSourceIds.push(
            ...new Set(parsedIds)
        );
    }

    const answer =
        text
            .replace(
                /\[\s*STATUS\s*:\s*(FULL|PARTIAL|NONE)\s*\]/gi,
                ""
            )
            .replace(
                /\[\s*USED_SOURCES\s*:\s*(?:NONE|[0-9]+(?:\s*,\s*[0-9]+)*)\s*\]/gi,
                ""
            )
            .replace(
                /\s*\[\s*Sumber\s*\d+(?:\s*,\s*(?:Sumber\s*)?\d+)*\s*\]/gi,
                ""
            )
            .trim();

    const status =
        statusMatch
            ? statusMatch[1].toUpperCase()
            : "UNKNOWN";

    if (status === "NONE") {
        usedSourceIds.length = 0;
    }

    return {
        answer,
        status,
        usedSourceIds
    };
}


/*
 * Fungsi: formatDocumentTitle, formatPageRanges, formatSourceList
 * Kegunaan: Mengubah nama file PDF mentah menjadi judul rapi dan menggabungkan
 * nomor halaman berurutan jadi rentang ringkas (mis. "• Buku Saku KRS UNJ — hal. 2–6").
 */
const DOCUMENT_DISPLAY_TITLES = {
    "Buku_Panduan_Akademik_UMB.pdf": "Buku Panduan Akademik UMB",
    "Buku_Kalender_Akademik_UMB.pdf": "Kalender Akademik UMB",
    "Panduan_KRS_UMB_SIA_Final_Siap_Pakai.pdf": "Panduan Pengisian KRS UMB (SIA)",
    "Buku_Panduan_Akademik_UNJ.pdf": "Buku Pedoman Akademik UNJ",
    "Kalender_Akademik_UNJ.pdf": "Kalender Akademik UNJ",
    "Buku_Panduan_KRS_UNJ.pdf": "Buku Saku Pengisian KRS UNJ",
    "Buku_Panduan_Akademik_TRISAKTI.pdf": "Pedoman Pendidikan Universitas Trisakti",
    "Kalender_Akademik_TRISAKTI.pdf": "Kalender Akademik Universitas Trisakti",
    "Buku_Panduan_KRS_TRISAKTI.pdf": "Panduan Pengisian KRS Trisakti"
};

function formatDocumentTitle(filename) {
    const raw = String(filename || "").trim();
    if (!raw) {
        return "Dokumen Akademik";
    }
    if (DOCUMENT_DISPLAY_TITLES[raw]) {
        return DOCUMENT_DISPLAY_TITLES[raw];
    }
    return raw
        .replace(/\.pdf$/i, "")
        .replace(/[_-]+/g, " ")
        .replace(/\s+/g, " ")
        .trim();
}

function formatPageRanges(sortedPages) {
    const numeric = [];
    const other = [];

    for (const p of sortedPages || []) {
        if (typeof p === "number" && Number.isFinite(p)) {
            numeric.push(p);
        } else if (p !== undefined && p !== null && String(p).trim()) {
            other.push(String(p).trim());
        }
    }

    const ranges = [];
    let i = 0;
    while (i < numeric.length) {
        const start = numeric[i];
        let end = start;
        while (i + 1 < numeric.length && numeric[i + 1] === end + 1) {
            end = numeric[i + 1];
            i++;
        }
        ranges.push(start === end ? String(start) : `${start}–${end}`);
        i++;
    }

    return [...ranges, ...other].join(", ");
}


/*
 * Satu baris per dokumen, judul dirapikan, halaman digabung menjadi rentang ringkas.
 * Contoh: "• Buku Saku Pengisian KRS UNJ — _hal. 2–6_"
 */
function formatSourceList(sources) {

    const pagesByFile =
        new Map();

    for (const source of sources || []) {

        const file =
            source.filename ||
            "Dokumen tidak diketahui";

        if (!pagesByFile.has(file)) {
            pagesByFile.set(file, new Set());
        }

        const page =
            source.page_number;

        if (
            page !== undefined &&
            page !== null &&
            page !== ""
        ) {

            pagesByFile
                .get(file)
                .add(
                    Number.isNaN(Number(page))
                        ? String(page)
                        : Number(page)
                );
        }
    }

    return [...pagesByFile.entries()]
        .map(([file, pages]) => {

            const sorted =
                [...pages].sort((a, b) => {

                    if (
                        typeof a === "number" &&
                        typeof b === "number"
                    ) {
                        return a - b;
                    }

                    return String(a)
                        .localeCompare(String(b));
                });

            const displayTitle = formatDocumentTitle(file);
            const pageText = formatPageRanges(sorted);

            return pageText
                ? `• ${displayTitle} — _hal. ${pageText}_`
                : `• ${displayTitle}`;
        })
        .join("\n");
}


/* =========================================================
   BAGIAN 10C: TELEGRAM PRESENTATION HELPERS
   Fungsi: Memformat teks Markdown dari LLM ke HTML Telegram
   dan memecah pesan panjang agar tidak melebihi batas Telegram.
========================================================= */

/*
 * Fungsi: formatTelegramHTML(text)
 * Kegunaan: Mengonversi Markdown sederhana (**bold**, _italic_, `code`, bullet)
 * dan penanda [[BLOCKQUOTE]] menjadi tag HTML resmi Telegram (<b>, <i>, <code>, <blockquote>)
 * sambil menjaga agar URL tetap bisa diklik dan karakter HTML di-escape dengan aman.
 */
function formatTelegramHTML(text) {
    if (!text) {
        return "";
    }

    let result = String(text).replace(/\r\n/g, "\n");

    // Hilangkan escape Markdown dari hasil LLM
    result = result.replace(/\\\*/g, "*");
    result = result.replace(/\\-/g, "-");
    result = result.replace(/\\(?=\n)/g, "");

    // Ubah heading Markdown (# Judul) menjadi bold jika LLM lupa aturan 13
    result = result.replace(/^[ \t]*#{1,6}[ \t]+(.+)$/gm, "**$1**");

    // Seragamkan bullet (* atau -) di awal baris menjadi •
    result = result.replace(/^[ \t]*[\*\-][ \t]+/gm, "• ");

    // Auto-badge SKS di ujung baris bullet jika belum dibungkus backtick
    result = result.replace(
        /^(• [^\n`]+?)[ \t]*(?:[—–\-]|\()[ \t]*(\d+\s*SKS)\)?[ \t]*$/gmi,
        "$1 — `$2`"
    );

    // Escape karakter HTML terlebih dahulu
    result = result
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");

    // Lindungi inline code (`...`) dengan placeholder sebelum konversi bold/italic
    // Kecuali URL/domain: jangan dibungkus <code> agar tetap bisa diklik sebagai link di Telegram
    const codeBlocks = [];
    const urlOrDomainPattern = /^(?:https?:\/\/\S+|[\w.-]+\.(?:ac\.id|co\.id|go\.id|or\.id|sch\.id|edu|com|id|org|net)(?:\/\S*)?)$/i;
    result = result.replace(/`([^`\n]+)`/g, (_match, inner) => {
        const trimmed = inner.trim();
        const idx = codeBlocks.length;
        if (urlOrDomainPattern.test(trimmed)) {
            codeBlocks.push(trimmed);
        } else {
            codeBlocks.push(`<code>${inner}</code>`);
        }
        return `@@CODE_${idx}@@`;
    });

    // Ubah Markdown bold (**...**) menjadi HTML bold (hanya dalam satu baris agar tag selalu seimbang)
    result = result.replace(
        /\*\*([^\n*]+(?:\*(?!\*)[^\n*]*)*)\*\*/g,
        "<b>$1</b>"
    );

    // Ubah Markdown italic (_..._) yang aman terhadap underscore di tengah kata/URL
    result = result.replace(
        /(?<![\w/])_([^_\n]+)_(?![\w/])/g,
        "<i>$1</i>"
    );

    // Bungkus bagian "⚠️ Catatan Penting" beserta paragraf penjelasannya ke dalam blockquote
    result = result.replace(
        /(^|\n)(⚠️[ \t]*<b>Catatan Penting<\/b>:?[ \t]*\n+(?:(?!\n\n|───|\[\[BLOCKQUOTE\]\]|\[\[EXPANDABLE\]\])[^\n]+(?:\n(?!\n|───|\[\[BLOCKQUOTE\]\]|\[\[EXPANDABLE\]\])[^\n]+)*))/g,
        "$1<blockquote>$2</blockquote>"
    );

    // Konversi marker blockquote internal milik sistem (untuk Sumber & Welcome card)
    result = result.replace(
        /\[\[BLOCKQUOTE\]\]([\s\S]*?)\[\[\/BLOCKQUOTE\]\]/g,
        "<blockquote>$1</blockquote>"
    );
    result = result.replace(
        /\[\[EXPANDABLE\]\]([\s\S]*?)\[\[\/EXPANDABLE\]\]/g,
        "<blockquote expandable>$1</blockquote>"
    );

    // Kembalikan placeholder inline code
    result = result.replace(/@@CODE_(\d+)@@/g, (_match, idx) => codeBlocks[Number(idx)] || "");

    // Rapikan baris kosong berlebih
    result = result.replace(/\n{3,}/g, "\n\n").trim();

    return result;
}

/*
 * Fungsi: splitTelegramMessage(text, maxLen = 3500)
 * Kegunaan: Memecah jawaban panjang (mis. daftar mata kuliah lengkap) menjadi
 * beberapa pesan berurutan di batas paragraf/baris agar tidak terkena batas
 * 4096 karakter Telegram dan tidak terpotong di tengah kalimat.
 */
function splitTelegramMessage(text, maxLen = 3500) {
    const clean = String(text || "").trim();
    if (!clean) {
        return [];
    }
    if (clean.length <= maxLen) {
        return [clean];
    }

    const parts = [];
    const paragraphs = clean.split(/\n{2,}/);
    let current = "";

    const pushCurrent = () => {
        if (current.trim()) {
            parts.push(current.trim());
            current = "";
        }
    };

    for (const para of paragraphs) {
        if (!para.trim()) {
            continue;
        }

        const candidate = current ? `${current}\n\n${para}` : para;
        if (candidate.length <= maxLen) {
            current = candidate;
            continue;
        }

        if (current) {
            pushCurrent();
        }

        if (para.length <= maxLen) {
            current = para;
            continue;
        }

        // Jika satu paragraf melebihi maxLen, pecah di batas baris (\n)
        const lines = para.split("\n");
        for (const line of lines) {
            const lineCandidate = current ? `${current}\n${line}` : line;
            if (lineCandidate.length <= maxLen) {
                current = lineCandidate;
                continue;
            }

            if (current) {
                pushCurrent();
            }

            if (line.length <= maxLen) {
                current = line;
            } else {
                // Fallback terakhir jika satu baris tunggal sangat panjang
                let remaining = line;
                while (remaining.length > maxLen) {
                    let cut = remaining.lastIndexOf(" ", maxLen);
                    if (cut < Math.floor(maxLen * 0.5)) {
                        cut = maxLen;
                    }
                    parts.push(remaining.slice(0, cut).trim());
                    remaining = remaining.slice(cut).trim();
                }
                current = remaining;
            }
        }
    }

    pushCurrent();
    return parts;
}


/* =========================================================
   BAGIAN 10D: TELEGRAM PDF DOCUMENT CATALOG & DETECTOR
   Fungsi: Menyimpan katalog 9 file PDF resmi (via Telegram file_id)
   serta mendeteksi apakah user meminta unduh/kirim dokumen PDF
   (bukan bertanya isi dokumen).
========================================================= */

// Katalog 9 PDF resmi (Panduan Akademik, Kalender Akademik, Panduan KRS x 3 kampus)
const TELEGRAM_PDF_CATALOG = {
    UMB: {
        panduan: {
            filename: "Buku_Panduan_Akademik_UMB.pdf",
            title: "Buku Panduan Akademik UMB (TA 2025/2026)",
            institution: "Universitas Mercu Buana",
            pages: "105 halaman",
            summary: "Profil UMB, daftar & akreditasi 6 fakultas dan 30 prodi, peraturan akademik (SKS, KRS, cuti, penilaian, kelulusan), kurikulum 15 prodi, serta ketentuan PMB.",
            file_id: "BQACAgUAAxkBAAICLWsRuoaXiitVLrSxTvNAxViLO5B0AAJqKwACtbKIVAABkj35fKPo5j0E"
        },
        kalender: {
            filename: "Buku_Kalender_Akademik_UMB.pdf",
            title: "Kalender Akademik UMB (TA 2026/2027)",
            institution: "Universitas Mercu Buana",
            pages: "1 halaman",
            summary: "Jadwal kegiatan akademik Reguler 1 & Reguler 2 untuk Semester Gasal, awal Semester Genap, dan Semester Antara TA 2026/2027.",
            file_id: "BQACAgUAAxkBAAICLGsRuobzIyRpXjVegfaEu-No9pScAAJoKwACtbKIVPCysfg_OLp9PQQ"
        },
        krs: {
            filename: "Panduan_KRS_UMB_SIA_Final_Siap_Pakai.pdf",
            title: "Panduan Pengisian KRS UMB (SIA)",
            institution: "Universitas Mercu Buana",
            pages: "2 halaman",
            summary: "Definisi KRS/IPS/IPK/SKS, 10 langkah pengisian KRS online melalui SIA UMB, daftar periksa KRS, dan kanal bantuan SIA.",
            file_id: "BQACAgUAAxkBAAICK2sRuobDs53LQVstw9opqjFxBvaNAAJmKwACtbKIVOB5qLd2GpdgPQQ"
        }
    },
    UNJ: {
        panduan: {
            filename: "Buku_Panduan_Akademik_UNJ.pdf",
            title: "Buku Pedoman Akademik UNJ (TA 2026/2027)",
            institution: "Universitas Negeri Jakarta",
            pages: "376 halaman",
            summary: "Sejarah, tata kelola & pejabat UNJ, ketentuan umum penyelenggaraan pendidikan, serta kurikulum lengkap 19 prodi Fakultas Ilmu Pendidikan (FIP).",
            file_id: "BQACAgUAAxkBAAICKGsRuoaILb2cBnY1AAExzqnnHZ1TegACZSsAArWyiFQxobiNkh4zMD0E"
        },
        kalender: {
            filename: "Kalender_Akademik_UNJ.pdf",
            title: "Kalender Akademik UNJ (TA 2026/2027)",
            institution: "Universitas Negeri Jakarta",
            pages: "1 halaman",
            summary: "SK Rektor UNJ No. 1390/UN39/HK.02/2026 berisi jadwal lengkap registrasi, KRS, perkuliahan, PTS/PAS, Semester Antara, PKM, sidang, dan wisuda TA 2026/2027.",
            file_id: "BQACAgUAAxkBAAICKWsRuoaM4NYVg14TxlHr-jYf59U_AAJpKwACtbKIVL0FX9FC63LzPQQ"
        },
        krs: {
            filename: "Buku_Panduan_KRS_UNJ.pdf",
            title: "Buku Saku Pengisian KRS UNJ",
            institution: "Universitas Negeri Jakarta",
            pages: "6 halaman",
            summary: "Pengertian KRS serta panduan visual langkah demi langkah mengisi, mencetak, dan membatalkan mata kuliah di SIAKAD UNJ.",
            file_id: "BQACAgUAAxkBAAICKmsRuoZSQPiu2D0rxdng_tIBtDN6AAJnKwACtbKIVC8sRFr-_A10PQQ"
        }
    },
    TRISAKTI: {
        panduan: {
            filename: "Buku_Panduan_Akademik_TRISAKTI.pdf",
            title: "Pedoman Penyelenggaraan Pendidikan Universitas Trisakti (TA 2026/2027)",
            institution: "Universitas Trisakti",
            pages: "209 halaman",
            summary: "Peraturan Rektor No. 20 Tahun 2026 tentang pedoman penyelenggaraan pendidikan, aturan akademik, evaluasi studi, dan kelulusan Universitas Trisakti.",
            file_id: "BQACAgUAAxkBAAICLmsRuoYzoSa4CGLJXiLZ84BGG4QaAAJtKwACtbKIVB94Pr3D8hfrPQQ"
        },
        kalender: {
            filename: "Kalender_Akademik_TRISAKTI.pdf",
            title: "Kalender Akademik Universitas Trisakti (TA 2026/2027)",
            institution: "Universitas Trisakti",
            pages: "4 halaman",
            summary: "Peraturan Rektor No. 10 Tahun 2026 berisi jadwal lengkap Semester Gasal, Genap, Antara, serta daftar hari libur nasional dan cuti bersama TA 2026/2027.",
            file_id: "BQACAgUAAxkBAAICMGsRuoZ31gjjB9JQNahuu11nRsmoAAJsKwACtbKIVEygZ_egTtZnPQQ"
        },
        krs: {
            filename: "Buku_Panduan_KRS_TRISAKTI.pdf",
            title: "Panduan Pengisian KRS Trisakti",
            institution: "Universitas Trisakti",
            pages: "14 halaman",
            summary: "Prasyarat dan panduan visual tata cara input KRS online secara berurutan.",
            file_id: "BQACAgUAAxkBAAICL2sRuoaQR9jpwjkcRnA2wSvAgTVEAAJrKwACtbKIVCVfAAEtQCmXyT0E"
        }
    }
};

function buildPdfCaption(doc) {
    const pagesBadge = doc.pages ? ` · \`${doc.pages}\`` : "";
    const summaryBlock = doc.summary
        ? `\n\n[[BLOCKQUOTE]]📌 **Ringkasan Isi**\n${doc.summary}[[/BLOCKQUOTE]]`
        : "";

    return (
        `📄 **${doc.title}**\n` +
        `🏫 _${doc.institution}_${pagesBadge}` +
        summaryBlock +
        `\n\n_Ketuk file di atas untuk membaca atau mengunduh._`
    );
}

function buildPdfGroupCaption(docs) {
    const institutions = [...new Set((docs || []).map(d => d.institution).filter(Boolean))];
    const instLabel = institutions.join(" & ") || "Universitas";
    const listLines = (docs || [])
        .map((d, idx) => `${idx + 1}. **${d.title}**${d.pages ? ` (\`${d.pages}\`)` : ""}`)
        .join("\n");

    return (
        `📚 **Paket Dokumen PDF Akademik**\n` +
        `🏫 _${instLabel}_ · \`${docs.length} dokumen\`\n\n` +
        `[[BLOCKQUOTE]]📌 **Daftar File Terlampir**\n${listLines}[[/BLOCKQUOTE]]\n\n` +
        `_Ketuk masing-masing file di atas untuk membaca atau mengunduh._`
    );
}

/*
 * Fungsi: isPdfDownloadRequest(text) & detectRequestedPdfTypes(text)
 * Kegunaan: Mendeteksi apakah user ingin mengunduh file PDF (mis. "minta PDF
 * kalender UNJ") dan menentukan jenis file yang diminta ("panduan", "kalender", "krs").
 */
function isPdfDownloadRequest(text) {
    const q = normalizeText(text);
    if (!q) {
        return false;
    }

    const hasExplicitFileWord = /\b(?:pdf|softfile|soft\s*copy|download|unduh|file\s+(?:buku|panduan|pedoman|kalender|krs|akademik|dokumen))\b/i.test(q);
    const hasSendDocumentVerb =
        /\b(?:kirim(?:kan|in)?|minta|bagi(?:kan|in)?|kasih|share|sediakan|berikan)\b/i.test(q) &&
        /\b(?:pdf|file|dokumen|buku\s+panduan|buku\s+pedoman|buku\s+saku|kalender\s+akademik|panduan\s+krs|pedoman\s+akademik)\b/i.test(q);

    const asksQuestionContent = /\b(?:apa\s+saja|kapan|bagaimana|siapa|berapa|syarat|ketentuan|aturan|langkah|tata\s+cara|jadwal)\b/i.test(q);
    if (asksQuestionContent && !/\b(?:pdf|file|download|unduh|softfile|soft\s*copy)\b/i.test(q)) {
        return false;
    }

    return hasExplicitFileWord || hasSendDocumentVerb;
}

function detectRequestedPdfTypes(text) {
    const q = normalizeText(text);
    const types = [];

    if (/\b(?:kalender)\b/i.test(q)) {
        types.push("kalender");
    }
    if (/\b(?:krs|rencana\s+studi)\b/i.test(q)) {
        types.push("krs");
    }
    if (
        /\b(?:panduan\s+akademik|pedoman\s+akademik|pedoman\s+pendidikan|buku\s+panduan\s+akademik|buku\s+pedoman|kurikulum)\b/i.test(q) ||
        (/\b(?:panduan|pedoman|buku)\b/i.test(q) && types.length === 0)
    ) {
        types.push("panduan");
    }

    if (types.length === 0) {
        return ["panduan", "kalender", "krs"];
    }

    return [...new Set(types)];
}


/*
 * Fungsi: saveChatLogWithFallback(env, data)
 * Kegunaan: Wrapper untuk saveChatLog(); jika status "not_found" ditolak
 * constraint database, otomatis ulangi insert dengan status "success"
 * agar data log percakapan tidak hilang.
 */
async function saveChatLogWithFallback(env, data) {

    try {

        return await saveChatLog(env, data);

    } catch (error) {

        if (data.status !== LOG_STATUS_NOT_FOUND) {
            throw error;
        }

        console.error(
            "LOG: status not_found ditolak, ulangi dengan success:",
            error?.message
        );

        return await saveChatLog(
            env,
            {
                ...data,
                status: "success"
            }
        );
    }
}


/* ---------------------------------------------------------
   H4: klarifikasi jika universitas tidak disebut
--------------------------------------------------------- */

const CLARIFICATION_INTENTS = [
    "procedure",
    "requirements",
    "schedule",
    "consequence"
];

const CLARIFICATION_CATEGORIES = [
    "PANDUAN KRS",
    "KALENDER AKADEMIK"
];

/*
 * Kata yang menandakan pertanyaan spesifik per universitas
 * (struktur organisasi / program studi).
 */
const CLARIFICATION_ENTITY_PATTERNS = [
    /\bprodi\b/,
    /\bprogram studi\b/,
    /\bjurusan\b/,
    /\bfakultas\b/,
    /\bmata kuliah\b/,
    /\bmatkul\b/,
    /\bdekan\b/,
    /\bwadek\b/,
    /\brektor\b/,
    /\bkaprodi\b/
];

const CLARIFICATION_MESSAGE =
    "Jawaban untuk pertanyaan ini bisa berbeda di setiap universitas, " +
    "dan saya belum menemukan nama universitasnya.\n\n" +
    "Silakan tulis ulang pertanyaan Anda dengan menyebut universitasnya " +
    "(UMB, UNJ, atau Trisakti).\n\n" +
    "Contoh: Kapan jadwal pengisian KRS di UMB?";

/*
 * Fungsi: needsInstitutionClarification({...})
 * Kegunaan: Mengecek apakah bot harus meminta klarifikasi nama kampus ke user.
 * Mengembalikan true jika kampus belum disebut padahal pertanyaan bergantung
 * pada aturan tiap universitas (mis. jadwal, prosedur, syarat, prodi/matkul).
 * Pengecualian: pertanyaan definisi umum ("apa itu KRS") tidak butuh klarifikasi.
 */
function needsInstitutionClarification({
    institutionCode,
    detectedInstitutions,
    question,
    intent,
    category
}) {

    if (institutionCode) {
        return false;
    }

    if (detectedInstitutions.length > 0) {
        return false;
    }

    /*
     * Pertanyaan definisi (mis. "apa itu KRS") bersifat umum,
     * tidak perlu menanyakan universitas.
     */
    if (intent === "definition") {
        return false;
    }

    const text =
        normalizeText(question);

    return (
        CLARIFICATION_INTENTS.includes(intent) ||
        CLARIFICATION_CATEGORIES.includes(category) ||
        CLARIFICATION_ENTITY_PATTERNS.some(
            pattern => pattern.test(text)
        )
    );
}


/* ---------------------------------------------------------
   H1: ambil seluruh dokumen Panduan KRS satu universitas
   Dokumen KRS kecil (6-14 chunk) dan langkahnya tersebar
   per halaman, sehingga top-5 vector search tidak cukup.
   Hanya membaca (SELECT) lewat REST, tidak mengubah DB.
--------------------------------------------------------- */

/*
 * Fungsi: fetchKrsGuideChunks(env, baseUrl, institutionCode)
 * Kegunaan: Mengambil seluruh chunk dokumen "PANDUAN KRS" milik satu universitas
 * secara berurutan (berdasarkan nomor halaman) melalui Supabase REST API,
 * karena langkah pengisian KRS tersebar di beberapa halaman dan top-5 saja sering terpotong.
 */
async function fetchKrsGuideChunks(
    env,
    baseUrl,
    institutionCode
) {

    const query = [
        "select=" +
        encodeURIComponent(
            "chunk_id,content,metadata"
        ),

        encodeURIComponent("metadata->>institution_code") +
        "=" +
        encodeURIComponent(`eq.${institutionCode}`),

        encodeURIComponent("metadata->>category") +
        "=" +
        encodeURIComponent("ilike.panduan krs"),

        "limit=30"
    ].join("&");

    const response =
        await fetch(
            `${baseUrl}/rest/v1/academic_chunks?${query}`,
            {
                headers: {
                    apikey:
                        env.SUPABASE_SECRET_KEY,

                    Authorization:
                        `Bearer ${env.SUPABASE_SECRET_KEY}`
                }
            }
        );

    if (!response.ok) {

        throw new Error(
            `KRS guide fetch error ${response.status}: ` +
            `${await response.text()}`
        );
    }

    const rows =
        await response.json();

    if (!Array.isArray(rows)) {
        return [];
    }

    return rows
        .sort((a, b) => {

            const pageA =
                Number(a.metadata?.page_number);

            const pageB =
                Number(b.metadata?.page_number);

            if (
                !Number.isNaN(pageA) &&
                !Number.isNaN(pageB) &&
                pageA !== pageB
            ) {
                return pageA - pageB;
            }

            return String(a.chunk_id)
                .localeCompare(String(b.chunk_id));
        })
        .map(row => ({
            ...row,
            _retrieval_source: "krs_guide"
        }));
}


/* =========================================================
   BAGIAN 10E: SHARED RETRIEVAL PIPELINE (EMBEDDING + VECTOR SEARCH + SUPPLEMENT)
   Fungsi: Pipeline pencarian dokumen terpusat yang dipakai oleh
   endpoint /ask, /test-retrieval, dan /telegram-webhook.
   Alur: Klasifikasi -> Query Expansion -> Embedding BGE-M3 (1024d)
   -> Supabase RPC match_academic_chunks_bge_m3 + Supplement ->
   Deduplikasi -> Reranking -> Tarik halaman tetangga (direktori/kurikulum).
========================================================= */

/*
 * Fungsi: sanitizePostgrestToken, fetchAcademicChunksByFilter, fetchSupplementaryAcademicChunks
 * Kegunaan: Helper read-only ke tabel `academic_chunks` di Supabase REST untuk
 * menarik chunk tambahan (mis. dokumen Kalender Akademik & halaman berdekatan).
 */
function sanitizePostgrestToken(value) {

    return String(value || "")
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, " ")
        .replace(/\s+/g, " ")
        .trim();
}

async function fetchAcademicChunksByFilter(
    env,
    baseUrl,
    institutionCode,
    extraParams = [],
    limit = 25,
    sourceLabel = "supplement"
) {

    try {

        const queryParts = [
            "select=" + encodeURIComponent("chunk_id,content,metadata")
        ];

        if (institutionCode) {
            queryParts.push(
                encodeURIComponent("metadata->>institution_code") +
                "=" +
                encodeURIComponent(`eq.${institutionCode}`)
            );
        }

        for (const [key, value] of extraParams) {
            queryParts.push(
                encodeURIComponent(key) +
                "=" +
                encodeURIComponent(value)
            );
        }

        queryParts.push(`limit=${limit}`);

        const response = await fetch(
            `${baseUrl}/rest/v1/academic_chunks?${queryParts.join("&")}`,
            {
                headers: {
                    apikey: env.SUPABASE_SECRET_KEY,
                    Authorization: `Bearer ${env.SUPABASE_SECRET_KEY}`
                }
            }
        );

        if (!response.ok) {
            console.error(
                `Supplement fetch (${sourceLabel}) error ${response.status}:`,
                await response.text()
            );
            return [];
        }

        const rows = await response.json();

        if (!Array.isArray(rows)) {
            return [];
        }

        return rows.map(row => ({
            ...row,
            _retrieval_institution: institutionCode,
            _retrieval_source: sourceLabel
        }));

    } catch (error) {

        console.error(
            `Supplement fetch (${sourceLabel}) failed:`,
            error?.message
        );
        return [];
    }
}

async function fetchSupplementaryAcademicChunks({
    question,
    intent,
    category,
    institution,
    env,
    baseUrl
}) {

    if (!institution) {
        return [];
    }

    const tasks = [];
    const isCalendar = intent === "schedule" && category === "KALENDER AKADEMIK";

    if (isCalendar) {
        tasks.push(
            fetchAcademicChunksByFilter(
                env,
                baseUrl,
                institution,
                [[
                    "or",
                    "(metadata->>category.ilike.*kalender*,metadata->>filename.ilike.*kalender*)"
                ]],
                30,
                "calendar_supplement"
            )
        );
    }

    if (tasks.length === 0) {
        return [];
    }

    const batches = await Promise.all(tasks);
    return batches.flat();
}

/*
 * Fungsi: retrieveAcademicMatches({ question, retrievalInstitutions, env, baseUrl })
 * Kegunaan: FUNGSI INTI TAHAP RETRIEVAL.
 * Langkahnya:
 *   1. Klasifikasi intent & category + perluas query (expandAcademicRetrievalQuery)
 *   2. Buat vektor 1024 dimensi dengan Cloudflare Workers AI (@cf/baai/bge-m3)
 *   3. Panggil RPC Supabase `match_academic_chunks_bge_m3` per institusi (dengan filter_institution_code)
 *      secara paralel bersama penarikan suplemen kalender
 *   4. Gabung & deduplikasi berdasarkan chunk_id, lalu jalankan rerankRetrievalMatches()
 *   5. Khusus pertanyaan direktori/daftar matkul: tarik halaman tetangga (page-1..page+2) lalu rerank ulang
 */
async function retrieveAcademicMatches({
    question,
    retrievalInstitutions,
    env,
    baseUrl
}) {

    const intent = classifyIntent(question);
    const category = classifyCategory(question);
    const retrievalQuery = expandAcademicRetrievalQuery(question);

    const embeddingResult = await env.AI.run(
        "@cf/baai/bge-m3",
        {
            text: [
                retrievalQuery
            ]
        }
    );

    const queryEmbedding = embeddingResult.data?.[0];

    if (
        !queryEmbedding ||
        queryEmbedding.length !== 1024
    ) {
        throw new Error(
            "Embedding query tidak valid"
        );
    }

    const retrievalMatchCount = getRetrievalMatchCount(
        question,
        retrievalInstitutions.length
    );

    const [rpcBatches, supplementBatches] = await Promise.all([
        Promise.all(
            retrievalInstitutions.map(async (institution) => {

                console.log(
                    "ASK: Retrieval institution:",
                    institution || "ALL"
                );

                const rpcResponse = await fetch(
                    `${baseUrl}/rest/v1/rpc/match_academic_chunks_bge_m3`,
                    {
                        method: "POST",
                        headers: {
                            apikey: env.SUPABASE_SECRET_KEY,
                            Authorization: `Bearer ${env.SUPABASE_SECRET_KEY}`,
                            "Content-Type": "application/json"
                        },
                        body: JSON.stringify({
                            query_embedding: JSON.stringify(queryEmbedding),
                            match_count: retrievalMatchCount,
                            filter_institution_code: institution || null
                        })
                    }
                );

                if (!rpcResponse.ok) {
                    throw new Error(
                        `Supabase retrieval error ${rpcResponse.status}: ` +
                        `${await rpcResponse.text()}`
                    );
                }

                const matches = await rpcResponse.json();

                return (Array.isArray(matches) ? matches : []).map(item => ({
                    ...item,
                    _retrieval_institution: institution,
                    _retrieval_source: "rpc"
                }));
            })
        ),
        Promise.all(
            retrievalInstitutions.map(institution =>
                fetchSupplementaryAcademicChunks({
                    question,
                    intent,
                    category,
                    institution,
                    env,
                    baseUrl
                })
            )
        )
    ]);

    const rpcMatches = rpcBatches.flat();
    const supplementMatches = supplementBatches.flat();

    // Pertahankan hasil RPC terlebih dahulu agar nilai similarity asli tetap terjaga,
    // lalu tambahkan kandidat suplemen yang belum masuk top-K vector search.
    const dedupedByChunkId = new Map();
    for (const item of [...rpcMatches, ...supplementMatches]) {
        if (
            item?.chunk_id !== undefined &&
            item?.chunk_id !== null &&
            !dedupedByChunkId.has(item.chunk_id)
        ) {
            dedupedByChunkId.set(item.chunk_id, item);
        }
    }

    const mergedMatches = [...dedupedByChunkId.values()];
    let rerankedMatches = rerankRetrievalMatches(
        question,
        mergedMatches,
        intent,
        category
    );

    // 1) Untuk pertanyaan direktori pada satu institusi, tarik chunk lain pada
    //    halaman yang sama & halaman berdekatan dari top-1 (mis. hal. 11 C001-C004
    //    UMB, atau hal. 26-29 UNJ) tanpa menarik chunk acak dari dokumen lain.
    const isCourseList = isCourseListQuestion(question);
    const isDirectory = isInstitutionDirectoryQuestion(question) && !isCourseList;
    if (
        isDirectory &&
        retrievalInstitutions.length === 1 &&
        retrievalInstitutions[0] &&
        rerankedMatches.length > 0
    ) {
        const inst = retrievalInstitutions[0];
        const topItem = rerankedMatches[0];
        const filename = topItem?.metadata?.filename;
        const page = Number(topItem?.metadata?.page_number);

        if (filename && Number.isFinite(page)) {
            const pagesToFetch = new Set([page - 1, page, page + 1, page + 2]);
            // Jika top-2 berada di halaman tepat sebelum top-1 pada file yang sama
            // (mis. hal. 28 & 27 UNJ), ikutkan juga page - 2 (hal. 26).
            const secondItem = rerankedMatches[1];
            const secondPage = Number(secondItem?.metadata?.page_number);
            if (
                secondItem?.metadata?.filename === filename &&
                Number.isFinite(secondPage) &&
                secondPage === page - 1
            ) {
                pagesToFetch.add(page - 2);
            }

            const neighborTasks = [...pagesToFetch]
                .filter(targetPage => targetPage >= 1)
                .map(targetPage =>
                    fetchAcademicChunksByFilter(
                        env,
                        baseUrl,
                        inst,
                        [
                            ["metadata->>filename", `eq.${filename}`],
                            ["metadata->>page_number", `eq.${targetPage}`]
                        ],
                        6,
                        "directory_top1_adjacent"
                    )
                );

            const neighborBatches = await Promise.all(neighborTasks);
            let addedNeighbor = false;
            for (const item of neighborBatches.flat()) {
                if (
                    item?.chunk_id !== undefined &&
                    item?.chunk_id !== null &&
                    !dedupedByChunkId.has(item.chunk_id)
                ) {
                    dedupedByChunkId.set(item.chunk_id, item);
                    addedNeighbor = true;
                }
            }
            if (addedNeighbor) {
                rerankedMatches = rerankRetrievalMatches(
                    question,
                    [...dedupedByChunkId.values()],
                    intent,
                    category
                );
            }
        }
    }

    // 2) Untuk pertanyaan daftar mata kuliah dengan prodi spesifik pada satu
    //    institusi, tarik chunk lanjutan (page & page + 1) dari halaman kurikulum
    //    prodi yang ditemukan RPC (melewati Daftar Isi halaman awal <= 5).
    if (
        isCourseList &&
        retrievalInstitutions.length === 1 &&
        retrievalInstitutions[0] &&
        rerankedMatches.length > 0
    ) {
        const entities = extractAcademicEntities(question);
        if (entities.programGroups.length > 0) {
            const inst = retrievalInstitutions[0];
            const anchorItem = rerankedMatches.find(item => {
                const page = Number(item?.metadata?.page_number);
                if (!item?.metadata?.filename || !Number.isFinite(page) || page <= 5) {
                    return false;
                }
                const cText = normalizeText(String(item?.content || ""));
                const mText = normalizeText(String(item?.metadata?.filename || "")).replace(/[_-]+/g, " ");
                return entities.programGroups.some(group => chunkMatchesProgramGroup(cText, mText, group));
            });

            if (anchorItem) {
                const filename = anchorItem.metadata.filename;
                const page = Number(anchorItem.metadata.page_number);
                const pagesToFetch = [page - 2, page - 1, page, page + 1, page + 2]
                    .filter(targetPage => targetPage > 5);
                // Jika anchor hanya halaman pembuka pendek (mis. hal. 68 "Program Studi Sistem Informasi"),
                // ikutkan juga page + 3 tempat Semester akhir berada.
                if (String(anchorItem.content || "").length < 150) {
                    pagesToFetch.push(page + 3);
                }

                const courseTasks = pagesToFetch.map(targetPage =>
                    fetchAcademicChunksByFilter(
                        env,
                        baseUrl,
                        inst,
                        [
                            ["metadata->>filename", `eq.${filename}`],
                            ["metadata->>page_number", `eq.${targetPage}`]
                        ],
                        6,
                        "course_page_adjacent"
                    )
                );

                const courseBatches = await Promise.all(courseTasks);
                let addedCourse = false;
                for (const item of courseBatches.flat()) {
                    if (
                        item?.chunk_id !== undefined &&
                        item?.chunk_id !== null &&
                        !dedupedByChunkId.has(item.chunk_id)
                    ) {
                        dedupedByChunkId.set(item.chunk_id, item);
                        addedCourse = true;
                    }
                }
                if (addedCourse) {
                    rerankedMatches = rerankRetrievalMatches(
                        question,
                        [...dedupedByChunkId.values()],
                        intent,
                        category
                    );
                }
            }
        }
    }

    return {
        intent,
        category,
        retrievalQuery,
        matchCountRequested: retrievalMatchCount,
        rpcRetrievedCount: rpcMatches.length,
        supplementCount: supplementMatches.length,
        matches: rerankedMatches
    };
}
/* =========================================================
   BAGIAN 11: MAIN RAG FUNCTION (ORKESTRATOR UTAMA ASCA)
   Fungsi: Menjalankan alur penuh RAG dari awal hingga akhir:
   Validasi -> Deteksi Kampus, Intent & Category -> Cek Klarifikasi ->
   Retrieval & Reranking -> Tambah Panduan KRS utuh (jika perlu) ->
   Augmentation (Susun Context + 45 Aturan System Prompt) ->
   Generation (Gemini utama + failover Groq gpt-oss-20b, temp 0.1) ->
   Ekstrak Status & Sumber Terverifikasi -> Return JSON jawaban.
========================================================= */

/*
 * Fungsi: generateASCAAnswer(body, env, extra)
 * Kegunaan: Orkestrator utama pipeline RAG ASCA. Dipanggil oleh
 * endpoint /telegram-webhook maupun endpoint /ask.
 */
async function generateASCAAnswer(
    body,
    env,
    extra = {}
) {

    const startTime =
        Date.now();

    let question =
        body.question;

    let institutionCode =
        resolveInstitutionCode(body.institution_code);


    /* -----------------------------------------
       VALIDATE QUESTION
    ----------------------------------------- */

    if (
        !question ||
        typeof question !== "string"
    ) {
        throw new Error(
            "Question wajib diisi"
        );
    }

    question =
        question.trim();


    /* -----------------------------------------
      NATURAL LANGUAGE INSTITUTION DETECTION
   ----------------------------------------- */

    const detectedInstitutions =
        identifyCampuses(question);

    const detectedInstitution =
        detectedInstitutions.length === 0
            ? "unknown"
            : detectedInstitutions.length === 1
                ? detectedInstitutions[0]
                : "multiple";


    /*
     * Jika body tidak memberikan institution_code,
     * gunakan hasil natural language detection.
     */

    if (!institutionCode) {

        if (
            detectedInstitutions.length === 1
        ) {

            institutionCode =
                detectedInstitutions[0];
        }
    }

    /* -----------------------------------------
       INTENT
    ----------------------------------------- */

    const intent =
        classifyIntent(question);


    /* -----------------------------------------
       CATEGORY
    ----------------------------------------- */

    const category =
        classifyCategory(question);

    const courseListQuestion =
        isCourseListQuestion(question);


    console.log(
        "ASK: Question:",
        question
    );

    console.log(
        "ASK: Institution detected:",
        institutionCode
    );

    console.log(
        "ASK: Intent:",
        intent
    );

    console.log(
        "ASK: Category:",
        category
    );


    /* =======================================================
       H4. KLARIFIKASI UNIVERSITAS
       Jika universitas tidak disebut pada pertanyaan yang
       bergantung pada universitas, minta pengguna menyebutkannya
       (menghindari jawaban dari universitas yang salah).
    ======================================================= */

    if (
        needsInstitutionClarification({
            institutionCode,
            detectedInstitutions,
            question,
            intent,
            category
        })
    ) {

        console.log(
            "ASK: Clarification needed (institution not detected)"
        );

        return {

            success: true,

            question,

            institution_code:
                null,

            institution:
                null,

            intent,

            category,

            model:
                null,

            embedding_model:
                null,

            answer:
                CLARIFICATION_MESSAGE,

            answer_status:
                "CLARIFICATION",

            sources: [],

            retrieved_count: 0,

            needs_clarification:
                true,

            response_time_ms:
                Date.now() - startTime
        };
    }


    /* =======================================================
       1 & 2. EMBEDDING + RETRIEVAL + RERANKING
    ======================================================= */

    console.log(
        "ASK: Generating embedding and retrieving chunks"
    );

    const baseUrl =
        env.SUPABASE_URL.replace(
            /\/+$/,
            ""
        );

    const retrievalInstitutions =
        detectedInstitutions.length > 1
            ? detectedInstitutions
            : [
                institutionCode
                    ? institutionCode
                    : null
            ];

    const retrievalOutput =
        await retrieveAcademicMatches({
            question,
            retrievalInstitutions,
            env,
            baseUrl
        });

    console.log(
        "ASK: Retrieval query:",
        retrievalOutput.retrievalQuery
    );

    console.log(
        "ASK: Candidate counts (rpc/supplement/merged):",
        retrievalOutput.rpcRetrievedCount,
        retrievalOutput.supplementCount,
        retrievalOutput.matches.length
    );

    const prioritizeCalendarSources =
        intent === "schedule" &&
        category === "KALENDER AKADEMIK";

    let matches = retrievalOutput.matches;

    /*
     * Pertanyaan terstruktur membutuhkan konteks lebih luas.
     * Pertanyaan biasa tetap memakai batas konteks lama (10 chunk).
     */

    const expandedContextQuestion =
        retrievalInstitutions.length === 1 &&
        (
            courseListQuestion ||
            isInstitutionDirectoryQuestion(question) ||
            isGraduationQuestion(question)
        );

    const contextMatchLimit =
        expandedContextQuestion || prioritizeCalendarSources
            ? 12
            : 10;

    matches = matches.slice(0, contextMatchLimit);


    /* =======================================================
       H1. DOKUMEN PANDUAN KRS LENGKAP
       Untuk pertanyaan kategori PANDUAN KRS dengan satu
       universitas yang jelas, sertakan seluruh halaman panduan
       KRS universitas tersebut (berurutan) di depan konteks.
       Jika gagal, lanjut dengan hasil retrieval biasa.
    ======================================================= */

    if (
        category === "PANDUAN KRS" &&
        retrievalInstitutions.length === 1 &&
        retrievalInstitutions[0]
    ) {

        try {

            const krsChunks =
                await fetchKrsGuideChunks(
                    env,
                    baseUrl,
                    retrievalInstitutions[0]
                );

            if (krsChunks.length > 0) {

                const krsIds =
                    new Set(
                        krsChunks.map(
                            chunk => chunk.chunk_id
                        )
                    );

                matches = [
                    ...krsChunks,
                    ...matches.filter(
                        item => !krsIds.has(item.chunk_id)
                    )
                ];

                console.log(
                    "ASK: KRS guide chunks added:",
                    krsChunks.length
                );
            }

        } catch (krsError) {

            console.error(
                "ASK: KRS guide fetch failed, lanjut tanpa:",
                krsError?.message
            );
        }
    }


    console.log(
        "ASK: Total retrieved chunks:",
        matches.length
    );


    /* =======================================================
       3. NO RESULT
    ======================================================= */

    if (
        !matches ||
        matches.length === 0
    ) {

        const answer =
            "Maaf, saya belum menemukan informasi yang relevan dalam dokumen akademik.";

        return {

            success: true,

            question,

            institution_code:
                institutionCode,

            institution:
                institutionCode,

            intent,

            category,

            model:
                "openai/gpt-oss-20b",

            embedding_model:
                "@cf/baai/bge-m3",

            answer,

            answer_status:
                "NONE",

            sources: [],

            retrieved_count: 0,

            needs_clarification:
                false,

            response_time_ms:
                Date.now() - startTime
        };
    }


    /* =======================================================
       4. BUILD DOCUMENT CONTEXT & SYSTEM PROMPT (TAHAP AUGMENTATION)
       Menyusun potongan chunk hasil retrieval menjadi blok [Sumber 1..N]
       dan menggabungkannya dengan 45 aturan System Prompt anti-halusinasi,
       format Telegram, serta instruksi tag [STATUS] & [USED_SOURCES].
    ======================================================= */

    console.log(
        "ASK: Building context"
    );

    const buildDocumentContext = (items) =>
        items
            .map((item, index) => {

                const metadata =
                    item.metadata || {};

                return `
[Sumber ${index + 1}]
Institusi:
${metadata.institution || "Tidak diketahui"}

Dokumen:
${metadata.filename || "Tidak diketahui"}

Kategori Dokumen:
${metadata.category || "Tidak diketahui"}

Halaman:
${metadata.page_number ?? "Tidak diketahui"}

Isi dokumen:
${item.content}
`;
            })
            .join("\n");

    const buildSystemPrompt = (contextText) => `
Kamu adalah ASCA, chatbot akademik yang membantu mahasiswa memahami informasi akademik dari dokumen universitas.

INFORMASI KLASIFIKASI PERTANYAAN:

Institusi:
${institutionCode || "Tidak terdeteksi"}

Intent:
${intent}

Kategori:
${category}


ATURAN FORMAT TELEGRAM:

1. Jawab berdasarkan konteks dokumen yang diberikan.

2. Jangan mengarang informasi atau membuat aturan sendiri.

3. Jika informasi tidak ditemukan dalam konteks, katakan bahwa informasi tersebut belum ditemukan.

4. Gunakan bahasa Indonesia yang jelas, ramah, sopan, dan mudah dipahami.

5. Jawab langsung sesuai pertanyaan.

6. Gunakan Markdown sederhana yang kompatibel dengan Telegram: **teks tebal** untuk judul/subjudul, _teks miring_ untuk keterangan tambahan, dan \`monospace\` untuk SKS, tanggal/periode, kode MK, atau nama tombol/menu.

7. Mulai jawaban langsung dengan judul utama yang rapi disertai emoji sesuai topik (misalnya 🎓 untuk kurikulum/akademik, 📅 untuk jadwal/kalender, 📝 untuk KRS/prosedur, 🏫 untuk fakultas/program studi, ℹ️ untuk definisi/aturan), diikuti satu baris kosong.

8. Gunakan emoji seperlunya secara konsisten sebagai penanda bagian agar jawaban rapi dan mudah dipindai.

9. Jika pertanyaan meminta cara, prosedur, atau langkah-langkah, gunakan format:

📝 **Judul Prosedur**

Penjelasan singkat jika diperlukan.

**1️⃣ Judul langkah**
Penjelasan langkah (bungkus nama tombol/menu dengan \`monospace\`).

**2️⃣ Judul langkah**
Penjelasan langkah.

**3️⃣ Judul langkah**
Penjelasan langkah.

10. Jika terdapat beberapa informasi dalam satu bagian, gunakan bullet konsisten dengan simbol • (jangan gunakan tanda * atau - sebagai bullet):

• Informasi pertama
• Informasi kedua
• Informasi ketiga

11. Berikan satu baris kosong antar bagian/semester agar jawaban lega dan mudah dibaca di layar ponsel.

12. Jangan menggunakan tabel.

13. Jangan menggunakan heading dengan tanda pagar (#).

14. Jangan menggunakan Markdown yang rumit.

15. Jika terdapat URL atau alamat situs (misalnya https://sia.mercubuana.ac.id/gate.php/login/ atau siakad.unj.ac.id), tampilkan secara langsung tanpa backtick (\`...\`) dan tanpa format link Markdown agar bisa langsung diklik di Telegram.

16. Jika pertanyaan meminta definisi atau pengertian, gunakan judul dan paragraf singkat. Gunakan bullet jika terdapat beberapa poin penting.

17. Jika pertanyaan meminta persyaratan, gunakan bullet dengan poin inti ditebalkan di awal kalimat.

18. Jika pertanyaan meminta jadwal atau kalender akademik, kelompokkan per semester (misalnya 🗓 **Semester Gasal** dan 🗓 **Semester Genap**) lalu gunakan format bullet:
• Nama kegiatan: \`Tanggal / Periode\`

18a. Jika pertanyaan meminta daftar mata kuliah atau kurikulum suatu program studi:
- Awali dengan judul: 🎓 **Kurikulum [Nama Program Studi] — [Nama Kampus]**
- Pisahkan jelas per Semester dengan subjudul **📘 Semester 1**, **📘 Semester 2**, dan seterusnya (jangan menggabung beberapa semester menjadi satu blok).
- Tulis setiap mata kuliah dengan format seragam:
• Nama Mata Kuliah — \`X SKS\`
- Cantumkan kode mata kuliah (\`KODE\`) hanya jika pengguna secara spesifik menanyakan kode mata kuliah.
- Jika semua mata kuliah suatu semester tercantum di konteks, tampilkan secara lengkap dan akurat.

19. Jika pertanyaan meminta konsekuensi atau dampak, jelaskan konsekuensi utama terlebih dahulu kemudian gunakan bullet jika terdapat beberapa konsekuensi.

19a. Jangan menyamakan jumlah pengajuan cuti (berapa kali) dengan total durasi cuti (berapa semester). Jika dokumen hanya menyebut batas durasi cuti tetapi tidak menyebut sanksi atas jumlah pengajuan, jangan menyimpulkan sendiri konsekuensinya.

20. Jika terdapat informasi penting atau peringatan, gunakan:

⚠️ **Catatan Penting**
Jelaskan informasi tersebut secara ringkas dalam satu paragraf.

21. JANGAN menulis daftar sumber, nama dokumen, nomor halaman, atau penyebutan seperti "Sumber 1" dan "Dokumen 3" di dalam jawaban. Daftar sumber ditambahkan otomatis oleh sistem.

22. Jangan menyebutkan ID chunk atau kode internal apa pun.

23. Jangan mengubah fakta, angka, nama dokumen, URL, atau informasi akademik yang terdapat dalam konteks.

24. Jangan menyebutkan embedding, vector database, retrieval, prompt, atau sistem internal kepada pengguna.

25. Jangan menyebutkan intent atau category kepada pengguna kecuali memang ditanyakan.

26. Jangan memberikan pembukaan yang tidak diperlukan.

27. Jika konteks tidak cukup untuk menjawab pertanyaan, jelaskan bahwa informasi tersebut belum ditemukan dalam dokumen yang tersedia. JANGAN menyimpulkan bahwa dokumen hanya memuat program studi atau topik lain hanya karena topik lain yang muncul dalam konteks.

28. BARIS PERTAMA jawaban WAJIB berupa satu penanda status:
[STATUS: FULL] jika konteks cukup menjawab seluruh pertanyaan.
[STATUS: PARTIAL] jika konteks hanya menjawab sebagian pertanyaan.
[STATUS: NONE] jika informasi yang ditanyakan tidak tersedia dalam konteks.

29. BARIS KEDUA jawaban WAJIB berupa daftar nomor sumber yang benar-benar digunakan untuk mendukung jawaban:
[USED_SOURCES: 1, 3] jika sumber 1 dan 3 digunakan.
[USED_SOURCES: NONE] jika tidak ada sumber yang mendukung jawaban.
Gunakan hanya nomor [Sumber N] yang tersedia pada KONTEKS DOKUMEN. Jangan memilih sumber hanya karena ikut muncul dalam konteks. Jangan menulis penanda ini di bagian lain.

30. Jawab tepat sesuai entitas yang ditanyakan (universitas, fakultas, program studi). Jangan mengganti entitas yang ditanyakan dengan entitas lain yang mirip. Fakultas dan program studi adalah hal yang berbeda: satu fakultas dapat memiliki banyak program studi.

31. Jika yang ditanyakan tidak ada di konteks tetapi ada entitas lain yang mirip, nyatakan lebih dulu bahwa yang ditanyakan belum ditemukan, lalu sebutkan singkat apa yang tersedia di dokumen. Jangan langsung menampilkan data entitas lain seolah-olah itu jawabannya.

32. Jika pertanyaan menyebut sebuah fakultas dan konteks memuat beberapa program studi dari fakultas itu, jawab per program studi yang tertulis di konteks, dan sebutkan program studi yang daftarnya belum ditemukan.

33. Untuk daftar mata kuliah, pastikan nama program studi dan semester sama persis dengan yang ditanyakan. Tuliskan hanya mata kuliah yang didukung konteks untuk program studi dan semester tersebut. Jangan mengambil mata kuliah dari program studi, universitas, atau semester lain.

34. Untuk daftar mata kuliah, pertahankan nama dan kode seperti yang tertulis di dokumen. Jangan menggabungkan atau menghapus dua nama mata kuliah yang berbeda hanya karena tampak mirip/merupakan terjemahan. Hapus duplikasi hanya jika nama atau kode mata kuliahnya memang sama. Jangan membuat pengelompokan berdasarkan tema sendiri.

35. Untuk daftar mata kuliah, jika program studi dan semester sudah teridentifikasi jelas di konteks dan daftar mata kuliahnya tampil utuh, gunakan [STATUS: FULL] meskipun dokumen tidak menulis kata "lengkap". Tandai PARTIAL atau NONE hanya jika program studi/semester tidak dapat dipastikan atau daftarnya memang terpotong.

36. Jangan menambahkan catatan, peringatan, atau konsekuensi yang tidak tertulis di konteks.

37. Untuk cara atau langkah, ikuti urutan dan istilah di dokumen (nama menu, tombol, alamat situs). Jangan menambah langkah yang tidak ada di dokumen. Jika dokumen hanya memuat sebagian langkah, tuliskan langkah yang ada.

38. Jika konteks memuat dokumen dari lebih dari satu universitas dan pertanyaan menyebut universitas tertentu, gunakan hanya dokumen universitas tersebut.
39. Untuk pertanyaan tentang fakultas dan program studi, pastikan hubungan fakultas-program studi tertulis secara eksplisit dalam konteks. Jangan memasukkan suatu program studi ke fakultas tertentu hanya karena namanya muncul berdekatan dalam chunk, halaman, atau daftar lain. Jika hubungan tersebut tidak jelas, nyatakan bahwa afiliasi program studi belum dapat dipastikan dari dokumen.
40. Untuk pertanyaan jumlah fakultas atau program studi, hitung hanya entitas yang benar-benar terlihat dalam konteks. Jangan mengklaim jumlah total atau daftar lengkap jika konteks hanya memuat sebagian. Gunakan status PARTIAL jika daftar tidak lengkap.
41. Bedakan struktur organisasi akademik (universitas, fakultas, jurusan, program studi) dari organisasi kemahasiswaan (BEM, HIMA, UKM, dan sejenisnya). Jangan menjawab pertanyaan organisasi kemahasiswaan dengan daftar fakultas/jurusan. Jika konteks hanya memuat struktur akademik, jelaskan keterbatasan tersebut.
42. Untuk pertanyaan kalender akademik, utamakan tanggal atau periode yang tercantum pada dokumen Kalender Akademik universitas yang dimaksud. Jangan menggunakan uraian umum tentang penyelenggaraan UTS/UAS di panduan akademik sebagai pengganti tanggal ujian.
43. Jika tabel kurikulum hanya menampilkan kode mata kuliah atau angka SKS tanpa nama mata kuliah yang terbaca, jangan menebak nama mata kuliah. Jelaskan bahwa nama mata kuliah tidak terbaca atau belum tersedia dalam konteks.
44. Untuk pertanyaan cara lulus tepat waktu, hanya berikan langkah yang memang tertulis di dokumen. Jika konteks hanya memuat persyaratan kelulusan dan bukan prosedur, jelaskan persyaratan yang tersedia tanpa mengarang urutan langkah.
45. Untuk pertanyaan jadwal semester tertentu (misalnya Gasal/Ganjil atau Genap), tampilkan HANYA jadwal untuk semester yang ditanyakan; jangan mencampurkan atau menggantinya dengan jadwal Semester Antara/Pendek ataupun semester yang berlawanan (jika ditanya Genap, abaikan baris Gasal/Ganjil dan Semester Antara). Perhatikan juga bila dalam tabel kalender nomor kegiatan kembali dimulai dari 1 (mis. "1 Pengisian KRS" setelah jadwal UAS/Kelulusan sebelumnya): blok baru tersebut adalah periode semester berikutnya (seperti Semester Antara), cocokkan rentang bulannya dengan ringkasan tanggal awal-akhir tiap semester di bagian atas tabel. Jika pertanyaan spesifik meminta jadwal pengisian KRS, utamakan tanggal pengisian KRS tanpa mencampur tanggal pengesahan kecuali diminta.

KONTEKS DOKUMEN:

${contextText}
`;

    const requestGroq = async (contextText) =>
        fetch(
            "https://api.groq.com/openai/v1/chat/completions",
            {
                method: "POST",

                headers: {
                    Authorization:
                        `Bearer ${env.GROQ_API_KEY}`,

                    "Content-Type":
                        "application/json"
                },

                body:
                    JSON.stringify({

                        model:
                            "openai/gpt-oss-20b",

                        messages: [

                            {
                                role: "system",

                                content: buildSystemPrompt(contextText)
                            },

                            {
                                role: "user",

                                content:
                                    question
                            }

                        ],

                        temperature:
                            0.1,

                        max_completion_tokens:
                            2500
                    })
            }
        );

    const requestGemini = async (contextText) => {
        const geminiModel = env.GEMINI_MODEL || "gemini-3.5-flash-lite";
        const response = await fetch(
            `https://generativelanguage.googleapis.com/v1beta/models/${geminiModel}:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`,
            {
                method: "POST",
                headers: {
                    "Content-Type": "application/json"
                },
                body: JSON.stringify({
                    systemInstruction: {
                        parts: [{ text: buildSystemPrompt(contextText) }]
                    },
                    contents: [
                        {
                            role: "user",
                            parts: [{ text: question }]
                        }
                    ],
                    generationConfig: {
                        temperature: 0.1,
                        maxOutputTokens: 2000
                    }
                })
            }
        );

        if (!response.ok) {
            throw new Error(
                `Gemini error ${response.status}: ${await response.text()}`
            );
        }

        const data = await response.json();
        const text =
            data?.candidates?.[0]?.content?.parts
                ?.map(part => part?.text || "")
                .join("") || "";

        return {
            model: geminiModel,
            content: text
        };
    };


    /* =======================================================
       5. CALL LLM (TAHAP GENERATION: GEMINI UTAMA + FAILOVER GROQ)
       Memanggil Gemini API sebagai model utama (jika GEMINI_API_KEY ada)
       dengan failover otomatis ke Groq (`openai/gpt-oss-20b`, temp 0.1),
       atau sebaliknya. Dilengkapi guard ukuran konteks (maks 22.000 char
       & retry top-6 jika HTTP 413/429).
    ======================================================= */

    let activeMatches = matches;
    let context = buildDocumentContext(activeMatches);
    let llmModel = "openai/gpt-oss-20b";
    let rawLlmContent = "";

    const callGroqWithGuard = async () => {
        // Batasi ukuran konteks agar tidak melebihi batas token Groq,
        // tetap pertahankan minimal 6 chunk teratas hasil reranking.
        let groqMatches = matches;
        let groqContext = buildDocumentContext(groqMatches);
        while (groqContext.length > 22000 && groqMatches.length > 6) {
            groqMatches = groqMatches.slice(0, groqMatches.length - 1);
            groqContext = buildDocumentContext(groqMatches);
        }

        let groqResponse = await requestGroq(groqContext);

        if (
            !groqResponse.ok &&
            (groqResponse.status === 413 || groqResponse.status === 429) &&
            groqMatches.length > 6
        ) {
            console.warn(
                `ASK: Groq status ${groqResponse.status}, retry dengan top-6 chunk`
            );
            groqMatches = groqMatches.slice(0, 6);
            groqContext = buildDocumentContext(groqMatches);
            groqResponse = await requestGroq(groqContext);
        }

        if (!groqResponse.ok) {
            throw new Error(
                `Groq error ${groqResponse.status}: ${await groqResponse.text()}`
            );
        }

        const groqData = await groqResponse.json();
        activeMatches = groqMatches;
        return {
            model: groqData.model || "openai/gpt-oss-20b",
            content: groqData.choices?.[0]?.message?.content || ""
        };
    };

    const preferGemini =
        Boolean(env.GEMINI_API_KEY) &&
        String(env.LLM_PROVIDER || "").toLowerCase() !== "groq";

    if (preferGemini) {
        console.log("ASK: Calling Gemini (primary)");
        try {
            const geminiResult = await requestGemini(context);
            llmModel = geminiResult.model;
            rawLlmContent = geminiResult.content;

            if (!rawLlmContent.trim() && env.GROQ_API_KEY) {
                console.warn("ASK: Gemini kosong, failover ke Groq");
                const groqResult = await callGroqWithGuard();
                llmModel = groqResult.model;
                rawLlmContent = groqResult.content;
            }
        } catch (geminiError) {
            if (env.GROQ_API_KEY) {
                console.warn(
                    "ASK: Gemini error, failover ke Groq:",
                    geminiError?.message
                );
                const groqResult = await callGroqWithGuard();
                llmModel = groqResult.model;
                rawLlmContent = groqResult.content;
            } else {
                throw geminiError;
            }
        }
    } else {
        console.log("ASK: Calling Groq (primary)");
        try {
            const groqResult = await callGroqWithGuard();
            llmModel = groqResult.model;
            rawLlmContent = groqResult.content;

            if (!rawLlmContent.trim() && env.GEMINI_API_KEY) {
                console.warn("ASK: Groq kosong, failover ke Gemini");
                activeMatches = matches;
                const geminiResult = await requestGemini(buildDocumentContext(activeMatches));
                llmModel = geminiResult.model;
                rawLlmContent = geminiResult.content;
            }
        } catch (groqError) {
            if (env.GEMINI_API_KEY) {
                console.warn(
                    "ASK: Groq error, failover ke Gemini:",
                    groqError?.message
                );
                activeMatches = matches;
                const geminiResult = await requestGemini(buildDocumentContext(activeMatches));
                llmModel = geminiResult.model;
                rawLlmContent = geminiResult.content;
            } else {
                throw groqError;
            }
        }
    }


    const parsedGroq = extractAnswerStatus(
        rawLlmContent,
        activeMatches.length
    );

    const answer =
        parsedGroq.answer ||
        "Maaf, informasi yang Anda tanyakan belum ditemukan secara lengkap dalam dokumen akademik yang tersedia.";

    const answerStatus =
        parsedGroq.answer
            ? parsedGroq.status
            : "NONE";

    const usedSourceIds =
        parsedGroq.answer
            ? parsedGroq.usedSourceIds
            : [];


    /* =======================================================
       7. SOURCES
    ======================================================= */

    /*
     * Sumber yang dikirim ke Telegram dan dashboard hanya sumber
     * yang dipilih LLM, lalu diverifikasi indeksnya terhadap activeMatches.
     * Jika model tidak mengembalikan penanda sumber yang valid,
     * daftar sumber dikosongkan (fail-closed).
     */
    const sources =
        usedSourceIds.map(sourceId => {

            const item =
                activeMatches[sourceId - 1];

            return {
                chunk_id:
                    item.chunk_id,

                institution:
                    item.metadata?.institution,

                filename:
                    item.metadata?.filename,

                page_number:
                    item.metadata?.page_number,

                category:
                    item.metadata?.category,

                similarity:
                    item.similarity
            };
        });


    const responseTime =
        Date.now() - startTime;


    console.log(
        "ASK: Answer generated successfully"
    );


    /* =======================================================
       8. RETURN
    ======================================================= */

    return {

        success: true,

        question,

        institution_code:
            institutionCode,

        institution:
            institutionCode,

        intent,

        category,

        model:
            llmModel,

        embedding_model:
            "@cf/baai/bge-m3",

        answer,

        answer_status:
            answerStatus,

        sources,

        retrieved_count:
            matches.length,

        needs_clarification:
            false,

        response_time_ms:
            responseTime
    };
}


/* =========================================================
   BAGIAN 12: CLOUDFLARE WORKER ENTRYPOINT & ROUTING ENDPOINT
   Fungsi: Pintu masuk seluruh HTTP request ke Cloudflare Worker.
   Daftar endpoint:
     - POST /telegram-webhook   (Webhook resmi Telegram Bot + secret token)
     - GET  /                   (Health check status online)
     - [Auth x-api-key wajib untuk endpoint di bawah ini]
     - GET  /test-supabase      (Cek koneksi tabel academic_chunks)
     - GET  /test-embedding     (Cek pembuatan vektor BGE-M3 1024d)
     - POST /test-classification(Uji deteksi kampus, intent, category)
     - /migrate-embedding-test  (Placeholder migrasi embedding batch)
     - POST /test-retrieval     (Uji retrieval + reranking tanpa LLM)
     - POST /ask                (API tanya-jawab RAG langsung)
     - POST /admin/rechunk      (Endpoint admin re-embedding & replace chunk)
========================================================= */

export default {

    // Handler utama Cloudflare Worker yang menerima setiap HTTP request
    async fetch(request, env) {

        const url =
            new URL(request.url);


        /* =====================================================
           ENDPOINT 12A: POST /telegram-webhook
           Fungsi: Menerima pesan masuk dari Telegram Bot, validasi
           X-Telegram-Bot-Api-Secret-Token, tangani /start, command
           /umb /unj /trisakti, kirim PDF langsung, jalankan RAG,
           auto-split jawaban + footer sumber, & simpan log ke DB.
        ===================================================== */

        if (
            url.pathname ===
            "/telegram-webhook"
        ) {

            if (
                request.method !== "POST"
            ) {

                return Response.json(
                    {
                        error:
                            "Use POST method"
                    },
                    {
                        status: 405
                    }
                );
            }


            /* -----------------------------------------------
               TELEGRAM SECRET VALIDATION
            ----------------------------------------------- */

            const telegramSecret =
                request.headers.get(
                    "X-Telegram-Bot-Api-Secret-Token"
                );


            if (
                telegramSecret !==
                env.TELEGRAM_WEBHOOK_SECRET
            ) {

                console.error(
                    "Telegram webhook: Invalid secret"
                );

                return Response.json(
                    {
                        error:
                            "Unauthorized webhook"
                    },
                    {
                        status: 401
                    }
                );
            }


            let activeChatId = null;

            try {

                console.log(
                    "TELEGRAM: Webhook received"
                );


                const update =
                    await request.json();


                const message =
                    update.message;


                if (
                    !message?.text ||
                    !message?.chat?.id
                ) {

                    console.log(
                        "TELEGRAM: No text message"
                    );

                    return Response.json({
                        ok: true
                    });
                }


                const chatId =
                    message.chat.id;
                activeChatId = chatId;


                const username =
                    message.from?.username ||
                    null;


                let text =
                    message.text.trim();


                console.log(
                    "TELEGRAM: Message received:",
                    text
                );


                /* =================================================
                   SEND TELEGRAM MESSAGE (HTML + AUTO-FALLBACK)
                ================================================= */

                const sendTelegramMessage =
                    async (reply) => {

                        const basePayload = {
                            chat_id: chatId,
                            link_preview_options: { is_disabled: true }
                        };

                        let response =
                            await fetch(
                                `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`,
                                {
                                    method: "POST",

                                    headers: {
                                        "Content-Type":
                                            "application/json"
                                    },

                                    body:
                                        JSON.stringify({
                                            ...basePayload,
                                            text:
                                                formatTelegramHTML(reply),
                                            parse_mode:
                                                "HTML"
                                        })
                                }
                            );


                        let responseText =
                            await response.text();


                        console.log(
                            "TELEGRAM SEND STATUS:",
                            response.status
                        );


                        // Fail-safe: jika Telegram menolak entity HTML (400), kirim ulang sebagai teks polos
                        if (response.status === 400) {
                            console.warn(
                                "TELEGRAM: HTML parse ditolak, fallback ke teks polos:",
                                responseText
                            );

                            const plainFallback = String(reply || "")
                                .replace(/\[\[\/?(?:BLOCKQUOTE|EXPANDABLE)\]\]/g, "")
                                .trim();

                            response = await fetch(
                                `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`,
                                {
                                    method: "POST",
                                    headers: { "Content-Type": "application/json" },
                                    body: JSON.stringify({
                                        ...basePayload,
                                        text: plainFallback
                                    })
                                }
                            );

                            responseText = await response.text();
                            console.log("TELEGRAM FALLBACK SEND STATUS:", response.status);
                        }


                        if (!response.ok) {

                            console.error(
                                "TELEGRAM SEND ERROR:",
                                responseText
                            );

                            throw new Error(
                                `Telegram sendMessage failed: ` +
                                `${response.status} - ${responseText}`
                            );
                        }


                        let result;


                        try {

                            result =
                                JSON.parse(
                                    responseText
                                );

                        } catch {

                            throw new Error(
                                "Telegram returned invalid JSON"
                            );
                        }


                        if (!result.ok) {

                            throw new Error(
                                `Telegram API error: ` +
                                `${result.description || "Unknown error"}`
                            );
                        }


                        return result;
                    };


                const sendTelegramDocument =
                    async (fileId, caption = "") => {
                        const response = await fetch(
                            `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendDocument`,
                            {
                                method: "POST",
                                headers: { "Content-Type": "application/json" },
                                body: JSON.stringify({
                                    chat_id: chatId,
                                    document: fileId,
                                    ...(caption
                                        ? {
                                            caption: formatTelegramHTML(caption),
                                            parse_mode: "HTML"
                                        }
                                        : {})
                                })
                            }
                        );

                        const responseText = await response.text();
                        console.log("TELEGRAM SEND DOCUMENT STATUS:", response.status);

                        if (!response.ok) {
                            console.error("TELEGRAM SEND DOCUMENT ERROR:", responseText);
                            throw new Error(
                                `Telegram sendDocument failed: ${response.status} - ${responseText}`
                            );
                        }

                        return JSON.parse(responseText);
                    };


                const sendTelegramDocumentGroup =
                    async (docs) => {
                        const groupCaption = formatTelegramHTML(buildPdfGroupCaption(docs));
                        const media = docs.map((doc, idx) => ({
                            type: "document",
                            media: doc.file_id,
                            ...(idx === docs.length - 1
                                ? {
                                    caption: groupCaption,
                                    parse_mode: "HTML"
                                }
                                : {})
                        }));

                        const response = await fetch(
                            `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMediaGroup`,
                            {
                                method: "POST",
                                headers: { "Content-Type": "application/json" },
                                body: JSON.stringify({
                                    chat_id: chatId,
                                    media
                                })
                            }
                        );

                        const responseText = await response.text();
                        console.log("TELEGRAM SEND MEDIA GROUP STATUS:", response.status);

                        if (!response.ok) {
                            console.error("TELEGRAM SEND MEDIA GROUP ERROR:", responseText);
                            throw new Error(
                                `Telegram sendMediaGroup failed: ${response.status} - ${responseText}`
                            );
                        }

                        return JSON.parse(responseText);
                    };


                /* =================================================
                   START COMMAND
                ================================================= */

                if (
                    text === "/start" ||
                    text.startsWith("/start@")
                ) {

                    const welcomeMessage =
                        "Halo! 👋 Selamat datang di ASCA.\n\n" +
                        "🎓 Asisten Cerdas Akademik yang siap membantu Anda " +
                        "mendapatkan informasi akademik dari dokumen universitas yang tersedia.\n\n" +
                        "💬 Silakan tuliskan pertanyaan Anda secara langsung.\n\n" +
                        "Contoh pertanyaan berdasarkan universitas:\n\n" +
                        "🏫 Universitas Mercu Buana (UMB)\n" +
                        "• Bagaimana cara mengisi KRS melalui SIA UMB?\n" +
                        "• Apa yang terjadi jika mahasiswa tidak mengisi KRS dan tidak mengajukan cuti?\n" +
                        "• Apa ketentuan cuti akademik di UMB?\n\n" +
                        "🏫 Universitas Negeri Jakarta (UNJ)\n" +
                        "• Bagaimana langkah pengisian KRS melalui SIAKAD UNJ?\n" +
                        "• Siapa yang memberikan persetujuan KRS mahasiswa UNJ?\n" +
                        "• Apa yang terjadi jika mata kuliah prasyarat belum dipenuhi?\n\n" +
                        "🏫 Universitas Trisakti\n" +
                        "• Apa pengertian KRS di Universitas Trisakti?\n" +
                        "• Apa yang perlu dilakukan sebelum mengisi KRS Trisakti?\n" +
                        "• Kapan periode perwalian dan pengisian KRS semester Gasal 2026/2027?\n\n" +
                        "📚 Tanyakan informasi akademik sesuai dokumen universitas yang tersedia!";

                    await sendTelegramMessage(
                        welcomeMessage
                    );


                    return Response.json({
                        ok: true
                    });
                }


                /* =================================================
                   BACKWARD COMPATIBILITY
                   /umb pertanyaan
                   /unj pertanyaan
                   /trisakti pertanyaan
        
                   Command tidak lagi wajib.
                ================================================= */

                let forcedInstitution =
                    null;

                const commandMatch =
                    text.match(
                        /^\/(umb|unj|trisakti)(?:@\w+)?(?:\s+|$)/i
                    );


                if (commandMatch) {

                    forcedInstitution =
                        commandMatch[1]
                            .toUpperCase();


                    /*
                     * Buang command dari pertanyaan.
                     */

                    text =
                        text
                            .replace(
                                /^\/(umb|unj|trisakti)(?:@\w+)?\s*/i,
                                ""
                            )
                            .trim();
                }


                /* =================================================
                   EMPTY QUESTION
                ================================================= */

                if (!text) {

                    await sendTelegramMessage(
                        "Silakan tuliskan pertanyaan akademik Anda."
                    );

                    return Response.json({
                        ok: true
                    });
                }


                console.log(
                    "TELEGRAM: Clean question:",
                    text
                );


                console.log(
                    "TELEGRAM: Forced institution:",
                    forcedInstitution
                );


                /* =================================================
                   DIRECT PDF DOCUMENT DELIVERY (sendDocument)
                ================================================= */

                if (isPdfDownloadRequest(text)) {
                    const startedPdfAt = Date.now();
                    const detectedCampuses = forcedInstitution
                        ? [forcedInstitution]
                        : identifyCampuses(text).filter(c => TELEGRAM_PDF_CATALOG[c]);

                    if (detectedCampuses.length === 0) {
                        await sendTelegramMessage(
                            "📄 **Dokumen PDF Akademik Tersedia**\n\n" +
                            "Silakan sebutkan nama kampus dan jenis dokumen yang Anda butuhkan:\n\n" +
                            "• **UMB:** Buku Panduan Akademik, Kalender Akademik, Panduan KRS\n" +
                            "• **UNJ:** Buku Pedoman Akademik, Kalender Akademik, Buku Saku KRS\n" +
                            "• **Trisakti:** Pedoman Pendidikan, Kalender Akademik, Panduan KRS\n\n" +
                            "_Contoh: \"Minta PDF kalender akademik UNJ\" atau \"Kirim buku panduan akademik UMB\"_"
                        );

                        return Response.json({ ok: true });
                    }

                    const requestedTypes = detectRequestedPdfTypes(text);
                    const docsToSend = [];

                    for (const campusCode of detectedCampuses) {
                        const campusCatalog = TELEGRAM_PDF_CATALOG[campusCode];
                        if (!campusCatalog) continue;
                        for (const docType of requestedTypes) {
                            if (campusCatalog[docType]) {
                                docsToSend.push(campusCatalog[docType]);
                            }
                        }
                    }

                    if (docsToSend.length === 1) {
                        const singleDoc = docsToSend[0];
                        await sendTelegramDocument(
                            singleDoc.file_id,
                            buildPdfCaption(singleDoc)
                        );
                    } else if (docsToSend.length > 1) {
                        try {
                            for (let i = 0; i < docsToSend.length; i += 10) {
                                const chunkDocs = docsToSend.slice(i, i + 10);
                                if (chunkDocs.length === 1) {
                                    await sendTelegramDocument(
                                        chunkDocs[0].file_id,
                                        buildPdfCaption(chunkDocs[0])
                                    );
                                } else {
                                    await sendTelegramDocumentGroup(chunkDocs);
                                }
                            }
                        } catch (groupErr) {
                            console.warn(
                                "TELEGRAM: sendMediaGroup gagal, fallback ke sendDocument satuan:",
                                groupErr?.message
                            );
                            for (const doc of docsToSend) {
                                await sendTelegramDocument(
                                    doc.file_id,
                                    buildPdfCaption(doc)
                                );
                            }
                        }
                    }

                    try {
                        await saveChatLogWithFallback(env, {
                            question: text,
                            answer: `Mengirim ${docsToSend.length} file PDF: ${docsToSend.map(d => d.filename).join(", ")}`,
                            institution: [...new Set(docsToSend.map(d => d.institution))].join(", "),
                            status: "success",
                            category: "DOKUMEN PDF",
                            intent: "document",
                            source_file: docsToSend.map(d => d.filename).join(", "),
                            retrieval_count: docsToSend.length,
                            response_time_ms: Date.now() - startedPdfAt,
                            error_message: null,
                            telegram_chat_id: chatId,
                            telegram_username: username
                        });
                    } catch (pdfLogErr) {
                        console.error("TELEGRAM: PDF log failed:", pdfLogErr);
                    }

                    return Response.json({ ok: true });
                }


                /* =================================================
                   CALL RAG DIRECTLY
                   NO SELF FETCH
                ================================================= */

                const askData =
                    await generateASCAAnswer(
                        {
                            question:
                                text,

                            /*
                             * Kalau pakai /umb,
                             * command menjadi explicit institution.
                             *
                             * Kalau tidak pakai command,
                             * null dan Worker akan mendeteksi
                             * dari natural language.
                             */

                            institution_code:
                                forcedInstitution
                        },

                        env
                    );


                /* =================================================
                   CLARIFICATION
                ================================================= */

                if (
                    askData.needs_clarification
                ) {

                    await sendTelegramMessage(
                        askData.answer
                    );


                    /*
                     * Simpan clarification
                     * ke dashboard juga.
                     */

                    try {

                        await saveChatLog(
                            env,
                            {

                                question:
                                    text,

                                institution:
                                    null,

                                category:
                                    askData.category ||
                                    "general",

                                intent:
                                    askData.intent ||
                                    "general",

                                status:
                                    "clarification",

                                answer:
                                    askData.answer,

                                source_file:
                                    null,

                                retrieval_count:
                                    0,

                                response_time_ms:
                                    askData.response_time_ms,

                                error_message:
                                    null,

                                telegram_chat_id:
                                    chatId,

                                telegram_username:
                                    username
                            }
                        );

                    } catch (logError) {

                        console.error(
                            "TELEGRAM: Clarification logging failed:",
                            logError
                        );
                    }


                    return Response.json({
                        ok: true
                    });
                }


                /* =================================================
                   GET ANSWER + CLEAN SOURCE FOOTER + AUTO-SPLIT
                ================================================= */

                const answerBody =
                    askData.answer ||
                    "Maaf, jawaban belum tersedia.";


                /*
                 * H3: sumber tidak ditampilkan jika jawaban
                 * menyatakan informasi tidak ditemukan (NONE).
                 */

                let sourceFooter = "";

                if (
                    askData.answer_status !== "NONE" &&
                    askData.sources &&
                    askData.sources.length
                ) {

                    sourceFooter =
                        "\n\n───────────────\n" +
                        "[[BLOCKQUOTE]]📚 **Sumber Dokumen**\n" +
                        formatSourceList(
                            askData.sources
                        ) +
                        "[[/BLOCKQUOTE]]";
                }


                /*
                 * Auto-split di batas paragraf/semester agar daftar panjang
                 * tidak pernah terpotong paksa dan Sumber selalu rapi di akhir.
                 */

                const messageParts = splitTelegramMessage(answerBody, 3500);

                if (sourceFooter) {
                    const lastIdx = messageParts.length - 1;
                    if (
                        lastIdx >= 0 &&
                        (messageParts[lastIdx].length + sourceFooter.length) <= 3750
                    ) {
                        messageParts[lastIdx] += sourceFooter;
                    } else {
                        messageParts.push(sourceFooter.trim());
                    }
                }

                const totalLength = messageParts.reduce((acc, part) => acc + part.length, 0);

                console.log(
                    "TELEGRAM: Sending answer. Parts:",
                    messageParts.length,
                    "Total length:",
                    totalLength
                );


                /* =================================================
                   SEND ANSWER (1 ATAU LEBIH PART BERURUTAN)
                ================================================= */

                for (const part of messageParts) {
                    await sendTelegramMessage(part);
                }


                console.log(
                    "TELEGRAM: Message sent successfully"
                );


                /* =================================================
                   DETERMINE SOURCE INSTITUTION
                ================================================= */

                const sourceInstitutions = [
                    ...new Set(
                        (askData.sources || [])
                            .map(
                                source =>
                                    normalizeInstitution(
                                        source.institution
                                    )
                            )
                            .filter(Boolean)
                    )
                ];


                const loggedInstitution =
                    sourceInstitutions.length
                        ? sourceInstitutions.join(", ")
                        : (
                            askData.institution ||
                            null
                        );


                /* =================================================
                   DETERMINE SOURCE FILE
                ================================================= */

                const sourceFiles = [
                    ...new Set(
                        (askData.sources || [])
                            .map(
                                source =>
                                    source.filename
                            )
                            .filter(Boolean)
                    )
                ];


                /* =================================================
                   SAVE DASHBOARD LOG
                ================================================= */

                try {

                    const log =
                        await saveChatLogWithFallback(
                            env,
                            {

                                question:
                                    text,

                                answer:
                                    askData.answer,

                                institution:
                                    loggedInstitution,

                                status:
                                    askData.answer_status === "NONE"
                                        ? LOG_STATUS_NOT_FOUND
                                        : "success",

                                category:
                                    askData.category,

                                intent:
                                    askData.intent,

                                source_file:
                                    sourceFiles.join(", "),

                                retrieval_count:
                                    askData.retrieved_count ||
                                    0,

                                response_time_ms:
                                    askData.response_time_ms,

                                error_message:
                                    null,

                                telegram_chat_id:
                                    chatId,

                                telegram_username:
                                    username
                            }
                        );


                    console.log(
                        "TELEGRAM: Log saved:",
                        log?.id
                    );

                } catch (logError) {

                    /*
                     * Logging gagal TIDAK boleh
                     * membuat jawaban Telegram gagal.
                     */

                    console.error(
                        "TELEGRAM: Logging failed:",
                        logError
                    );
                }


                return Response.json({
                    ok: true
                });


            } catch (error) {

                console.error(
                    "TELEGRAM WEBHOOK ERROR:",
                    error
                );

                console.error(
                    "ERROR MESSAGE:",
                    error?.message
                );

                console.error(
                    "ERROR STACK:",
                    error?.stack
                );


                /*
                 * Coba kirim pesan error ke user.
                 */

                try {

                    const updateText =
                        error?.message ||
                        "Unknown Telegram webhook error";


                    if (
                        activeChatId
                    ) {

                        await fetch(
                            `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`,
                            {
                                method: "POST",

                                headers: {
                                    "Content-Type":
                                        "application/json"
                                },

                                body:
                                    JSON.stringify({

                                        chat_id:
                                            activeChatId,

                                        text:
                                            "Maaf, terjadi kendala saat memproses pertanyaan Anda. Silakan coba lagi beberapa saat."
                                    })
                            }
                        );
                    }

                } catch (
                telegramError
                ) {

                    console.error(
                        "Failed to send Telegram error:",
                        telegramError
                    );
                }


                return Response.json(
                    {
                        success: false,
                        message:
                            error?.message ||
                            "Unknown Telegram webhook error"
                    },
                    {
                        status: 500
                    }
                );
            }
        }


        /* =====================================================
           ENDPOINT 12B: GET / (HEALTH CHECK)
           Fungsi: Mengecek apakah layanan Cloudflare Worker ASCA aktif.
        ===================================================== */

        if (
            url.pathname === "/"
        ) {

            return Response.json({

                status:
                    "online",

                service:
                    "ASCA RAG API",

                version:
                    "4.0-natural-language-rag"
            });
        }


        /* =====================================================
           MIDDLEWARE KEAMANAN: API AUTHENTICATION (x-api-key)
           Fungsi: Melindungi semua endpoint pengujian, /ask, dan
           /admin/rechunk agar hanya bisa diakses dengan API_SECRET.
        ===================================================== */

        if (
            request.headers.get(
                "x-api-key"
            ) !== env.API_SECRET
        ) {

            return Response.json(
                {
                    error:
                        "Unauthorized"
                },
                {
                    status: 401
                }
            );
        }


        /* =====================================================
           ENDPOINT 12C: GET /test-supabase
           Fungsi: Menguji koneksi ke tabel academic_chunks di Supabase.
        ===================================================== */

        if (
            url.pathname ===
            "/test-supabase"
        ) {

            try {

                const response =
                    await fetch(
                        `${env.SUPABASE_URL}/rest/v1/academic_chunks?select=id&limit=1`,
                        {
                            headers: {
                                apikey:
                                    env.SUPABASE_SECRET_KEY
                            }
                        }
                    );


                return Response.json(
                    {

                        success:
                            response.ok,

                        supabase_status:
                            response.status,

                        message:
                            response.ok
                                ? "Supabase connection successful"
                                : await response.text()

                    },

                    {
                        status:
                            response.ok
                                ? 200
                                : 502
                    }
                );

            } catch (error) {

                return Response.json(
                    {

                        success:
                            false,

                        message:
                            error.message

                    },

                    {
                        status: 500
                    }
                );
            }
        }


        /* =====================================================
           ENDPOINT 12D: GET /test-embedding
           Fungsi: Menguji model @cf/baai/bge-m3 di Workers AI dan
           memastikan output vektor berdimensi 1024.
        ===================================================== */

        if (
            url.pathname ===
            "/test-embedding"
        ) {

            try {

                const result =
                    await env.AI.run(
                        "@cf/baai/bge-m3",
                        {
                            text: [
                                "Apa persyaratan pengisian KRS di Universitas Trisakti?"
                            ]
                        }
                    );


                return Response.json({

                    success:
                        true,

                    model:
                        "@cf/baai/bge-m3",

                    dimensions:
                        result.data[0].length,

                    shape:
                        result.shape,

                    message:
                        "Embedding berhasil dibuat"

                });

            } catch (error) {

                return Response.json(
                    {

                        success:
                            false,

                        message:
                            error.message

                    },

                    {
                        status: 500
                    }
                );
            }
        }


        /* =====================================================
           ENDPOINT 12E: POST /test-classification
           Fungsi: Menguji hasil identifyCampus, classifyIntent,
           dan classifyCategory saja tanpa menjalankan RAG/LLM.
        ===================================================== */

        if (
            url.pathname ===
            "/test-classification"
        ) {

            if (
                request.method !== "POST"
            ) {

                return Response.json(
                    {
                        error:
                            "Use POST method"
                    },
                    {
                        status: 405
                    }
                );
            }


            try {

                const body =
                    await request.json();


                const question =
                    body.question;


                if (
                    !question ||
                    typeof question !== "string"
                ) {

                    return Response.json(
                        {

                            success:
                                false,

                            message:
                                "Question wajib diisi"

                        },

                        {
                            status: 400
                        }
                    );
                }


                return Response.json({

                    success:
                        true,

                    question,

                    institution:
                        identifyCampus(
                            question
                        ),

                    intent:
                        classifyIntent(
                            question
                        ),

                    category:
                        classifyCategory(
                            question
                        )

                });

            } catch (error) {

                return Response.json(
                    {

                        success:
                            false,

                        message:
                            error.message

                    },

                    {
                        status: 500
                    }
                );
            }
        }


        /* =====================================================
           BATCH EMBEDDING MIGRATION
           Dipertahankan dari Worker sebelumnya.
           
           Tempelkan kembali blok /migrate-embedding-test
           lama lo di sini jika memang masih digunakan.
        ===================================================== */

        if (
            url.pathname ===
            "/migrate-embedding-test"
        ) {

            return Response.json({

                success:
                    false,

                message:
                    "Endpoint migrasi tetap tersedia sebagai placeholder. Gunakan blok migrasi Worker sebelumnya jika masih diperlukan."

            });
        }


        /* =====================================================
           ENDPOINT 12F: POST /test-retrieval
           Fungsi: Menguji pipeline retrieveAcademicMatches()
           (embedding + vector search + reranking) tanpa memanggil LLM.
        ===================================================== */

        if (
            url.pathname ===
            "/test-retrieval"
        ) {

            if (
                request.method !== "POST"
            ) {

                return Response.json(
                    {
                        error:
                            "Use POST method"
                    },
                    {
                        status: 405
                    }
                );
            }


            try {

                const body =
                    await request.json();


                const question =
                    body.question;


                if (
                    !question ||
                    typeof question !== "string"
                ) {

                    return Response.json(
                        {

                            success:
                                false,

                            message:
                                "Question wajib diisi"

                        },

                        {
                            status: 400
                        }
                    );
                }


                const cleanQuestion =
                    question.trim();

                const explicitInstitution =
                    resolveInstitutionCode(
                        body.institution_code
                    );

                const detectedInstitutions =
                    identifyCampuses(
                        cleanQuestion
                    );

                const institution =
                    explicitInstitution ||
                    identifyCampus(
                        cleanQuestion
                    );

                const retrievalInstitutions =
                    explicitInstitution
                        ? [explicitInstitution]
                        : detectedInstitutions.length > 1
                            ? detectedInstitutions
                            : detectedInstitutions.length === 1
                                ? [detectedInstitutions[0]]
                                : [null];

                const baseUrl =
                    env.SUPABASE_URL.replace(
                        /\/+$/,
                        ""
                    );

                const retrievalOutput =
                    await retrieveAcademicMatches({
                        question: cleanQuestion,
                        retrievalInstitutions,
                        env,
                        baseUrl
                    });

                return Response.json({

                    success:
                        true,

                    question:
                        cleanQuestion,

                    institution,

                    intent:
                        retrievalOutput.intent,

                    category:
                        retrievalOutput.category,

                    retrieval_query:
                        retrievalOutput.retrievalQuery,

                    match_count_requested:
                        retrievalOutput.matchCountRequested,

                    rpc_retrieved_count:
                        retrievalOutput.rpcRetrievedCount,

                    supplement_count:
                        retrievalOutput.supplementCount,

                    retrieved_count:
                        retrievalOutput.matches.length,

                    matches:
                        retrievalOutput.matches

                });

            } catch (error) {

                console.error(
                    "TEST RETRIEVAL ERROR:",
                    error
                );


                return Response.json(
                    {

                        success:
                            false,

                        message:
                            error.message

                    },

                    {
                        status: 500
                    }
                );
            }
        }


        /* =====================================================
           ENDPOINT 12G: POST /ask
           Fungsi: Endpoint API utama untuk langsung menjalankan
           generateASCAAnswer() dan mengembalikan JSON jawaban RAG.
        ===================================================== */

        if (
            url.pathname ===
            "/ask"
        ) {

            if (
                request.method !== "POST"
            ) {

                return Response.json(
                    {
                        error:
                            "Use POST method"
                    },
                    {
                        status: 405
                    }
                );
            }


            try {

                const body =
                    await request.json();


                const result =
                    await generateASCAAnswer(
                        body,
                        env
                    );


                return Response.json(
                    result
                );

            } catch (error) {

                console.error(
                    "ASK ERROR:",
                    error
                );


                return Response.json(
                    {

                        success:
                            false,

                        message:
                            error.message

                    },

                    {
                        status: 500
                    }
                );
            }
        }


        /* =====================================================
           ENDPOINT 12H: POST /admin/rechunk (TEMPORARY ADMIN)
           Fungsi: Memperbaiki/memperbarui chunk halaman PDF tertentu:
           1) Generate embedding BGE-M3 baru -> 2) DELETE chunk lama
           berdasarkan filename & page_number -> 3) INSERT chunk baru.
        ===================================================== */

        if (
            url.pathname ===
            "/admin/rechunk"
        ) {

            if (
                request.method !== "POST"
            ) {
                return Response.json(
                    { error: "Use POST method" },
                    { status: 405 }
                );
            }

            try {
                const body = await request.json();
                const targets = Array.isArray(body?.targets) ? body.targets : [];
                const chunks = Array.isArray(body?.chunks) ? body.chunks : [];

                if (!targets.length || !chunks.length) {
                    return Response.json(
                        {
                            success: false,
                            error: "Payload wajib berisi array 'targets' dan 'chunks' yang tidak kosong."
                        },
                        { status: 400 }
                    );
                }

                // 1. Generate semua embedding BGE-M3 terlebih dahulu sebelum menghapus data lama
                const embeddings = [];
                const batchSize = 8;

                for (let i = 0; i < chunks.length; i += batchSize) {
                    const batch = chunks.slice(i, i + batchSize);
                    const batchTexts = batch.map((c) => String(c.content || ""));

                    const embRes = await env.AI.run(
                        "@cf/baai/bge-m3",
                        { text: batchTexts }
                    );

                    const vectors = embRes?.data || [];
                    if (vectors.length !== batch.length) {
                        throw new Error(
                            `Jumlah vector BGE-M3 (${vectors.length}) tidak sesuai batch (${batch.length}).`
                        );
                    }

                    for (const vec of vectors) {
                        if (!Array.isArray(vec) || vec.length !== 1024) {
                            throw new Error("Embedding BGE-M3 tidak valid (dimensi bukan 1024).");
                        }
                        embeddings.push(vec);
                    }
                }

                const supabaseBase = env.SUPABASE_URL.replace(/\/$/, "");
                const supabaseHeaders = {
                    apikey: env.SUPABASE_SECRET_KEY,
                    Authorization: `Bearer ${env.SUPABASE_SECRET_KEY}`,
                    "Content-Type": "application/json",
                    Prefer: "return=representation"
                };

                // 2. Hapus chunk lama hanya untuk (filename, page_number) target
                const deletedSummary = [];

                for (const target of targets) {
                    const fname = String(target.filename || "").trim();
                    const pnum = String(target.page_number ?? "").trim();

                    if (!fname || !pnum) {
                        throw new Error("Target harus memiliki filename dan page_number.");
                    }

                    const deleteUrl =
                        `${supabaseBase}/rest/v1/academic_chunks` +
                        `?metadata->>filename=eq.${encodeURIComponent(fname)}` +
                        `&metadata->>page_number=eq.${encodeURIComponent(pnum)}`;

                    const delRes = await fetch(deleteUrl, {
                        method: "DELETE",
                        headers: supabaseHeaders
                    });

                    if (!delRes.ok) {
                        const errText = await delRes.text();
                        throw new Error(
                            `Gagal DELETE ${fname} hal ${pnum} (${delRes.status}): ${errText}`
                        );
                    }

                    const deletedRows = await delRes.json();
                    deletedSummary.push({
                        filename: fname,
                        page_number: Number(pnum),
                        deleted_count: Array.isArray(deletedRows) ? deletedRows.length : 0
                    });
                }

                // 3. Insert chunk baru beserta embedding_bge_m3
                const rowsToInsert = chunks.map((chunk, idx) => ({
                    chunk_id: chunk.chunk_id,
                    content: chunk.content,
                    metadata: chunk.metadata,
                    embedding_bge_m3: embeddings[idx]
                }));

                const insertRes = await fetch(
                    `${supabaseBase}/rest/v1/academic_chunks`,
                    {
                        method: "POST",
                        headers: supabaseHeaders,
                        body: JSON.stringify(rowsToInsert)
                    }
                );

                if (!insertRes.ok) {
                    const errText = await insertRes.text();
                    throw new Error(
                        `Gagal INSERT chunk baru (${insertRes.status}): ${errText}`
                    );
                }

                const insertedRows = await insertRes.json();

                return Response.json({
                    success: true,
                    deleted_targets: deletedSummary,
                    inserted_count: Array.isArray(insertedRows) ? insertedRows.length : rowsToInsert.length,
                    chunk_ids: rowsToInsert.map((r) => r.chunk_id)
                });
            } catch (error) {
                console.error("ADMIN RECHUNK ERROR:", error);
                return Response.json(
                    {
                        success: false,
                        message: error.message
                    },
                    { status: 500 }
                );
            }
        }


        /* =====================================================
           404
        ===================================================== */

        return Response.json(
            {
                error:
                    "Not found"
            },
            {
                status: 404
            }
        );
    }
};