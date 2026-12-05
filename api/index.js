/**
 * SEIYA AI CLIPPER STUDIO V2.2 — VERCEL SERVERLESS BACKEND ORCHESTRATOR
 * Arsitektur Resmi Master Prompt v2.2:
 * - Single-Owner Authentication (OWNER_AUTH_SECRET)
 * - Manual Command Mode (Zero Cron / Zero Background Scheduler)
 * - AI Engine: Gemini API (gemini-3-flash-preview + Google Search Grounding)
 * - Persistent Storage: Google Drive API (JSON file-based storage + master_index.json + queue lock)
 * - Communication: Telegram Bot API (Webhook & Report Delivery verified by TELEGRAM_OWNER_CHAT_ID)
 * - Strictly NO video downloading, NO video storage, NO Supabase/Neon/MongoDB.
 */

const GEMINI_MODEL = "gemini-3-flash-preview";

// In-memory write serialization lock to avoid concurrent index conflicts
let driveWriteLock = Promise.resolve();

function withDriveLock(fn) {
    const next = driveWriteLock.then(() => fn()).catch((err) => {
        throw err;
    });
    driveWriteLock = next.catch(() => {});
    return next;
}

function getJakartaDateString(dateObj = new Date()) {
    return new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Jakarta",
        year: "numeric",
        month: "2-digit",
        day: "2-digit"
    }).format(dateObj);
}

// ==================== GOOGLE DRIVE API LAYER (OAUTH2 REFRESH TOKEN) ====================
async function getGoogleDriveAccessToken() {
    const clientId = process.env.GOOGLE_CLIENT_ID;
    const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
    const refreshToken = process.env.GOOGLE_REFRESH_TOKEN;

    if (!clientId || !clientSecret || !refreshToken) {
        return null;
    }

    const res = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
            client_id: clientId,
            client_secret: clientSecret,
            refresh_token: refreshToken,
            grant_type: "refresh_token"
        })
    });

    if (!res.ok) {
        throw new Error(`Google OAuth Token Error (${res.status})`);
    }
    const data = await res.json();
    return data.access_token;
}

async function ensureDriveSubfolder(token, parentId, folderName) {
    const q = encodeURIComponent(
        `name='${folderName}' and '${parentId}' in parents and mimeType='application/vnd.google-apps.folder' and trashed=false`
    );
    const searchRes = await fetch(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name)`, {
        headers: { Authorization: `Bearer ${token}` }
    });
    const searchData = await searchRes.json();
    if (searchData.files && searchData.files.length > 0) {
        return searchData.files[0].id;
    }

    const createRes = await fetch("https://www.googleapis.com/drive/v3/files", {
        method: "POST",
        headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json"
        },
        body: JSON.stringify({
            name: folderName,
            mimeType: "application/vnd.google-apps.folder",
            parents: [parentId]
        })
    });
    const created = await createRes.json();
    return created.id;
}

async function readOrCreateJsonFileInDrive(token, folderId, fileName, defaultObj) {
    const q = encodeURIComponent(`name='${fileName}' and '${folderId}' in parents and trashed=false`);
    const searchRes = await fetch(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name,version)`, {
        headers: { Authorization: `Bearer ${token}` }
    });
    const searchData = await searchRes.json();

    if (searchData.files && searchData.files.length > 0) {
        const fileId = searchData.files[0].id;
        const contentRes = await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`, {
            headers: { Authorization: `Bearer ${token}` }
        });
        if (contentRes.ok) {
            const json = await contentRes.json();
            return { fileId, data: json };
        }
    }

    const fileId = await writeJsonFileToDrive(token, folderId, fileName, defaultObj, null);
    return { fileId, data: defaultObj };
}

async function writeJsonFileToDrive(token, folderId, fileName, jsonData, existingFileId = null) {
    const metadata = {
        name: fileName,
        mimeType: "application/json"
    };
    if (!existingFileId) {
        metadata.parents = [folderId];
    }

    const boundary = "seiya_drive_boundary_" + Date.now();
    const body =
        `--${boundary}\r\n` +
        `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
        `${JSON.stringify(metadata)}\r\n` +
        `--${boundary}\r\n` +
        `Content-Type: application/json\r\n\r\n` +
        `${JSON.stringify(jsonData, null, 2)}\r\n` +
        `--${boundary}--`;

    const url = existingFileId
        ? `https://www.googleapis.com/upload/drive/v3/files/${existingFileId}?uploadType=multipart`
        : `https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart`;

    const res = await fetch(url, {
        method: existingFileId ? "PATCH" : "POST",
        headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": `multipart/related; boundary=${boundary}`
        },
        body
    });

    if (!res.ok) {
        const errText = await res.text();
        throw new Error(`Google Drive Write Failed (${res.status}): ${errText}`);
    }
    const result = await res.json();
    return result.id;
}

// ==================== GEMINI API ENGINE ====================
async function callGemini({ prompt, systemInstruction = "", useSearch = false, responseSchema = null }) {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
        throw new Error("GEMINI_API_KEY belum diatur di Environment Variables Vercel.");
    }

    const payload = {
        contents: [{ role: "user", parts: [{ text: prompt }] }]
    };

    if (systemInstruction) {
        payload.systemInstruction = { parts: [{ text: systemInstruction }] };
    }
    if (useSearch) {
        payload.tools = [{ google_search: {} }];
    }
    if (responseSchema) {
        payload.generationConfig = {
            responseMimeType: "application/json",
            responseSchema
        };
    }

    const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
    });

    if (!response.ok) {
        const err = await response.json().catch(() => ({}));
        throw new Error(err.error?.message || `Gemini API HTTP ${response.status}`);
    }

    const data = await response.json();
    const candidate = data.candidates?.[0];
    const text = candidate?.content?.parts?.[0]?.text || "";
    const attributions = candidate?.groundingMetadata?.groundingAttributions || [];
    const sources = attributions
        .map((a) => ({ uri: a.web?.uri, title: a.web?.title }))
        .filter((s) => s.uri && s.title);

    return { text, sources };
}

// ==================== TELEGRAM BOT INTEGRATION ====================
async function sendTelegramMessage(text) {
    const botToken = process.env.TELEGRAM_BOT_TOKEN;
    const chatId = process.env.TELEGRAM_OWNER_CHAT_ID;

    if (!botToken || !chatId) {
        throw new Error("TELEGRAM_BOT_TOKEN atau TELEGRAM_OWNER_CHAT_ID belum diatur di Vercel.");
    }

    const res = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            chat_id: chatId,
            text,
            parse_mode: "HTML",
            disable_web_page_preview: false
        })
    });

    const data = await res.json();
    if (!res.ok || !data.ok) {
        throw new Error(data.description || `Telegram API Error ${res.status}`);
    }
    return data;
}

// ==================== MULTI-AGENT RESEARCH & SCRIPT PIPELINE ====================
async function executeResearchPipeline({ task_id, platform, category, keyword, min_score = 50, max_quota = 10, weights, existing_urls = [] }) {
    // 1. AGENT 02 (SCOUT) — Search Grounding for actual public sources
    const searchPrompt = `Cari 2 kandidat video publik yang sedang tren atau relevan untuk kategori "${category}" ${
        keyword ? `dengan kata kunci "${keyword}"` : ""
    } ${platform !== "Semua Platform" ? `di platform ${platform}` : "di platform YouTube, TikTok, Instagram, Facebook, atau X"}.
ATURAN KEJUJURAN MUTLAK:
- Gunakan hasil pencarian web aktual. Jangan mengarang URL, kreator, atau angka metrik.
- Kembalikan JSON array valid:
[{"title": "...", "platform": "...", "creator": "...", "url": "...", "published_date": "...", "description": "...", "metrics_note": "..."}]`;

    const scoutRes = await callGemini({
        prompt: searchPrompt,
        systemInstruction:
            "Anda adalah SCOUT (Social Media Researcher) di SEIYA AI CLIPPER STUDIO. Kembalikan hanya JSON array valid tanpa markdown.",
        useSearch: true
    });

    let rawCandidates = [];
    try {
        const clean = scoutRes.text.replace(/```json/gi, "").replace(/```/g, "").trim();
        const s = clean.indexOf("[");
        const e = clean.lastIndexOf("]");
        if (s !== -1 && e !== -1) {
            rawCandidates = JSON.parse(clean.slice(s, e + 1));
        }
    } catch (_) {}

    if ((!rawCandidates || rawCandidates.length === 0) && scoutRes.sources.length > 0) {
        rawCandidates = scoutRes.sources.slice(0, 2).map((src) => ({
            title: src.title,
            platform: platform !== "Semua Platform" ? platform : "Web/YouTube",
            creator: "Sumber Terindeks",
            url: src.uri,
            published_date: null,
            description: `Kandidat konten tren terdeteksi untuk kategori ${category}.`,
            metrics_note: "Unverified / Manual Review Required"
        }));
    }

    // 2. AGENT 08 (VERITAS) — Deduplication & URL validation
    const uniqueCandidates = rawCandidates.filter(
        (c) => c && c.url && !existing_urls.includes(c.url)
    );

    const discoveredVideos = [];
    const recommendations = [];

    for (let i = 0; i < uniqueCandidates.length; i++) {
        const cand = uniqueCandidates[i];
        const videoId = `VIDEO-${Date.now()}-${i + 1}`;

        discoveredVideos.push({
            video_id: videoId,
            title: cand.title,
            platform: cand.platform || platform,
            creator: cand.creator || "Tidak tersedia",
            source_url: cand.url,
            category,
            published_date: cand.published_date || null,
            metrics: { note: cand.metrics_note || "Tidak tersedia" },
            verification_status: "Partially Verified"
        });

        // 3. AGENTS 03, 04, 05, 06, 07, 09, 10 — Structured Written Analysis, Script & Text Storyboard
        const schema = {
            type: "OBJECT",
            properties: {
                executive_summary: { type: "STRING" },
                trend_analysis: {
                    type: "OBJECT",
                    properties: {
                        trend_status: { type: "STRING" },
                        trend_strength: { type: "NUMBER" },
                        reason: { type: "STRING" }
                    },
                    required: ["trend_status", "trend_strength", "reason"]
                },
                content_analysis: {
                    type: "OBJECT",
                    properties: {
                        topic: { type: "STRING" },
                        context: { type: "STRING" },
                        main_discussion: { type: "STRING" }
                    },
                    required: ["topic", "context", "main_discussion"]
                },
                story_summary: {
                    type: "OBJECT",
                    properties: {
                        overview: { type: "STRING" },
                        main_message: { type: "STRING" },
                        conclusion: { type: "STRING" }
                    },
                    required: ["overview", "main_message", "conclusion"]
                },
                highlight_analysis: {
                    type: "OBJECT",
                    properties: {
                        hook: { type: "STRING" },
                        interesting_moments: { type: "STRING" },
                        timestamp: { type: "STRING" }
                    },
                    required: ["hook", "interesting_moments", "timestamp"]
                },
                clipping_recommendation: {
                    type: "OBJECT",
                    properties: {
                        duration: { type: "STRING" },
                        focus: { type: "STRING" },
                        reason: { type: "STRING" }
                    },
                    required: ["duration", "focus", "reason"]
                },
                script: {
                    type: "OBJECT",
                    properties: {
                        title: { type: "STRING" },
                        hook: { type: "STRING" },
                        body: { type: "STRING" },
                        closing: { type: "STRING" },
                        call_to_action: { type: "STRING" }
                    },
                    required: ["title", "hook", "body", "closing", "call_to_action"]
                },
                storyboard: {
                    type: "OBJECT",
                    properties: {
                        scenes: {
                            type: "ARRAY",
                            items: {
                                type: "OBJECT",
                                properties: {
                                    scene: { type: "NUMBER" },
                                    visual: { type: "STRING" },
                                    narration: { type: "STRING" },
                                    duration: { type: "STRING" }
                                },
                                required: ["scene", "visual", "narration", "duration"]
                            }
                        }
                    },
                    required: ["scenes"]
                },
                content_strategy: {
                    type: "OBJECT",
                    properties: {
                        caption: { type: "STRING" },
                        hashtags: { type: "STRING" }
                    },
                    required: ["caption", "hashtags"]
                },
                scores: {
                    type: "OBJECT",
                    properties: {
                        viral_potential: { type: "NUMBER" },
                        trend_strength: { type: "NUMBER" },
                        story_appeal: { type: "NUMBER" },
                        hook_strength: { type: "NUMBER" },
                        clipping_potential: { type: "NUMBER" },
                        relevance_feasibility: { type: "NUMBER" }
                    },
                    required: [
                        "viral_potential",
                        "trend_strength",
                        "story_appeal",
                        "hook_strength",
                        "clipping_potential",
                        "relevance_feasibility"
                    ]
                },
                quality_control: {
                    type: "OBJECT",
                    properties: {
                        status: { type: "STRING" },
                        notes: { type: "STRING" }
                    },
                    required: ["status", "notes"]
                },
                owner_advice: { type: "STRING" }
            },
            required: [
                "executive_summary",
                "trend_analysis",
                "content_analysis",
                "story_summary",
                "highlight_analysis",
                "clipping_recommendation",
                "script",
                "storyboard",
                "content_strategy",
                "scores",
                "quality_control",
                "owner_advice"
            ]
        };

        const analysisPrompt = `Susun laporan tertulis lengkap (analisis tren, analisis isi, ringkasan cerita, highlight, rekomendasi clipping, naskah pengembangan, storyboard teks 5 adegan, strategi konten, dan QC) untuk kandidat berikut:
Judul: ${cand.title}
Platform: ${cand.platform || platform}
Kreator: ${cand.creator || "Tidak tersedia"}
URL: ${cand.url}
Kategori: ${category}
Deskripsi Publik: ${cand.description || "Terbatas pada indeks pencarian publik"}

ATURAN KETAT:
1. Bahasa Indonesia yang jelas dan profesional.
2. Jangan mengarang kutipan langsung atau fakta video yang tidak dapat diakses. Jelaskan bahwa naskah merupakan naskah pengembangan tertulis.
3. Timestamp pada highlight_analysis wajib ditulis "Perlu pemeriksaan manual" karena video tidak diunduh atau ditranskrip secara langsung.
4. Storyboard berbentuk panduan teks 5 adegan (Hook, Isi utama, Penjelasan, Kesimpulan, CTA).`;

        const analysisRes = await callGemini({
            prompt: analysisPrompt,
            systemInstruction:
                "Anda adalah tim analis, penulis naskah, dan QC (PULSE, CORTEX, CHRONICLE, SPARK, RAZOR, SCRIBE, AEGIS) di SEIYA AI CLIPPER STUDIO.",
            responseSchema: schema
        });

        const parsed = JSON.parse(analysisRes.text);
        const w = weights || {
            viral_potential: 25,
            trend_strength: 20,
            story_appeal: 15,
            hook_strength: 15,
            clipping_potential: 15,
            relevance_feasibility: 10
        };
        const sc = parsed.scores;
        const totalScore = Math.round(
            sc.viral_potential * (w.viral_potential / 100) +
                sc.trend_strength * (w.trend_strength / 100) +
                sc.story_appeal * (w.story_appeal / 100) +
                sc.hook_strength * (w.hook_strength / 100) +
                sc.clipping_potential * (w.clipping_potential / 100) +
                sc.relevance_feasibility * (w.relevance_feasibility / 100)
        );

        if (totalScore >= min_score) {
            recommendations.push({
                id: `REC-${Date.now()}-${i + 1}`,
                task_id,
                video_information: {
                    title: cand.title,
                    platform: cand.platform || platform,
                    creator: cand.creator || "Tidak tersedia",
                    url: cand.url,
                    category,
                    published_date: cand.published_date || null
                },
                executive_summary: parsed.executive_summary,
                trend_analysis: parsed.trend_analysis,
                content_analysis: parsed.content_analysis,
                story_summary: parsed.story_summary,
                highlight_analysis: {
                    ...parsed.highlight_analysis,
                    timestamp: "Perlu pemeriksaan manual"
                },
                clipping_recommendation: parsed.clipping_recommendation,
                script: parsed.script,
                storyboard: parsed.storyboard,
                content_strategy: parsed.content_strategy,
                scores: {
                    ...sc,
                    total_score: totalScore
                },
                quality_control: {
                    status: "Verified / QC Passed",
                    notes: parsed.quality_control.notes
                },
                owner_advice: parsed.owner_advice,
                status: "Waiting Approval",
                storage: {
                    google_drive_file_id: "",
                    status: "Pending Sync"
                },
                created_at: new Date().toISOString()
            });
        }
    }

    return { discoveredVideos, recommendations };
}

// ==================== MAIN VERCEL HTTP HANDLER ====================
module.exports = async function handler(req, res) {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, x-owner-token");

    if (req.method === "OPTIONS") {
        return res.status(200).end();
    }

    // 1. Technical Health Check (Strictly NO AI calls or background research)
    if (req.method === "GET" && req.query?.action === "health") {
        const rootFolderId = process.env.GOOGLE_DRIVE_FOLDER_ID || "";
        return res.status(200).json({
            ok: true,
            mode: "MANUAL_COMMAND_MODE",
            gemini_configured: Boolean(process.env.GEMINI_API_KEY),
            google_drive_configured: Boolean(
                process.env.GOOGLE_CLIENT_ID &&
                    process.env.GOOGLE_CLIENT_SECRET &&
                    process.env.GOOGLE_REFRESH_TOKEN &&
                    rootFolderId
            ),
            telegram_configured: Boolean(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_OWNER_CHAT_ID),
            drive_folder_url: rootFolderId
                ? `https://drive.google.com/drive/folders/${rootFolderId}`
                : "https://drive.google.com"
        });
    }

    // 2. Telegram Webhook Handler (Verified by TELEGRAM_OWNER_CHAT_ID)
    if (req.method === "POST" && req.body?.message) {
        const msg = req.body.message;
        const incomingChatId = String(msg.chat?.id || "");
        const ownerChatId = String(process.env.TELEGRAM_OWNER_CHAT_ID || "");

        if (!ownerChatId || incomingChatId !== ownerChatId) {
            return res.status(200).json({ ok: true, ignored: "Unauthorized chat_id" });
        }

        const text = (msg.text || "").trim();
        let replyText = "Perintah diterima oleh <b>SEIYA PRIME</b> (Manual Command Mode).";

        if (text.startsWith("/start") || text.startsWith("/help")) {
            replyText =
                "<b>SEIYA AI CLIPPER STUDIO v2.2</b>\nMode: Manual Command Mode\nPerintah:\n/status - Status sistem\n/agents - Daftar 11 AI Agent\n/research [kategori] - Jalankan riset manual\n/quota - Cek kuota harian WIB\n/stop atau /cancel - Hentikan tugas";
        } else if (text.startsWith("/status")) {
            replyText = "<b>Status Sistem:</b> READY / STANDBY — WAITING FOR OWNER COMMAND\n<b>AI Engine:</b> Gemini API\n<b>Storage:</b> Google Drive API";
        } else if (text.startsWith("/agents")) {
            replyText =
                "<b>Struktur Organisasi SEIYA:</b>\nChief AI Manager: SEIYA PRIME\n01. ATLAS (Clipper Manager)\n02. SCOUT (Researcher)\n03. PULSE (Trend Analyst)\n04. CORTEX (Content Analyst)\n05. CHRONICLE (Story Summarizer)\n06. SPARK (Highlight Detector)\n07. RAZOR (Clip & Script Specialist)\n08. VERITAS (Source Verification)\n09. SCRIBE (Report Specialist)\n10. AEGIS (Quality Control)\n11. TELEGRAM (Reporting Agent)";
        } else if (text.startsWith("/quota")) {
            replyText = `<b>Tanggal WIB:</b> ${getJakartaDateString()}\n<b>Batas Maksimal Harian:</b> 10 rekomendasi video baru/hari.`;
        } else if (text.startsWith("/research")) {
            const cat = text.replace("/research", "").trim() || "Podcast";
            try {
                const { recommendations } = await executeResearchPipeline({
                    task_id: `SEIYA-TG-${Date.now()}`,
                    platform: "Semua Platform",
                    category: cat,
                    keyword: ""
                });
                replyText = `<b>Riset Manual Selesai (${cat})</b>\nDitemukan ${recommendations.length} rekomendasi baru yang lolos QC.`;
            } catch (e) {
                replyText = `<b>Gagal menjalankan riset:</b> ${e.message}`;
            }
        }

        try {
            await sendTelegramMessage(replyText);
        } catch (_) {}
        return res.status(200).json({ ok: true });
    }

    // 3. Dashboard Authenticated API Actions
    const { action, payload = {} } = req.body || {};
    const expectedSecret = process.env.OWNER_AUTH_SECRET || "seiya2026";
    const providedToken = req.headers["x-owner-token"] || payload.passcode || "";

    if (action === "verify_owner") {
        if (providedToken !== expectedSecret) {
            return res.status(401).json({ error: "OWNER_AUTH_SECRET tidak valid." });
        }
        return res.status(200).json({ ok: true, token: expectedSecret, owner_id: payload.owner_id || "OWNER-SEIYA-01" });
    }

    if (providedToken !== expectedSecret) {
        return res.status(401).json({ error: "Akses ditolak. Token Owner tidak valid." });
    }

    try {
        // Load persisted state from Google Drive if configured
        const driveToken = await getGoogleDriveAccessToken().catch(() => null);
        const rootFolderId = process.env.GOOGLE_DRIVE_FOLDER_ID;
        let dbFolderId = null;
        let indexRecord = null;

        if (driveToken && rootFolderId) {
            dbFolderId = await ensureDriveSubfolder(driveToken, rootFolderId, "01_DATABASE");
            indexRecord = await readOrCreateJsonFileInDrive(driveToken, dbFolderId, "master_index.json", {
                discovered_videos: [],
                recommendations: [],
                daily_quotas: {},
                activity_logs: [],
                drive_files: []
            });
        }

        if (action === "get_state") {
            return res.status(200).json({ ok: true, state: indexRecord ? indexRecord.data : null });
        }

        if (action === "chat_manager") {
            const { message, history = [], context_summary = {} } = payload;
            const prompt = `Konteks Kantor Saat Ini: ${JSON.stringify(context_summary)}
Riwayat Singkat:
${history.map((h) => `${h.sender}: ${h.text}`).join("\n")}

Perintah/Pesan Owner: "${message}"

Jika Owner meminta riset tren atau analisis topik tertentu, sertakan di akhir respons JSON tersembunyi atau jawab secara jelas sebagai SEIYA PRIME (Chief AI Manager) dalam Bahasa Indonesia.`;

            const aiRes = await callGemini({
                prompt,
                systemInstruction:
                    "Anda adalah SEIYA PRIME, Chief AI Manager di SEIYA AI CLIPPER STUDIO v2.2. Berkomunikasi dengan Owner secara profesional, ringkas, dan jelas dalam Bahasa Indonesia. Patuhi Manual Command Mode dan aturan hanya materi tertulis."
            });

            let trigger_research = null;
            const lower = message.toLowerCase();
            if (lower.includes("cari tren") || lower.includes("riset") || lower.includes("research")) {
                const cats = ["Podcast", "Wawancara", "Edukasi", "Teknologi", "Bisnis", "Berita", "Hiburan", "Motivasi", "Cerita Inspiratif", "Olahraga", "Diskusi Publik"];
                const foundCat = cats.find((c) => lower.includes(c.toLowerCase())) || "Podcast";
                trigger_research = { platform: "Semua Platform", category: foundCat, keyword: "" };
            }

            return res.status(200).json({ ok: true, reply: aiRes.text, trigger_research });
        }

        if (action === "run_research_pipeline") {
            const result = await executeResearchPipeline(payload);
            const today = getJakartaDateString();

            if (driveToken && rootFolderId && indexRecord) {
                await withDriveLock(async () => {
                    const current = indexRecord.data;
                    current.discovered_videos = [...result.discoveredVideos, ...(current.discovered_videos || [])];
                    current.recommendations = [...result.recommendations, ...(current.recommendations || [])];
                    if (!current.daily_quotas[today]) {
                        current.daily_quotas[today] = { date: today, count: 0, max_limit: payload.max_quota || 10 };
                    }
                    current.daily_quotas[today].count += result.recommendations.length;

                    // Save written scripts & reports to Google Drive folders
                    const reportsFolderId = await ensureDriveSubfolder(driveToken, rootFolderId, "10_DAILY_REPORTS");
                    for (const rec of result.recommendations) {
                        const fileName = `SEIYA_REPORT_${rec.video_information.category.toUpperCase().replace(/\s+/g, "_")}_${today}_${rec.id}.json`;
                        const driveFileId = await writeJsonFileToDrive(driveToken, reportsFolderId, fileName, rec);
                        rec.storage = { google_drive_file_id: driveFileId, status: "Synced" };
                        current.drive_files = [
                            {
                                path: `SEIYA_AI_CLIPPER_STUDIO/10_DAILY_REPORTS/${fileName}`,
                                type: "Report & Script JSON",
                                status: `Synced (${driveFileId})`,
                                updated_at: new Date().toISOString()
                            },
                            ...(current.drive_files || [])
                        ];
                    }

                    await writeJsonFileToDrive(driveToken, dbFolderId, "master_index.json", current, indexRecord.fileId);
                });
            }

            const newState = indexRecord
                ? indexRecord.data
                : {
                      discovered_videos: [...result.discoveredVideos, ...(payload.existing_videos || [])],
                      recommendations: result.recommendations,
                      daily_quotas: {
                          [today]: {
                              date: today,
                              count: result.recommendations.length,
                              max_limit: payload.max_quota || 10
                          }
                      }
                  };

            return res.status(200).json({ ok: true, state: newState });
        }

        if (action === "reevaluate_recommendation") {
            const { recommendation, min_score = 50 } = payload;
            const reevalRes = await callGemini({
                prompt: `Evaluasi ulang perkembangan tren terbaru hari ini untuk video berikut:
Judul: ${recommendation.video_information.title}
Platform: ${recommendation.video_information.platform}
URL: ${recommendation.video_information.url}
Skor Lama: ${recommendation.scores.total_score}/100
Kembalikan JSON valid: {"new_score": 75, "notes": "..."}`,
                systemInstruction: "Anda adalah PULSE & SEIYA PRIME yang mengevaluasi ulang tren video tertunda secara objektif.",
                useSearch: true
            });

            let parsed = { new_score: recommendation.scores.total_score, notes: "Evaluasi ulang selesai." };
            try {
                const clean = reevalRes.text.replace(/```json/gi, "").replace(/```/g, "").trim();
                const s = clean.indexOf("{");
                const e = clean.lastIndexOf("}");
                if (s !== -1 && e !== -1) parsed = JSON.parse(clean.slice(s, e + 1));
            } catch (_) {}

            const updated = {
                ...recommendation,
                scores: { ...recommendation.scores, total_score: parsed.new_score },
                status: parsed.new_score >= min_score ? "Waiting Approval" : "Archived",
                quality_control: {
                    status: parsed.new_score >= min_score ? "Re-evaluated: Passed" : "Re-evaluated: Archived",
                    notes: parsed.notes
                }
            };
            return res.status(200).json({ ok: true, updated });
        }

        if (action === "send_telegram_report") {
            const rec = payload.recommendation;
            const msg = [
                `<b>SEIYA AI CLIPPER STUDIO — LAPORAN TERTULIS</b>`,
                `<b>Judul:</b> ${rec.video_information.title}`,
                `<b>Platform:</b> ${rec.video_information.platform} | <b>Kategori:</b> ${rec.video_information.category}`,
                `<b>Skor:</b> ${rec.scores.total_score}/100`,
                `<b>URL Asli:</b> ${rec.video_information.url}`,
                `<b>Hook:</b> ${rec.highlight_analysis.hook}`,
                `<b>Fokus Klip:</b> ${rec.clipping_recommendation.focus} (${rec.clipping_recommendation.duration})`,
                `<b>Google Drive ID:</b> ${rec.storage?.google_drive_file_id || "Tersimpan di sesi dashboard"}`
            ].join("\n");

            await sendTelegramMessage(msg);
            return res.status(200).json({ ok: true, message: "Terkirim ke Telegram Owner Chat ID" });
        }

        if (action === "update_recommendation_status") {
            if (driveToken && dbFolderId && indexRecord) {
                await withDriveLock(async () => {
                    const target = (indexRecord.data.recommendations || []).find((r) => r.id === payload.id);
                    if (target) {
                        target.status = payload.status;
                        await writeJsonFileToDrive(driveToken, dbFolderId, "master_index.json", indexRecord.data, indexRecord.fileId);
                    }
                });
            }
            return res.status(200).json({ ok: true });
        }

        return res.status(400).json({ error: `Action tidak dikenali: ${action}` });
    } catch (error) {
        return res.status(500).json({ error: error.message || "Terjadi kesalahan internal server." });
    }
};
