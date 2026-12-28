/**
 * st-chatu8 CG Planner Module (Fork Extension)
 *
 * Implements an end-to-end CG illustration pipeline:
 * 1. Reads recent story body directly from SillyTavern chat[] (no ST preset, strips status/variable tags)
 * 2. Calls an auxiliary LLM (defaults to ST's current main model) via Function Calling / JSON Schema
 *    with `count` as the VERY FIRST field of the schema
 * 3. Resolves character reference images (card portrait map + bananaCharacterPresets + custom JSON)
 * 4. Calls OpenAI-compatible /v1/images/edits with ALL resolved reference images (multi-ref support)
 *    or /v1/images/generations when no refs are attached
 * 5. Binds generated CGs durably to chat[mesId].extra.cg_gallery[swipeId] + character card index
 *    without mutating chat[mesId].mes, and renders them in a同层-friendly floating gallery drawer
 */

const DEFAULT_CG_SETTINGS = {
    enabled: false,
    autoTrigger: true,
    showFloatingGallery: true,
    syncToNativeMedia: true,
    contextDepth: 4,
    extractContentTag: true,
    minCount: 0,
    maxCount: 3,
    concurrency: 2,
    // Auxiliary planner LLM
    llmSource: "st_main", // "st_main" | "chatu8_profile" | "custom"
    chatu8ProfileName: "默认",
    customApiUrl: "",
    customApiKey: "",
    customModel: "",
    outputMode: "auto_fallback", // "function_call" | "json_schema" | "auto_fallback" | "json_text"
    plannerTemperature: 0.4,
    plannerMaxTokens: 8192,
    plannerReasoningEffort: "low", // "none" (omit) | "low" | "medium" | "high"
    fallbackModel: "", // Optional secondary planner model when primary returns Bad Gateway/503/timeout
    systemPrompt: "",
    // Image generation overrides (defaults to Banana / Grok settings when blank)
    useLocalProxy: true,
    useStKeyForImage: true,
    useCustomImageConfig: false,
    imageApiUrl: "",
    imageApiKey: "",
    imageModel: "gpustack/qwen-image-2.1-turbo-tianshu25",
    imageSize: "",
    editsMultiFormat: "image_bracket", // "image_bracket" (image[]) | "image_repeat" (image) | "json_array"
    editsCorsFallbackToJson: true,
    maxRefsPerCg: 8,
    allowGenerationsFallback: true,
    fixedPromptPrefix: "",
    fixedPromptPostfix: "",
    // Reference image library
    autoLoadGensokyoPreset: true,
    includeBananaPresets: true,
    customRefMap: {},
    refSourceUrls: "",
};

const DEFAULT_PLANNER_SYSTEM_PROMPT = `你是一位专业的视觉小说 / Galgame CG 导演与分镜师。
你的任务是阅读当前的正文剧情上下文（不含任何预设或系统设定），决定本轮需要生成几张 CG 插画，并为每一张 CG 编写高质量的画面提示词以及需要传入参考图的角色列表。

核心规则：
1. 你必须通过工具函数 submit_cg_plan（或严格按给定 JSON Schema）返回结果，且第一个字段必须是整数 count（表示本轮要生成的 CG 总数）。
2. count 必须与 cgs 数组的长度严格一致；如果当前剧情纯对话、过场或没有值得配图的画面，可以将 count 设为 0，cgs 设为 []。
3. 合理控制张数：不要硬凑，也不要超过允许的最大张数；优先挑选情绪张力强、场景切换明显、有关键动作或重要角色登场的瞬间。
4. characters 数组中只能填写在【可用参考角色列表】或剧情中实际出场、且需要在画面中保持外貌一致性的角色原名（如 "博丽灵梦"、"雾雨魔理沙"）；纯风景/物品 CG 的 characters 可为空数组 []。
5. prompt 请用自然、具体、画面感强的视觉描述（人物动作、表情、服饰、构图、景别、光线、氛围、背景细节），避免抽象心理描写和对话文本，不要在画面中塞入文字气泡。`;

/**
 * Build the CG plan JSON Schema with `count` guaranteed to be the VERY FIRST property.
 * @param {number} maxCount
 */
export function buildCgPlanSchema(maxCount = 4) {
    const safeMax = Math.max(1, Math.min(12, Number(maxCount) || 4));
    return {
        type: "object",
        properties: {
            count: {
                type: "integer",
                minimum: 0,
                maximum: safeMax,
                description: `本楼层决定生成的 CG 数量（0 到 ${safeMax} 之间的整数，必须与 cgs 数组长度严格一致）`,
            },
            reason: {
                type: "string",
                description: "简述为何规划这些 CG（或为何 count 为 0）",
            },
            cgs: {
                type: "array",
                description: "CG 列表，长度必须严格等于 count",
                items: {
                    type: "object",
                    properties: {
                        anchor: {
                            type: "string",
                            description: "该 CG 对应的正文剧情定位原句片段（15~50字）",
                        },
                        title: {
                            type: "string",
                            description: "该 CG 的简短标题",
                        },
                        prompt: {
                            type: "string",
                            description: "给生图/edit模型的详细画面提示词（场景、构图、光影、动作、表情、服饰、画风细节）",
                        },
                        characters: {
                            type: "array",
                            items: { type: "string" },
                            description: "该 CG 需要传入立绘参考图的角色原名列表（有几个需要就列几个，无人物则空数组）",
                        },
                        size: {
                            type: "string",
                            description: "可选尺寸覆盖，如 1536x1024、1024x1024、1024x1536；不需要覆盖则留空",
                        },
                    },
                    required: ["prompt", "characters"],
                },
            },
        },
        required: ["count", "cgs"],
    };
}

export function buildCgPlanTool(maxCount = 4) {
    return {
        type: "function",
        function: {
            name: "submit_cg_plan",
            description: "提交本楼层的 CG 插画规划，第一个字段必须为 CG 数量 count。",
            parameters: buildCgPlanSchema(maxCount),
        },
    };
}

/**
 * Extract clean story text and structured scene hints from a SillyTavern message.
 */
export function extractStoryBody(rawMes, { extractContentTag = true } = {}) {
    if (!rawMes || typeof rawMes !== "string") {
        return { body: "", hints: { characters: [], expressions: [], locations: [] } };
    }

    const hints = extractSceneHints(rawMes);
    let text = rawMes;

    // 1. Strip thinking / reasoning blocks first
    text = text
        .replace(/<(think|thinking|thought|rethought)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "")
        .replace(/<\/(?:think|thinking|thought|rethought)\s*>/gi, "");

    // 2. If card wraps narrative in <content>...</content> (or custom mainBodyTags), prefer those blocks
    if (extractContentTag) {
        const contentMatches = [];
        const contentRe = /<content\b[^>]*>((?:(?!<content\b)[\s\S])*?)<\/content>/gi;
        let m;
        while ((m = contentRe.exec(text)) !== null) {
            const inner = (m[1] || "").trim();
            if (inner) contentMatches.push(inner);
        }
        if (contentMatches.length > 0) {
            text = contentMatches.join("\n");
        }
    }

    // 3. Strip ERA / VariableInsert / Gensokyo status / choice / media / image tags
    const stripBlockTags = [
        "variable(?:think|insert|edit|delete|patch)",
        "era_data",
        "era_plan",
        "era_extra",
        "EraFCall",
        "UpdateVariable",
        "选项",
        "BGM",
        "bgm",
        "image",
        "images",
        "status",
        "StatusBlock",
        "details",
        "summary",
    ];
    for (const tag of stripBlockTags) {
        const blockRe = new RegExp(`<(${tag})\\b[^>]*>[\\s\\S]*?(?:<\\/\\1\\s*>|$)`, "gi");
        const selfRe = new RegExp(`<(${tag})\\b[^<>]*\\/>`, "gi");
        let prev;
        do {
            prev = text;
            text = text.replace(blockRe, "").replace(selfRe, "");
        } while (text !== prev);
    }

    // 4. Strip self-closing UI tags like <立绘 .../>, <场景 .../>, <音效 .../> (also handles non-ASCII \w in JS)
    text = text.replace(/<(?:立绘|场景|音效|特效|表情|cg|CG)\b[^<>]*\/>/gi, "");
    text = text.replace(/<(?:立绘|场景|音效|特效|表情|cg|CG)\b[^>]*>[\s\S]*?<\/(?:立绘|场景|音效|特效|表情|cg|CG)>/gi, "");
    text = text.replace(/<[^\s<>/]+(?:\s+[^<>]*?)?\/>/g, "");

    // 5. Strip HTML comments and normalize blank lines
    text = text
        .replace(/<!--[\s\S]*?-->/g, "")
        .replace(/\r\n/g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();

    return { body: text, hints };
}

export function extractSceneHints(rawMes) {
    const characters = new Set();
    const expressions = new Set();
    const locations = new Set();
    if (!rawMes || typeof rawMes !== "string") {
        return { characters: [], expressions: [], locations: [] };
    }

    const spriteRe = /<立绘(?:\s+[^<>]*?)?\/?>/gi;
    let m;
    while ((m = spriteRe.exec(rawMes)) !== null) {
        const attrs = m[0] || "";
        const charMatch = attrs.match(/角色\s*=\s*["']([^"']+)["']/);
        const nameMatch = attrs.match(/(?:名字|name)\s*=\s*["']([^"']+)["']/);
        const exprMatch = attrs.match(/表情\s*=\s*["']([^"']+)["']/);
        const picked = (charMatch?.[1] || nameMatch?.[1] || "").trim();
        if (picked) characters.add(picked);
        if (exprMatch?.[1]) expressions.add(`${picked || "角色"}:${exprMatch[1].trim()}`);
    }

    const sceneRe = /<场景(?:\s+([^<>]*?))?\/?>/gi;
    while ((m = sceneRe.exec(rawMes)) !== null) {
        const attrs = m[1] || "";
        const locMatch = attrs.match(/(?:地点|位置|location)\s*=\s*["']([^"']+)["']/);
        if (locMatch?.[1]) locations.add(locMatch[1].trim());
    }
    const scenePairRe = /<场景\b[^>]*>([\s\S]*?)<\/场景>/gi;
    while ((m = scenePairRe.exec(rawMes)) !== null) {
        const inner = (m[1] || "").trim();
        if (inner) locations.add(inner);
    }

    return {
        characters: Array.from(characters),
        expressions: Array.from(expressions),
        locations: Array.from(locations),
    };
}

export function collectRecentStoryContext(chat, mesId, { contextDepth = 4, extractContentTag = true } = {}) {
    if (!Array.isArray(chat) || chat.length === 0) {
        return { combinedBody: "", targetBody: "", hints: { characters: [], expressions: [], locations: [] }, floors: [] };
    }
    const endIdx = Number.isInteger(mesId) ? Math.max(0, Math.min(mesId, chat.length - 1)) : chat.length - 1;
    const floors = [];
    const seenHints = { characters: new Set(), expressions: new Set(), locations: new Set() };

    for (let i = endIdx; i >= 0 && floors.length < contextDepth; i--) {
        const msg = chat[i];
        if (!msg || msg.is_system) continue;
        const { body, hints } = extractStoryBody(msg.mes || "", { extractContentTag });
        if (!body) continue;
        const speaker = msg.is_user ? (msg.name || "用户") : (msg.name || "角色");
        floors.push({ mesId: i, speaker, isUser: Boolean(msg.is_user), body });
        hints.characters.forEach((c) => seenHints.characters.add(c));
        hints.expressions.forEach((e) => seenHints.expressions.add(e));
        hints.locations.forEach((l) => seenHints.locations.add(l));
    }

    floors.reverse();
    const combinedBody = floors
        .map((f) => `【第 ${f.mesId} 楼 · ${f.speaker}】\n${f.body}`)
        .join("\n\n");
    const targetEntry = floors.find((f) => f.mesId === endIdx);
    const targetBody = targetEntry ? targetEntry.body : "";

    return {
        combinedBody,
        targetBody,
        hints: {
            characters: Array.from(seenHints.characters),
            expressions: Array.from(seenHints.expressions),
            locations: Array.from(seenHints.locations),
        },
        floors,
    };
}

/**
 * Normalize and validate raw parsed JSON from auxiliary LLM into a strict CG plan.
 */
export function normalizeCgPlan(raw, { minCount = 0, maxCount = 4 } = {}) {
    if (!raw || typeof raw !== "object") {
        return { count: 0, reason: "无效的规划响应", cgs: [] };
    }
    const safeMin = Math.max(0, Number(minCount) || 0);
    const safeMax = Math.max(safeMin, Math.min(12, Number(maxCount) || 4));

    const rawCgs = Array.isArray(raw.cgs)
        ? raw.cgs
        : Array.isArray(raw.images)
            ? raw.images
            : [];

    const cleanedCgs = [];
    for (let i = 0; i < rawCgs.length; i++) {
        const item = rawCgs[i];
        if (!item || typeof item !== "object") continue;
        const prompt = String(item.prompt || item.tag || "").trim();
        if (!prompt) continue;
        const charsRaw = Array.isArray(item.characters)
            ? item.characters
            : typeof item.character === "string"
                ? [item.character]
                : [];
        const characters = Array.from(
            new Set(charsRaw.map((c) => String(c || "").trim()).filter(Boolean))
        );
        cleanedCgs.push({
            index: cleanedCgs.length,
            anchor: String(item.anchor || "").trim(),
            title: String(item.title || `CG #${cleanedCgs.length + 1}`).trim(),
            prompt,
            characters,
            size: String(item.size || "").trim(),
        });
    }

    let declaredCount = Number(raw.count);
    if (!Number.isFinite(declaredCount)) {
        declaredCount = cleanedCgs.length;
    }
    declaredCount = Math.max(0, Math.min(safeMax, Math.round(declaredCount)));

    let finalCgs = cleanedCgs.slice(0, declaredCount);
    if (finalCgs.length === 0 && declaredCount === 0 && safeMin > 0 && cleanedCgs.length > 0) {
        finalCgs = cleanedCgs.slice(0, Math.min(safeMin, cleanedCgs.length));
    }

    return {
        count: finalCgs.length,
        declaredCount,
        reason: String(raw.reason || "").trim(),
        cgs: finalCgs.map((cg, idx) => ({ ...cg, index: idx })),
    };
}

/**
 * Robustly extract JSON object from model text content (handles code fences & surrounding prose).
 */
export function extractJsonFromText(text) {
    if (!text || typeof text !== "string") return null;
    const cleaned = text
        .replace(/<(?:think|thinking|thought)\b[^>]*>[\s\S]*?<\/(?:think|thinking|thought)\s*>/gi, "")
        .trim();

    const tryParse = (candidate) => {
        try {
            const parsed = JSON.parse(candidate);
            if (parsed && typeof parsed === "object") return parsed;
        } catch (_) {}
        return null;
    };

    // 1. Direct parse
    let parsed = tryParse(cleaned);
    if (parsed) return parsed;

    // 2. ```json ... ``` fenced block
    const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenceMatch) {
        parsed = tryParse(fenceMatch[1].trim());
        if (parsed) return parsed;
    }

    // 3. Balanced brace scan preferring objects containing "count"
    const startIndices = [];
    for (let i = 0; i < cleaned.length; i++) {
        if (cleaned[i] === "{") startIndices.push(i);
    }
    for (const start of startIndices) {
        let depth = 0;
        let inStr = false;
        let escaped = false;
        for (let i = start; i < cleaned.length; i++) {
            const ch = cleaned[i];
            if (inStr) {
                if (escaped) {
                    escaped = false;
                } else if (ch === "\\") {
                    escaped = true;
                } else if (ch === '"') {
                    inStr = false;
                }
                continue;
            }
            if (ch === '"') {
                inStr = true;
            } else if (ch === "{") {
                depth++;
            } else if (ch === "}") {
                depth--;
                if (depth === 0) {
                    const slice = cleaned.slice(start, i + 1);
                    const obj = tryParse(slice);
                    if (obj && ("count" in obj || "cgs" in obj || "images" in obj)) {
                        return obj;
                    }
                    break;
                }
            }
        }
    }
    return null;
}

function normalizeNameKey(name) {
    return String(name || "")
        .trim()
        .toLowerCase()
        .replace(/[\s·・\-_（）()【】\[\]「」『』《》"'’‘]/g, "");
}

function escapeHtml(str) {
    return String(str ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

function resolveEditsUrl(apiUrl, customEditsEndpoint) {
    const base = String(apiUrl || "").trim().replace(/\/+$/, "");
    if (!base) return "";
    if (customEditsEndpoint && customEditsEndpoint.trim()) {
        const custom = customEditsEndpoint.trim();
        if (/^https?:\/\//i.test(custom)) return custom;
        return base + (custom.startsWith("/") ? custom : "/" + custom);
    }
    if (/\/images\/edits$/i.test(base) || /\/image\/edit$/i.test(base)) return base;
    if (/\/images\/generations$/i.test(base) || /\/image\/generation$/i.test(base)) {
        return base.replace(/\/images?\/generations?$/i, "/images/edits");
    }
    if (/\/v1$/i.test(base) || /\/v1beta$/i.test(base)) return base + "/images/edits";
    return base + "/v1/images/edits";
}

function resolveGenerationsUrl(apiUrl, customGenEndpoint) {
    const base = String(apiUrl || "").trim().replace(/\/+$/, "");
    if (!base) return "";
    if (customGenEndpoint && customGenEndpoint.trim()) {
        const custom = customGenEndpoint.trim();
        if (/^https?:\/\//i.test(custom)) return custom;
        return base + (custom.startsWith("/") ? custom : "/" + custom);
    }
    if (/\/images\/generations$/i.test(base) || /\/image\/generation$/i.test(base)) return base;
    if (/\/images\/edits$/i.test(base) || /\/image\/edit$/i.test(base)) {
        return base.replace(/\/images?\/edits?$/i, "/images/generations");
    }
    if (/\/v1$/i.test(base) || /\/v1beta$/i.test(base)) return base + "/images/generations";
    return base + "/v1/images/generations";
}

async function blobToDataUrl(blob) {
    return await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onloadend = () => resolve(reader.result);
        reader.onerror = reject;
        reader.readAsDataURL(blob);
    });
}

async function extractImageFromApiResponse(jsonResult) {
    const item =
        jsonResult?.data?.[0] ||
        (Array.isArray(jsonResult?.images)
            ? typeof jsonResult.images[0] === "string"
                ? { b64_json: jsonResult.images[0] }
                : jsonResult.images[0]
            : null) ||
        (jsonResult?.image ? { b64_json: jsonResult.image } : null);

    if (!item) {
        throw new Error(`生图响应缺少图片数据: ${JSON.stringify(jsonResult).slice(0, 400)}`);
    }

    const rawB64 = item.b64_json || item.base64;
    if (rawB64) {
        return rawB64.startsWith("data:image") ? rawB64 : `data:image/png;base64,${rawB64}`;
    }
    if (item.url) {
        const resp = await fetch(item.url);
        if (!resp.ok) throw new Error(`下载生成图片失败: HTTP ${resp.status}`);
        const blob = await resp.blob();
        return await blobToDataUrl(blob);
    }
    throw new Error("生图响应中 b64_json 与 url 均为空");
}

export function initCgPlannerModule(bridge) {
    const {
        extensionName,
        extensionFolderPath,
        defaultSettings,
        saveSettingsDebounced,
        getContext,
        saveChatImage,
        getChatImage,
        deleteChatImage,
        getImageFromTurnData,
        taskQueue,
        TaskType,
        TaskStatus,
        addLog,
        openSettingsTab,
    } = bridge;

    const TAG = "[st-chatu8 CG]";
    const log = (...args) => {
        console.log(TAG, ...args);
        if (typeof addLog === "function") {
            addLog(`[CG] ${args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ")}`);
        }
    };

    let processedKeys = new Set();
    let lastGenChatLength = 0;
    let lastGenSwipeLen = 0;
    let activeRunCount = 0;
    let gensokyoPresetCache = null;
    let activeFloorMesId = -1;
    let activeFloorSwipeId = 0;
    const objectUrlCache = new Map(); // imageId -> { dataUrl, refs }
    const proxyState = { checked: false, available: false, hasCustomKey: false };

    async function probeLocalProxy(force = false) {
        if (proxyState.checked && !force) return proxyState;
        try {
            const ctx = getContext();
            const resp = await fetch("/api/plugins/st-chatu8-cg-proxy/health", {
                method: "GET",
                headers: ctx.getRequestHeaders ? ctx.getRequestHeaders() : {},
                cache: "no-cache",
            });
            if (resp.ok) {
                const data = await resp.json();
                proxyState.checked = true;
                proxyState.available = Boolean(data?.ok);
                proxyState.hasCustomKey = Boolean(data?.hasCustomKey);
                return proxyState;
            }
        } catch (_) {}
        proxyState.checked = true;
        proxyState.available = false;
        proxyState.hasCustomKey = false;
        return proxyState;
    }

    function ensureSettings() {
        const ctx = getContext();
        const extSettings = ctx.extensionSettings;
        if (!extSettings[extensionName]) {
            extSettings[extensionName] = JSON.parse(JSON.stringify(defaultSettings || {}));
        }
        if (!extSettings[extensionName].cgPlanner) {
            extSettings[extensionName].cgPlanner = JSON.parse(JSON.stringify(DEFAULT_CG_SETTINGS));
        } else {
            extSettings[extensionName].cgPlanner = {
                ...JSON.parse(JSON.stringify(DEFAULT_CG_SETTINGS)),
                ...extSettings[extensionName].cgPlanner,
            };
        }
        return extSettings[extensionName].cgPlanner;
    }

    function getRootSettings() {
        const ctx = getContext();
        return ctx.extensionSettings?.[extensionName] || {};
    }

    function getCurrentChatKey() {
        const ctx = getContext();
        return String(ctx.getCurrentChatId?.() || ctx.chatId || "default_chat");
    }

    function getCurrentCharacterInfo() {
        const ctx = getContext();
        const chid = ctx.characterId;
        const charObj = chid !== undefined && chid !== null ? ctx.characters?.[chid] : null;
        const name = charObj?.name || ctx.name2 || "";
        const avatar = charObj?.avatar || "";
        return {
            chid,
            name,
            avatar,
            cardKey: avatar || name || "unknown_char",
            charObj,
        };
    }

    // ==================== Reference Image Registry ====================

    async function loadBundledGensokyoRefs() {
        if (gensokyoPresetCache) return gensokyoPresetCache;
        try {
            const url = `${extensionFolderPath}/modules/presets/gensokyo-refs.json`;
            const resp = await fetch(url, { cache: "no-cache" });
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
            gensokyoPresetCache = await resp.json();
            return gensokyoPresetCache;
        } catch (err) {
            console.warn(TAG, "Failed to load bundled Gensokyo refs:", err);
            return {};
        }
    }

    function parseRefMapFromScriptText(scriptText) {
        const map = {};
        if (!scriptText || typeof scriptText !== "string") return map;
        const re = /name\s*:\s*['"]([^'"]{1,40})['"]\s*,\s*pic\s*:\s*['"](https?:\/\/[^'"]+)['"]/g;
        let m;
        while ((m = re.exec(scriptText)) !== null) {
            const name = m[1].trim();
            const pic = m[2].trim();
            if (name && pic && !map[name]) map[name] = pic;
        }
        return map;
    }

    function extractUrlSlugAliases(picUrl) {
        const aliases = [];
        if (!picUrl || typeof picUrl !== "string") return aliases;
        const m = picUrl.match(/\/char\/([^/?#]+)\//i) || picUrl.match(/\/([^/_?#]+)(?:_\d+)?\/normal\./i);
        if (m && m[1]) {
            const rawSlug = m[1].toLowerCase();
            aliases.push(rawSlug);
            const stripped = rawSlug.replace(/_\d+$/, "");
            if (stripped && stripped !== rawSlug) aliases.push(stripped);
            const parts = stripped.split(/[-_]/).filter(Boolean);
            if (parts.length > 1) {
                for (const p of parts) {
                    if (p.length >= 3) aliases.push(p);
                }
            }
        }
        return aliases;
    }

    async function buildEffectiveRefMap() {
        const cfg = ensureSettings();
        const root = getRootSettings();
        const charInfo = getCurrentCharacterInfo();
        const merged = {};

        // 1. Built-in Gensokyo preset (auto-enabled when card looks like Gensokyo or manually loaded)
        const isGensokyoCard =
            /幻想乡|东方|gensokyo|gsk/i.test(charInfo.name || "") ||
            Boolean(charInfo.charObj?.data?.extensions?.tavern_helper);
        if (cfg.autoLoadGensokyoPreset && isGensokyoCard) {
            const gsk = await loadBundledGensokyoRefs();
            Object.assign(merged, gsk);
        }

        // 2. User custom ref map (overrides preset)
        if (cfg.customRefMap && typeof cfg.customRefMap === "object") {
            for (const [k, v] of Object.entries(cfg.customRefMap)) {
                if (k && typeof v === "string" && v.trim()) {
                    merged[k.trim()] = v.trim();
                }
            }
        }

        const slugToName = new Map();
        for (const [charName, picUrl] of Object.entries(merged)) {
            for (const slug of extractUrlSlugAliases(picUrl)) {
                if (!slugToName.has(slug)) slugToName.set(slug, charName);
            }
        }

        return {
            map: merged,
            slugToName,
            includeBanana: Boolean(cfg.includeBananaPresets),
            bananaPresets: root.bananaCharacterPresets || {},
        };
    }

    async function resolveRefsForCharacters(requestedChars = [], hintText = "") {
        const cfg = ensureSettings();
        const maxRefs = Math.max(1, Math.min(16, Number(cfg.maxRefsPerCg) || 8));
        const { map, slugToName, includeBanana, bananaPresets } = await buildEffectiveRefMap();

        const normalizedIndex = new Map();
        for (const [charName, picUrl] of Object.entries(map)) {
            const entry = { name: charName, value: picUrl, source: "card_map" };
            const normName = normalizeNameKey(charName);
            if (normName && !normalizedIndex.has(normName)) {
                normalizedIndex.set(normName, entry);
            }
            for (const slug of extractUrlSlugAliases(picUrl)) {
                const normSlug = normalizeNameKey(slug);
                if (normSlug && !normalizedIndex.has(normSlug)) {
                    normalizedIndex.set(normSlug, entry);
                }
            }
        }

        const results = [];
        const seenValues = new Set();

        const pushUnique = (entry) => {
            if (!entry?.value || seenValues.has(entry.value) || results.length >= maxRefs) return;
            seenValues.add(entry.value);
            results.push(entry);
        };

        // Helper to match one character name
        const matchOneName = async (rawName) => {
            const trimmed = String(rawName || "").trim();
            if (!trimmed) return;
            const norm = normalizeNameKey(trimmed);

            // Exact normalized match in card/custom map
            if (normalizedIndex.has(norm)) {
                pushUnique(normalizedIndex.get(norm));
            } else {
                // Partial match for shortened/full names (e.g., "灵梦" -> "博丽灵梦")
                for (const [kNorm, entry] of normalizedIndex.entries()) {
                    if (kNorm.includes(norm) || norm.includes(kNorm)) {
                        pushUnique(entry);
                        break;
                    }
                }
            }

            // Also search bananaCharacterPresets triggers
            if (includeBanana && bananaPresets) {
                for (const [presetName, preset] of Object.entries(bananaPresets)) {
                    const triggers = String(preset?.triggers || "")
                        .split("|")
                        .map((t) => t.trim())
                        .filter(Boolean);
                    const nameHit =
                        normalizeNameKey(presetName) === norm ||
                        triggers.some((t) => {
                            const tn = normalizeNameKey(t);
                            return tn && (tn === norm || norm.includes(tn) || tn.includes(norm));
                        });
                    if (nameHit && preset.conversation && typeof getImageFromTurnData === "function") {
                        const uImg = await getImageFromTurnData(preset.conversation.user);
                        if (uImg) pushUnique({ name: `${trimmed} (Banana预设)`, value: uImg, source: "banana_preset" });
                        const mImg = await getImageFromTurnData(preset.conversation.model);
                        if (mImg) pushUnique({ name: `${trimmed} (Banana预设2)`, value: mImg, source: "banana_preset" });
                        break;
                    }
                }
            }
        };

        for (const name of requestedChars) {
            await matchOneName(name);
        }

        // Fallback: if requestedChars was empty or yielded nothing, scan hint names present in prompt
        if (results.length === 0 && hintText) {
            const normHint = normalizeNameKey(hintText);
            for (const [kNorm, entry] of normalizedIndex.entries()) {
                if (kNorm.length >= 2 && normHint.includes(kNorm)) {
                    pushUnique(entry);
                }
            }
            if (results.length === 0 && includeBanana && bananaPresets) {
                for (const [presetName, preset] of Object.entries(bananaPresets)) {
                    const triggers = String(preset?.triggers || "")
                        .split("|")
                        .map((t) => t.trim())
                        .filter((t) => t && t !== "触发词1" && t !== "触发词2");
                    if (
                        triggers.some((t) => hintText.toLowerCase().includes(t.toLowerCase())) &&
                        preset.conversation &&
                        typeof getImageFromTurnData === "function"
                    ) {
                        const uImg = await getImageFromTurnData(preset.conversation.user);
                        if (uImg) pushUnique({ name: `${presetName} (Banana)`, value: uImg, source: "banana_preset" });
                        const mImg = await getImageFromTurnData(preset.conversation.model);
                        if (mImg) pushUnique({ name: `${presetName} (Banana2)`, value: mImg, source: "banana_preset" });
                    }
                }
            }
        }

        return results;
    }

    // ==================== Auxiliary LLM Planner ====================

    function parseXmlToolCall(text) {
        if (!text || typeof text !== "string") return null;
        if (!/<tool_call/i.test(text) && !/<arg_key>/i.test(text)) return null;
        const obj = {};
        const re = /<arg_key>([\s\S]*?)<\/arg_key>\s*<arg_value>([\s\S]*?)<\/arg_value>/gi;
        let m;
        while ((m = re.exec(text)) !== null) {
            const key = (m[1] || "").trim();
            const rawVal = (m[2] || "").trim();
            if (!key) continue;
            try {
                obj[key] = JSON.parse(rawVal);
            } catch (_) {
                obj[key] = rawVal;
            }
        }
        if ("count" in obj || "cgs" in obj || "images" in obj) return obj;
        return null;
    }

    async function callAuxiliaryPlannerLLM({ systemPrompt, userPrompt, maxCount, outputMode, signal, primaryModel }) {
        const cfg = ensureSettings();
        const ctx = getContext();
        const schema = buildCgPlanSchema(maxCount);
        const tool = buildCgPlanTool(maxCount);

        const messages = [
            { role: "system", content: systemPrompt },
            { role: "user", content: userPrompt },
        ];

        const primaryModelName = String(primaryModel || ctx.getChatCompletionModel?.() || ctx.chatCompletionSettings?.custom_model || "");
        const isGlmToolChoiceIssue = /glm-?5/i.test(primaryModelName);
        const baseOrder =
            outputMode === "auto_fallback"
                ? ["function_call", "json_schema", "json_text"]
                : outputMode === "json_schema"
                    ? ["json_schema", "function_call", "json_text"]
                    : outputMode === "function_call"
                    ? ["function_call", "json_schema", "json_text"]
                    : ["json_text", "json_schema"];
        // glm-5.x rejects forced tool_choice with Bad Gateway on GPUStack gateways; prefer json_schema first
        const attemptOrder = isGlmToolChoiceIssue
            ? ["json_schema", ...baseOrder.filter((m) => m !== "json_schema")]
            : baseOrder;

        let lastError = null;
        const modelQueue = [primaryModel || ""];
        const fb = String(cfg.fallbackModel || "").trim();
        if (fb && fb !== primaryModel) modelQueue.push(fb);

        for (let modelIdx = 0; modelIdx < modelQueue.length; modelIdx++) {
            const modelOverride = modelQueue[modelIdx] || "";
            if (modelIdx > 0) {
                log(`Primary planner model failed (${lastError?.message || "unknown"}); retrying with fallbackModel="${modelOverride}"...`);
            }
            const modesForModel = modelIdx > 0 ? ["json_schema", "function_call", "json_text"] : attemptOrder;
            for (const mode of modesForModel) {
                const controller = new AbortController();
                let timeoutId = null;
                const onExternalAbort = () => controller.abort();
                if (signal) {
                    if (signal.aborted) controller.abort();
                    else signal.addEventListener("abort", onExternalAbort, { once: true });
                }
                timeoutId = setTimeout(() => controller.abort(), 180000);
                try {
                    const rawResult = await dispatchPlannerRequest({
                        cfg,
                        ctx,
                        messages,
                        schema,
                        tool,
                        mode,
                        modelOverride,
                        signal: controller.signal,
                    });
                    const parsedJson =
                        rawResult.parsedObject ||
                        parseXmlToolCall(rawResult.text || "") ||
                        extractJsonFromText(rawResult.text || "");
                    if (parsedJson) {
                        return {
                            raw: parsedJson,
                            modeUsed: modelOverride && modelIdx > 0 ? `${mode} (fallback:${modelOverride})` : mode,
                            rawText: rawResult.text || JSON.stringify(parsedJson),
                        };
                    }
                    lastError = new Error(`模式 ${mode} 未返回有效 JSON 结构`);
                    log(`Planner mode ${mode}${modelOverride ? " @ " + modelOverride : ""} returned unparseable payload, trying fallback...`);
                } catch (err) {
                    if ((signal && signal.aborted) || (err?.name === "AbortError" && signal?.aborted)) {
                        throw err;
                    }
                    lastError = err?.name === "AbortError" ? new Error("辅助 LLM 规划请求超时 (180s)") : err;
                    log(`Planner mode ${mode}${modelOverride ? " @ " + modelOverride : ""} failed: ${lastError.message}`);
                } finally {
                    clearTimeout(timeoutId);
                    if (signal) signal.removeEventListener("abort", onExternalAbort);
                }
            }
        }
        throw lastError || new Error("辅助 LLM 规划请求失败");
    }

    async function dispatchPlannerRequest({ cfg, ctx, messages, schema, tool, mode, modelOverride = "", signal }) {
        const useStProxy = cfg.llmSource === "st_main" || cfg.llmSource === "chatu8_profile";
        const root = getRootSettings();
        const oai = ctx.chatCompletionSettings || {};
        const mainApi = ctx.mainApi;

        let effectiveMode = mode;
        // Non-chat-completion ST API falls back to generateRaw with jsonSchema
        if (cfg.llmSource === "st_main" && mainApi !== "openai") {
            const rawStr = await ctx.generateRaw({
                prompt: messages[1].content,
                systemPrompt: `${messages[0].content}\n\n请严格输出符合以下 JSON Schema 的纯 JSON（第一个字段必须是 count）：\n${JSON.stringify(schema, null, 2)}`,
                responseLength: cfg.plannerMaxTokens || 4096,
                jsonSchema: {
                    name: "cg_plan",
                    description: "CG illustration plan with count first",
                    strict: true,
                    value: schema,
                },
            });
            const text = typeof rawStr === "string" ? rawStr : JSON.stringify(rawStr);
            return { text, parsedObject: typeof rawStr === "object" ? rawStr : null };
        }

        // Build target URL / headers / body
        let requestUrl;
        let requestHeaders;
        let requestBody;

        if (cfg.llmSource === "st_main") {
            const source = oai.chat_completion_source || "custom";
            const model =
                modelOverride ||
                ctx.getChatCompletionModel?.() ||
                oai.custom_model ||
                oai.openai_model ||
                "";
            if (!model) {
                throw new Error("未能读取到 SillyTavern 当前主模型名称，请检查 API 连接设置");
            }
            requestUrl = "/api/backends/chat-completions/generate";
            requestHeaders = ctx.getRequestHeaders();
            requestBody = {
                chat_completion_source: source,
                model,
                messages,
                stream: false,
                temperature: Number(cfg.plannerTemperature ?? 0.4),
                max_tokens: Number(cfg.plannerMaxTokens || 4096),
            };
            if (source === "custom") {
                requestBody.custom_url = oai.custom_url || "";
                if (oai.custom_include_headers) requestBody.custom_include_headers = oai.custom_include_headers;
                // NOTE: intentionally do NOT forward oai.custom_include_body here.
                // Users often set `continue_final_message: true` for roleplay prefilling,
                // which breaks structured JSON-schema / tool-call planner requests.
            } else if (source === "openrouter" || source === "makersuite" || source === "mistralai" || source === "deepseek" || source === "xai") {
                if (oai.reverse_proxy) requestBody.reverse_proxy = oai.reverse_proxy;
                if (oai.proxy_password) requestBody.proxy_password = oai.proxy_password;
            }
        } else if (cfg.llmSource === "chatu8_profile") {
            const profileName = cfg.chatu8ProfileName || "默认";
            const profile = root.llm_profiles?.[profileName];
            if (!profile || !profile.api_url || !profile.model) {
                throw new Error(`智绘姬 LLM 配置 "${profileName}" 未完整填写 api_url 或 model`);
            }
            const baseUrl = profile.api_url.replace(/\/+$/, "");
            const useBypass = Boolean(profile.bypass_proxy);
            requestUrl = useBypass ? `${baseUrl}/chat/completions` : "/api/backends/chat-completions/generate";
            requestHeaders = useBypass
                ? { "Content-Type": "application/json", Authorization: `Bearer ${profile.api_key || ""}` }
                : ctx.getRequestHeaders();
            requestBody = useBypass
                ? {
                      model: profile.model,
                      messages,
                      stream: false,
                      temperature: Number(cfg.plannerTemperature ?? 0.4),
                      max_tokens: Number(cfg.plannerMaxTokens || 4096),
                  }
                : {
                      chat_completion_source: "custom",
                      custom_url: baseUrl,
                      custom_include_headers: `Authorization: "Bearer ${profile.api_key || ""}"`,
                      model: profile.model,
                      messages,
                      stream: false,
                      temperature: Number(cfg.plannerTemperature ?? 0.4),
                      max_tokens: Number(cfg.plannerMaxTokens || 4096),
                  };
        } else {
            // Custom independent OpenAI-compatible config
            const baseUrl = (cfg.customApiUrl || "").trim().replace(/\/+$/, "");
            const model = modelOverride || (cfg.customModel || "").trim();
            if (!baseUrl || !model) {
                throw new Error("独立辅助模型未填写 API 地址或模型名称");
            }
            requestUrl = `${baseUrl}/chat/completions`;
            requestHeaders = {
                "Content-Type": "application/json",
                Authorization: `Bearer ${(cfg.customApiKey || "").trim()}`,
            };
            requestBody = {
                model,
                messages,
                stream: false,
                temperature: Number(cfg.plannerTemperature ?? 0.4),
                max_tokens: Number(cfg.plannerMaxTokens || 4096),
            };
        }

        // Apply reasoning_effort override.
        // Reasoning models (glm-5.x / deepseek etc.) default to heavy thinking when omitted,
        // frequently exceeding the gateway timeout; default to "low" for them even if legacy saved setting is "none".
        let effort = cfg.plannerReasoningEffort || "";
        const targetModelName = String(requestBody.model || "").toLowerCase();
        if ((!effort || effort === "none") && /glm-?5|deepseek|reasoner|thinking|qwen3/i.test(targetModelName)) {
            effort = "low";
        }
        if (effort && effort !== "none") {
            requestBody.reasoning_effort = effort;
        }
        // Reasoning models may spend most of max_tokens on hidden reasoning before emitting JSON.
        // Ensure enough token budget for GLM / DeepSeek style thinking models.
        if (/glm-?5|deepseek|reasoner|thinking|qwen3/i.test(targetModelName)) {
            requestBody.max_tokens = Math.max(Number(requestBody.max_tokens) || 4096, 8192);
        }

        // Attach structured output constraints
        if (effectiveMode === "function_call") {
            requestBody.tools = [tool];
            requestBody.tool_choice = { type: "function", function: { name: "submit_cg_plan" } };
        } else if (effectiveMode === "json_schema") {
            if (cfg.llmSource === "custom") {
                requestBody.response_format = {
                    type: "json_schema",
                    json_schema: {
                        name: "cg_plan",
                        strict: true,
                        schema,
                    },
                };
            } else {
                requestBody.json_schema = {
                    name: "cg_plan",
                    description: "CG plan with count as first field",
                    strict: true,
                    value: schema,
                };
            }
        } else {
            // json_text fallback: enforce schema explicitly in user message
            requestBody.messages = [
                messages[0],
                {
                    role: "user",
                    content: `${messages[1].content}\n\n请只输出一个合法 JSON 对象（不要附加任何 Markdown 说明），且第一个字段必须是 "count"，Schema 如下：\n${JSON.stringify(schema)}`,
                },
            ];
        }

        const resp = await fetch(requestUrl, {
            method: "POST",
            headers: requestHeaders,
            body: JSON.stringify(requestBody),
            signal,
        });

        if (!resp.ok) {
            const errText = await resp.text().catch(() => "");
            throw new Error(`辅助 LLM HTTP ${resp.status}: ${errText.slice(0, 300)}`);
        }

        const json = await resp.json();
        if (json?.error) {
            throw new Error(json.error.message || JSON.stringify(json.error));
        }

        const msg = json?.choices?.[0]?.message;
        if (!msg) {
            throw new Error(`辅助 LLM 响应缺少 choices[0].message: ${JSON.stringify(json).slice(0, 300)}`);
        }

        // Check tool_calls first
        if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
            const tc =
                msg.tool_calls.find((c) => c?.function?.name === "submit_cg_plan") ||
                msg.tool_calls[0];
            const argStr = tc?.function?.arguments || "";
            const parsed = typeof argStr === "string" ? extractJsonFromText(argStr) : argStr;
            if (parsed) {
                return { parsedObject: parsed, text: typeof argStr === "string" ? argStr : JSON.stringify(argStr) };
            }
        }

        const textContent = Array.isArray(msg.content)
            ? msg.content.filter((p) => p?.type === "text").map((p) => p.text).join("\n")
            : String(msg.content || "");

        const xmlParsed = parseXmlToolCall(textContent);
        if (xmlParsed) {
            return { parsedObject: xmlParsed, text: textContent };
        }

        return { parsedObject: null, text: textContent };
    }

    // ==================== Edit / Multi-Ref Image Generation ====================

    function resolveImageBackendConfig() {
        const cfg = ensureSettings();
        const root = getRootSettings();
        const banana = root.banana || {};
        const ctx = getContext();
        const useCustom = Boolean(cfg.useCustomImageConfig);
        const placeholderUrls = new Set(["", "http://localhost:8008", "https://localhost:8008", "http://localhost:7860", "http://localhost:8188"]);
        const placeholderModels = new Set(["", "gemini-2.5-flash-image"]);
        const stCustomUrl = String(ctx.chatCompletionSettings?.custom_url || cfg.imageApiUrl || "").trim();
        let apiUrl = useCustom && cfg.imageApiUrl ? cfg.imageApiUrl : banana.apiUrl || cfg.imageApiUrl || "";
        apiUrl = String(apiUrl || "").trim();
        if (placeholderUrls.has(apiUrl)) apiUrl = stCustomUrl;
        let model = useCustom && cfg.imageModel ? cfg.imageModel : banana.editModel || banana.model || cfg.imageModel || "";
        model = String(model || "").trim();
        if (placeholderModels.has(model)) model = "gpustack/qwen-image-2.1-turbo-tianshu25";
        return {
            apiUrl,
            apiKey: (useCustom && cfg.imageApiKey ? cfg.imageApiKey : banana.apiKey || "").trim(),
            model,
            size: (useCustom && cfg.imageSize ? cfg.imageSize : cfg.imageSize || banana.imageSize || "1024x1024").trim(),
            grokRefImageParam: banana.grokRefImageParam || "auto",
            grokResponseFormat: banana.grokResponseFormat || "none",
            grokEditsEndpoint: banana.grokEditsEndpoint || "",
            grokGenerationsEndpoint: banana.grokGenerationsEndpoint || "",
            multiFormat: cfg.editsMultiFormat || "image_bracket",
            corsFallbackToJson: cfg.editsCorsFallbackToJson !== false,
            allowGenerationsFallback: cfg.allowGenerationsFallback !== false,
            useLocalProxy: cfg.useLocalProxy !== false,
            useStKeyForImage: cfg.useStKeyForImage !== false,
            fixedPromptPrefix: (cfg.fixedPromptPrefix || "").trim(),
            fixedPromptPostfix: (cfg.fixedPromptPostfix || "").trim(),
        };
    }

    async function generateSingleCgImage({ cgItem, refs, sizeOverride, signal }) {
        const imgCfg = resolveImageBackendConfig();
        const ctx = getContext();
        if (!imgCfg.apiUrl && !ctx.chatCompletionSettings?.custom_url) {
            throw new Error("生图 API 地址未配置，请在「Banana /grok」或「CG 规划」页填写 API 地址（如 http://10.126.126.3:3425/v1）");
        }
        const proxy = imgCfg.useLocalProxy ? await probeLocalProxy() : { available: false, hasCustomKey: false };
        const canUseProxy = Boolean(proxy.available);
        const hasManualKey = Boolean(imgCfg.apiKey && imgCfg.apiKey !== "123456" && imgCfg.apiKey !== "000000");
        const hasServerKey = canUseProxy && Boolean(proxy.hasCustomKey) && imgCfg.useStKeyForImage;
        if (!hasManualKey && !hasServerKey) {
            throw new Error("生图 API Key 未配置，请在「CG 规划」或「Banana /grok」页填写有效 API Key，或开启本地代理复用酒馆 Key");
        }
        const model = imgCfg.model || "gpustack/qwen-image-2.1-turbo-tianshu25";
        const size = (sizeOverride || cgItem.size || imgCfg.size || "1024x1024").trim();
        const finalPrompt = [imgCfg.fixedPromptPrefix, cgItem.prompt, imgCfg.fixedPromptPostfix]
            .filter(Boolean)
            .join(", ");

        const refValues = refs.map((r) => r.value).filter(Boolean);
        const useEdits = refValues.length > 0 && imgCfg.grokRefImageParam !== "disabled";

        if (useEdits) {
            if (canUseProxy) {
                const proxyUrl = "/api/plugins/st-chatu8-cg-proxy/edits";
                log(`Calling local CG proxy /edits (${model}, ${refValues.length} refs, ${size}, format=${imgCfg.multiFormat})`);
                const resp = await fetch(proxyUrl, {
                    method: "POST",
                    headers: ctx.getRequestHeaders(),
                    body: JSON.stringify({
                        apiUrl: imgCfg.apiUrl || ctx.chatCompletionSettings?.custom_url || "",
                        apiKey: hasManualKey ? imgCfg.apiKey : "",
                        useStCustomKey: Boolean(imgCfg.useStKeyForImage),
                        model,
                        prompt: finalPrompt,
                        images: refValues,
                        size,
                        multiFormat: imgCfg.multiFormat,
                        responseFormat: imgCfg.grokResponseFormat,
                        customEndpoint: imgCfg.grokEditsEndpoint,
                    }),
                    signal,
                });
                if (!resp.ok) {
                    const errText = await resp.text().catch(() => "");
                    throw new Error(`本地代理 Edits 失败 (HTTP ${resp.status}): ${errText.slice(0, 400)}`);
                }
                return await extractImageFromApiResponse(await resp.json());
            }

            const editsUrl = resolveEditsUrl(imgCfg.apiUrl, imgCfg.grokEditsEndpoint);
            return await sendMultiRefEditsRequest({
                editsUrl,
                apiKey: imgCfg.apiKey,
                model,
                prompt: finalPrompt,
                size,
                refValues,
                multiFormat: imgCfg.multiFormat,
                responseFormat: imgCfg.grokResponseFormat,
                corsFallbackToJson: imgCfg.corsFallbackToJson,
                signal,
            });
        }

        if (!imgCfg.allowGenerationsFallback) {
            throw new Error(`CG「${cgItem.title}」没有匹配到任何参考图，且已关闭纯文生图回退`);
        }

        if (canUseProxy) {
            const proxyUrl = "/api/plugins/st-chatu8-cg-proxy/generations";
            log(`Calling local CG proxy /generations (${model}, ${size}) for "${cgItem.title}"`);
            const resp = await fetch(proxyUrl, {
                method: "POST",
                headers: ctx.getRequestHeaders(),
                body: JSON.stringify({
                    apiUrl: imgCfg.apiUrl || ctx.chatCompletionSettings?.custom_url || "",
                    apiKey: hasManualKey ? imgCfg.apiKey : "",
                    useStCustomKey: Boolean(imgCfg.useStKeyForImage),
                    model,
                    prompt: finalPrompt,
                    size,
                    responseFormat: imgCfg.grokResponseFormat,
                    customEndpoint: imgCfg.grokGenerationsEndpoint,
                }),
                signal,
            });
            if (!resp.ok) {
                const errText = await resp.text().catch(() => "");
                throw new Error(`本地代理文生图失败 (HTTP ${resp.status}): ${errText.slice(0, 400)}`);
            }
            return await extractImageFromApiResponse(await resp.json());
        }

        const genUrl = resolveGenerationsUrl(imgCfg.apiUrl, imgCfg.grokGenerationsEndpoint);
        const payload = {
            model,
            prompt: finalPrompt,
            n: 1,
            size,
        };
        if (imgCfg.grokResponseFormat && imgCfg.grokResponseFormat !== "none") {
            payload.response_format = imgCfg.grokResponseFormat;
        }
        log(`Calling /images/generations (${model}, ${size}) for "${cgItem.title}"`);
        const resp = await fetch(genUrl, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${imgCfg.apiKey}`,
            },
            body: JSON.stringify(payload),
            signal,
        });
        if (!resp.ok) {
            const errText = await resp.text().catch(() => "");
            throw new Error(`文生图请求失败 (HTTP ${resp.status}): ${errText.slice(0, 300)}`);
        }
        const result = await resp.json();
        return await extractImageFromApiResponse(result);
    }

    async function sendMultiRefEditsRequest({
        editsUrl,
        apiKey,
        model,
        prompt,
        size,
        refValues,
        multiFormat,
        responseFormat,
        corsFallbackToJson,
        signal,
    }) {
        const sendJsonArray = async (reasonLabel) => {
            const payload = {
                model,
                prompt,
                image: refValues.length === 1 ? refValues[0] : refValues,
                n: 1,
                size,
            };
            if (responseFormat && responseFormat !== "none") {
                payload.response_format = responseFormat;
            }
            log(`Calling ${editsUrl} (JSON image array, ${refValues.length} refs${reasonLabel ? ", " + reasonLabel : ""})`);
            const resp = await fetch(editsUrl, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${apiKey}`,
                },
                body: JSON.stringify(payload),
                signal,
            });
            if (!resp.ok) {
                const errText = await resp.text().catch(() => "");
                throw new Error(`Edits 请求失败 (HTTP ${resp.status}): ${errText.slice(0, 400)}`);
            }
            return await extractImageFromApiResponse(await resp.json());
        };

        if (multiFormat === "json_array") {
            return await sendJsonArray("configured json_array");
        }

        // Try multipart/form-data with ALL ref images
        try {
            const formData = new FormData();
            const fieldName = multiFormat === "image_repeat" ? "image" : "image[]";

            for (let i = 0; i < refValues.length; i++) {
                const ref = refValues[i];
                let blob;
                if (ref.startsWith("data:")) {
                    const fetchResp = await fetch(ref);
                    blob = await fetchResp.blob();
                } else {
                    // Fetch remote URL; may fail if remote lacks ACAO header
                    const fetchResp = await fetch(ref, { signal });
                    if (!fetchResp.ok) {
                        throw new Error(`Fetch ref failed: HTTP ${fetchResp.status}`);
                    }
                    blob = await fetchResp.blob();
                }
                const ext = (blob.type || "image/png").split("/")[1]?.replace("jpeg", "jpg") || "png";
                formData.append(fieldName, blob, `ref_${i + 1}.${ext}`);
            }
            formData.append("model", model);
            formData.append("prompt", prompt);
            formData.append("n", "1");
            formData.append("size", size);
            if (responseFormat && responseFormat !== "none") {
                formData.append("response_format", responseFormat);
            }

            log(`Calling ${editsUrl} (multipart ${fieldName}, ${refValues.length} refs, ${size})`);
            const resp = await fetch(editsUrl, {
                method: "POST",
                headers: { Authorization: `Bearer ${apiKey}` },
                body: formData,
                signal,
            });
            if (!resp.ok) {
                const errText = await resp.text().catch(() => "");
                // Some gateways reject multipart image[] with 400/422 -> fallback to JSON array if allowed
                if (corsFallbackToJson && (resp.status === 400 || resp.status === 422 || resp.status === 415)) {
                    log(`Multipart edits rejected (HTTP ${resp.status}), falling back to JSON image array`);
                    return await sendJsonArray(`multipart ${resp.status} fallback`);
                }
                throw new Error(`Edits 请求失败 (HTTP ${resp.status}): ${errText.slice(0, 400)}`);
            }
            return await extractImageFromApiResponse(await resp.json());
        } catch (err) {
            if (err?.name === "AbortError") throw err;
            const isLikelyCorsOrFetch =
                err instanceof TypeError ||
                /Failed to fetch|CORS|NetworkError|Load failed/i.test(err?.message || "");
            if (corsFallbackToJson && isLikelyCorsOrFetch) {
                log(`Ref fetch hit browser CORS (${err.message}); falling back to JSON URL array on ${editsUrl}`);
                return await sendJsonArray("CORS fallback to JSON URL array");
            }
            throw err;
        }
    }

    // ==================== Floor & Card Persistence ====================

    function getFloorSwipeBucket(mesId, swipeId, createIfMissing = false) {
        const ctx = getContext();
        const msg = ctx.chat?.[mesId];
        if (!msg) return null;
        if (!msg.extra) {
            if (!createIfMissing) return null;
            msg.extra = {};
        }
        if (!msg.extra.cg_gallery) {
            if (!createIfMissing) return null;
            msg.extra.cg_gallery = {};
        }
        const key = String(swipeId ?? msg.swipe_id ?? 0);
        if (!Array.isArray(msg.extra.cg_gallery[key])) {
            if (!createIfMissing) return null;
            msg.extra.cg_gallery[key] = [];
        }
        return { msg, key, list: msg.extra.cg_gallery[key] };
    }

    function updateCardIndex(characterInfo, mesId, swipeId, cgRecord) {
        const ctx = getContext();
        if (!ctx.chatMetadata) return;
        if (!ctx.chatMetadata.chatu8_cg_index) {
            ctx.chatMetadata.chatu8_cg_index = {};
        }
        const idx = ctx.chatMetadata.chatu8_cg_index;
        const cardKey = characterInfo.cardKey || "unknown";
        if (!Array.isArray(idx[cardKey])) {
            idx[cardKey] = [];
        }
        idx[cardKey].push({
            mesId,
            swipeId,
            cgId: cgRecord.id,
            imageId: cgRecord.imageId,
            title: cgRecord.title,
            characters: cgRecord.characters,
            createdAt: cgRecord.createdAt,
        });
        // Keep index bounded to last 200 entries
        if (idx[cardKey].length > 200) {
            idx[cardKey] = idx[cardKey].slice(-200);
        }
        ctx.saveMetadataDebounced?.();
    }

    function syncCgToNativeFloorMedia(mesId, imageUrl, title, cgId) {
        try {
            const ctx = getContext();
            const msg = ctx.chat?.[mesId];
            if (!msg) return;
            if (!Array.isArray(msg.extra?.media)) {
                if (!msg.extra) msg.extra = {};
                msg.extra.media = [];
            }
            if (msg.extra.media.some((m) => m?.cgId === cgId || m?.url === imageUrl)) {
                return;
            }
            msg.extra.media.push({
                url: imageUrl,
                type: "image",
                title: title || `CG #${mesId}`,
                cgId,
            });
            const mesEl = window.jQuery ? window.jQuery(`.mes[mesid="${mesId}"]`) : null;
            if (mesEl && mesEl.length && typeof ctx.appendMediaToMessage === "function") {
                ctx.appendMediaToMessage(msg, mesEl);
            }
        } catch (err) {
            console.warn(TAG, "syncCgToNativeFloorMedia failed:", err);
        }
    }

    async function saveAndBindCgToFloor({ mesId, swipeId, chatId, characterInfo, cgItem, dataUrl, refUrls }) {
        const imageId = await saveChatImage(dataUrl, {
            mimeType: "image/png",
            name: `cg_m${mesId}_s${swipeId}_${Date.now()}`,
            chatId,
        });

        const record = {
            id: `cg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
            imageId,
            title: cgItem.title || `CG #${cgItem.index + 1}`,
            prompt: cgItem.prompt,
            anchor: cgItem.anchor || "",
            characters: cgItem.characters || [],
            refUrls: refUrls || [],
            size: cgItem.size || "",
            mesId,
            swipeId,
            chatId,
            characterAvatar: characterInfo.avatar || "",
            characterName: characterInfo.name || "",
            createdAt: Date.now(),
        };

        const bucket = getFloorSwipeBucket(mesId, swipeId, true);
        if (bucket) {
            bucket.list.push(record);
            if (objectUrlCache.has(imageId)) {
                objectUrlCache.delete(imageId);
            }
        }

        const cfg = ensureSettings();
        if (cfg.syncToNativeMedia) {
            syncCgToNativeFloorMedia(mesId, dataUrl, record.title, record.id);
        }

        updateCardIndex(characterInfo, mesId, swipeId, record);
        await getContext().saveChat?.();

        window.dispatchEvent(
            new CustomEvent("st_chatu8:cg_updated", {
                detail: { mesId, swipeId, record, list: bucket?.list || [record] },
            })
        );

        return record;
    }

    // ==================== Main Pipeline Orchestrator ====================

    async function runCgPipelineForFloor(mesId, options = {}) {
        const cfg = ensureSettings();
        const ctx = getContext();
        const chat = ctx.chat;
        if (!Array.isArray(chat) || !chat[mesId]) {
            toastr.warning(`${TAG} 无效楼层 #${mesId}`);
            return null;
        }
        const targetMsg = chat[mesId];
        const swipeId = options.swipeId ?? targetMsg.swipe_id ?? 0;
        const chatId = getCurrentChatKey();
        const characterInfo = getCurrentCharacterInfo();
        const replaceExisting = Boolean(options.replaceExisting);

        const rootSettings = getRootSettings();
        const parentTaskId = taskQueue?.addTask?.({
            name: `CG 规划 (#${mesId})`,
            type: TaskType?.LLM || "llm",
            prompt: `楼层 #${mesId} CG 规划与生图`,
        });
        if (parentTaskId) taskQueue.updateStatus(parentTaskId, TaskStatus?.RUNNING || "running");
        activeRunCount++;
        gallery.setBusy(true, `正在规划 #${mesId} 楼 CG...`);

        const abortController = new AbortController();

        try {
            // Step 1: Read story context (no preset, stripped body)
            const story = collectRecentStoryContext(chat, mesId, {
                contextDepth: cfg.contextDepth,
                extractContentTag: cfg.extractContentTag,
            });
            if (!story.targetBody && !story.combinedBody) {
                log(`Floor #${mesId} has empty story body after stripping tags; skipping.`);
                toastr.info(`第 ${mesId} 楼正文为空，跳过 CG 规划`);
                if (parentTaskId) taskQueue.completeTask(parentTaskId, true);
                return null;
            }

            // Step 2: Build available ref character roster
            const { map: refMap, slugToName } = await buildEffectiveRefMap();
            const availableNames = Object.keys(refMap);
            const maxCount = Math.max(1, Number(cfg.maxCount) || 3);
            const systemPrompt = (cfg.systemPrompt || "").trim() || DEFAULT_PLANNER_SYSTEM_PROMPT;
            const plannerSystemPrompt = /不要长篇思考|避免冗长思考|简洁高效/.test(systemPrompt)
                ? systemPrompt
                : `${systemPrompt}\n\n请直接输出 JSON 规划结果，避免冗长思考，尽快完成。`;

            const formatCharWithSlug = (name) => {
                const slugs = extractUrlSlugAliases(refMap[name]);
                const shortSlug = slugs.length > 1 ? slugs[1] : slugs[0];
                return shortSlug ? `${name}(${shortSlug})` : name;
            };

            // Only send story-relevant character names to keep planner prompts compact & fast
            const lowerStoryText = `${story.combinedBody}\n${story.targetBody}`.toLowerCase();
            const hintCharSet = new Set(
                story.hints.characters.map((h) => String(h || "").toLowerCase())
            );
            const matchedNames = availableNames.filter((n) => {
                if (lowerStoryText.includes(n.toLowerCase())) return true;
                const slugs = extractUrlSlugAliases(refMap[n]);
                if (slugs.some((s) => s.length >= 2 && (lowerStoryText.includes(s) || hintCharSet.has(s)))) return true;
                const canonical = slugToName.get(n.toLowerCase());
                if (canonical && hintCharSet.has(String(canonical).toLowerCase())) return true;
                return false;
            });

            const rosterPreview =
                matchedNames.length > 0
                    ? matchedNames.slice(0, 24).map(formatCharWithSlug).join("、")
                    : availableNames.length > 0
                        ? "（本次正文未直接命中预置立绘表；请在 characters 中填写正文或立绘标签里实际出现的角色名）"
                        : "（暂无预置参考角色表，可直接填写剧情角色原名）";

            const resolvedHintChars = story.hints.characters.map((h) => {
                const canonical = slugToName.get(String(h || "").toLowerCase());
                return canonical ? `${canonical}(${h})` : h;
            });

            const hintBlock = [
                resolvedHintChars.length ? `本段立绘出现角色：${resolvedHintChars.join("、")}` : "",
                story.hints.expressions.length ? `表情提示：${story.hints.expressions.join("、")}` : "",
                story.hints.locations.length ? `场景地点：${story.hints.locations.join("、")}` : "",
            ]
                .filter(Boolean)
                .join("\n");

            const userPrompt = [
                `【本段剧情相关参考角色（从 ${availableNames.length} 位立绘库中筛选）】\n${rosterPreview}`,
                hintBlock ? `【当前楼层标签线索】\n${hintBlock}` : "",
                `【当前目标楼层】第 ${mesId} 楼（角色卡：${characterInfo.name || "未知"}）`,
                `【最近正文剧情上下文】\n${story.combinedBody.slice(-2500)}`,
                `请规划本楼层 CG（允许范围 ${cfg.minCount} ~ ${maxCount} 张），调用 submit_cg_plan 返回，确保第一个字段为 count，且 cgs 长度与 count 严格一致。`,
            ]
                .filter(Boolean)
                .join("\n\n");

            // Step 3: Request plan from auxiliary LLM
            log(`Requesting CG plan for floor #${mesId} (swipe ${swipeId}) via ${cfg.llmSource} [${cfg.outputMode}]...`);
            const primaryModel =
                cfg.llmSource === "st_main"
                    ? ctx.getChatCompletionModel?.() || ctx.chatCompletionSettings?.custom_model || ""
                    : cfg.llmSource === "custom"
                        ? cfg.customModel || ""
                        : cfg.chatu8ProfileName || "默认";
            const planResp = await callAuxiliaryPlannerLLM({
                systemPrompt: plannerSystemPrompt,
                userPrompt,
                maxCount,
                outputMode: cfg.outputMode || "auto_fallback",
                primaryModel,
                signal: abortController.signal,
            });

            const plan = normalizeCgPlan(planResp.raw, {
                minCount: cfg.minCount,
                maxCount,
            });
            plan.modeUsed = planResp.modeUsed;
            plan.mesId = mesId;
            plan.swipeId = swipeId;
            plan.createdAt = Date.now();

            // Persist last plan metadata on floor for inspection/re-run
            if (!targetMsg.extra) targetMsg.extra = {};
            targetMsg.extra.cg_last_plan = plan;

            log(`Plan received for #${mesId}: count=${plan.count} (declared=${plan.declaredCount}), mode=${plan.modeUsed}`);
            if (plan.count === 0) {
                toastr.info(`第 ${mesId} 楼规划 CG 数量为 0（${plan.reason || "无需插图"}）`);
                gallery.setLastPlan(mesId, swipeId, plan);
                if (parentTaskId) taskQueue.completeTask(parentTaskId, true);
                return { plan, records: [] };
            }

            gallery.setBusy(true, `规划 ${plan.count} 张 CG，正在并发生成...`);

            // Step 4: Generate all `count` CGs with bounded concurrency
            const concurrency = Math.max(1, Math.min(4, Number(cfg.concurrency) || 2));
            const results = new Array(plan.cgs.length);
            let cursor = 0;

            const worker = async () => {
                while (cursor < plan.cgs.length) {
                    const idx = cursor++;
                    const cgItem = plan.cgs[idx];
                    const subTaskId = taskQueue?.addTask?.({
                        name: `CG #${mesId}-${idx + 1}: ${cgItem.title}`,
                        type: TaskType?.BANANA || "banana",
                        prompt: cgItem.prompt,
                    });
                    if (subTaskId) taskQueue.updateStatus(subTaskId, TaskStatus?.RUNNING || "running");
                    try {
                        const refs = await resolveRefsForCharacters(
                            cgItem.characters,
                            `${cgItem.prompt}\n${story.combinedBody}`
                        );
                        log(`Generating CG ${idx + 1}/${plan.count} "${cgItem.title}" with ${refs.length} ref(s): ${refs.map((r) => r.name).join(", ") || "none"}`);
                        const dataUrl = await generateSingleCgImage({
                            cgItem,
                            refs,
                            signal: abortController.signal,
                        });
                        const record = await saveAndBindCgToFloor({
                            mesId,
                            swipeId,
                            chatId,
                            characterInfo,
                            cgItem,
                            dataUrl,
                            refUrls: refs.map((r) => ({ name: r.name, url: r.value })),
                        });
                        if (subTaskId) taskQueue.completeTask(subTaskId, true);
                        results[idx] = { ok: true, record };
                        // Refresh floating gallery incrementally as each CG completes
                        gallery.refreshFloor(mesId, swipeId);
                    } catch (err) {
                        console.error(TAG, `CG ${idx + 1} failed:`, err);
                        log(`CG ${idx + 1} "${cgItem.title}" failed: ${err.message}`);
                        if (subTaskId) taskQueue.completeTask(subTaskId, false);
                        results[idx] = { ok: false, error: err.message, cgItem };
                    }
                }
            };

            await Promise.all(
                Array.from({ length: Math.min(concurrency, plan.cgs.length) }, () => worker())
            );

            const successCount = results.filter((r) => r?.ok).length;
            const failCount = results.length - successCount;

            if (successCount > 0 && failCount === 0) {
                toastr.success(`第 ${mesId} 楼已生成并绑定 ${successCount} 张 CG`);
            } else if (successCount > 0) {
                toastr.warning(`第 ${mesId} 楼 CG 完成 ${successCount} 张，失败 ${failCount} 张`);
            } else {
                const firstErr = results.find((r) => !r?.ok)?.error || "未知错误";
                toastr.error(`第 ${mesId} 楼 CG 生成失败：${firstErr}`);
            }

            gallery.setLastPlan(mesId, swipeId, plan);
            await gallery.refreshFloor(mesId, swipeId);
            if (parentTaskId) taskQueue.completeTask(parentTaskId, successCount > 0);
            return { plan, results };
        } catch (err) {
            console.error(TAG, "Pipeline failed:", err);
            log(`Pipeline error on floor #${mesId}: ${err.message}`);
            const isLikelyUpstreamError = /Bad Gateway|Service Unavailable|503|404|timeout|超时|aborted/i.test(String(err?.message || ""));
            const hint = isLikelyUpstreamError
                ? "（辅助规划 LLM 网关异常，尚未调用生图模型；请检查 ST 当前文本模型是否可用，或在「CG 规划」填写备用规划模型）"
                : "";
            toastr.error(`CG 规划失败：${err.message}${hint}`, "CG 规划失败", { timeOut: 8000 });
            if (parentTaskId) taskQueue.completeTask(parentTaskId, false);
            return null;
        } finally {
            activeRunCount = Math.max(0, activeRunCount - 1);
            if (activeRunCount === 0) {
                gallery.setBusy(false);
            }
        }
    }

    async function regenerateSingleCg(mesId, swipeId, cgIndex) {
        const bucket = getFloorSwipeBucket(mesId, swipeId, false);
        const oldRecord = bucket?.list?.[cgIndex];
        if (!oldRecord) {
            toastr.warning("找不到要重绘的 CG 记录");
            return;
        }
        const ctx = getContext();
        const story = collectRecentStoryContext(ctx.chat, mesId, {
            contextDepth: ensureSettings().contextDepth,
            extractContentTag: ensureSettings().extractContentTag,
        });
        const cgItem = {
            index: cgIndex,
            title: oldRecord.title,
            prompt: oldRecord.prompt,
            characters: oldRecord.characters || [],
            size: oldRecord.size || "",
        };
        const subTaskId = taskQueue?.addTask?.({
            name: `重绘 CG #${mesId}-${cgIndex + 1}`,
            type: TaskType?.BANANA || "banana",
            prompt: cgItem.prompt,
        });
        if (subTaskId) taskQueue.updateStatus(subTaskId, TaskStatus?.RUNNING || "running");
        activeRunCount++;
        gallery.setBusy(true, `正在重绘「${cgItem.title}」...`);
        try {
            const refs = await resolveRefsForCharacters(
                cgItem.characters,
                `${cgItem.prompt}\n${story.combinedBody}`
            );
            const dataUrl = await generateSingleCgImage({ cgItem, refs });
            const characterInfo = getCurrentCharacterInfo();
            const newImageId = await saveChatImage(dataUrl, {
                mimeType: "image/png",
                name: `cg_m${mesId}_s${swipeId}_regen_${Date.now()}`,
                chatId: getCurrentChatKey(),
            });

            objectUrlCache.delete(oldRecord.imageId);
            const updatedRecord = {
                ...oldRecord,
                imageId: newImageId,
                refUrls: refs.map((r) => ({ name: r.name, url: r.value })),
                createdAt: Date.now(),
            };
            bucket.list[cgIndex] = updatedRecord;

            if (ensureSettings().syncToNativeMedia) {
                syncCgToNativeFloorMedia(mesId, dataUrl, updatedRecord.title, updatedRecord.id);
            }
            await ctx.saveChat?.();
            if (subTaskId) taskQueue.completeTask(subTaskId, true);
            toastr.success(`已重绘 CG「${updatedRecord.title}」`);
            gallery.setLastPlan(mesId, swipeId, ctx.chat?.[mesId]?.extra?.cg_last_plan || null);
            await gallery.refreshFloor(mesId, swipeId);
        } catch (err) {
            console.error(TAG, "Regenerate failed:", err);
            if (subTaskId) taskQueue.completeTask(subTaskId, false);
            toastr.error(`重绘失败：${err.message}`);
        } finally {
            activeRunCount = Math.max(0, activeRunCount - 1);
            if (activeRunCount === 0) gallery.setBusy(false);
        }
    }

    async function deleteSingleCg(mesId, swipeId, cgIndex) {
        const bucket = getFloorSwipeBucket(mesId, swipeId, false);
        if (!bucket || !bucket.list[cgIndex]) return;
        const [removed] = bucket.list.splice(cgIndex, 1);
        if (removed?.imageId) {
            objectUrlCache.delete(removed.imageId);
            try {
                await deleteChatImage?.(removed.imageId);
            } catch (_) {}
        }
        const ctx = getContext();
        const msg = ctx.chat?.[mesId];
        if (Array.isArray(msg?.extra?.media)) {
            msg.extra.media = msg.extra.media.filter((m) => m?.cgId !== removed.id);
            const mesEl = window.jQuery ? window.jQuery(`.mes[mesid="${mesId}"]`) : null;
            if (mesEl && mesEl.length && typeof ctx.appendMediaToMessage === "function") {
                ctx.appendMediaToMessage(msg, mesEl);
            }
        }
        await ctx.saveChat?.();
        toastr.info(`已删除 CG「${removed.title || ""}」`);
        await gallery.refreshFloor(mesId, swipeId);
    }

    // ==================== Floating CG Gallery (同层友好悬浮窗) ====================

    const gallery = {
        rootEl: null,
        toggleBtn: null,
        panelEl: null,
        stripEl: null,
        statusEl: null,
        floorLabelEl: null,
        busyEl: null,
        lightboxEl: null,
        planModalEl: null,
        isOpen: false,
        lastPlan: null,
        currentItems: [],

        init() {
            if (document.getElementById("st-chatu8-cg-floating-root")) return;
            const root = document.createElement("div");
            root.id = "st-chatu8-cg-floating-root";
            root.innerHTML = `
                <button id="st-chatu8-cg-fab" type="button" title="打开/收起本楼 CG 悬浮画廊">
                    <i class="fa-solid fa-images"></i>
                    <span>CG</span>
                    <span id="st-chatu8-cg-fab-badge" class="cg-fab-badge">0</span>
                </button>
                <div id="st-chatu8-cg-drawer" class="cg-drawer" style="display:none;">
                    <div class="cg-drawer-header">
                        <div class="cg-drawer-title">
                            <i class="fa-solid fa-film"></i>
                            <span id="st-chatu8-cg-floor-label">本楼 CG</span>
                        </div>
                        <div class="cg-drawer-actions">
                            <button type="button" class="cg-icon-btn" id="cg-btn-prev-floor" title="上一 AI 楼层"><i class="fa-solid fa-chevron-left"></i></button>
                            <button type="button" class="cg-icon-btn" id="cg-btn-latest-floor" title="跳到最新楼层"><i class="fa-solid fa-angles-right"></i></button>
                            <button type="button" class="cg-icon-btn" id="cg-btn-next-floor" title="下一 AI 楼层"><i class="fa-solid fa-chevron-right"></i></button>
                            <button type="button" class="cg-icon-btn" id="cg-btn-plan-json" title="查看上次规划 JSON"><i class="fa-solid fa-code"></i></button>
                            <button type="button" class="cg-icon-btn" id="cg-btn-open-settings" title="打开 CG 规划设置"><i class="fa-solid fa-gear"></i></button>
                            <button type="button" class="cg-icon-btn" id="cg-btn-close-drawer" title="收起画廊"><i class="fa-solid fa-xmark"></i></button>
                        </div>
                    </div>
                    <div id="st-chatu8-cg-busy" class="cg-busy-bar" style="display:none;"></div>
                    <div id="st-chatu8-cg-strip" class="cg-strip"></div>
                    <div class="cg-drawer-footer">
                        <span id="st-chatu8-cg-status" class="cg-status-text">就绪</span>
                        <button type="button" id="cg-btn-generate-floor" class="cg-primary-btn">
                            <i class="fa-solid fa-wand-magic-sparkles"></i> 为本楼生成 CG
                        </button>
                    </div>
                </div>
                <div id="st-chatu8-cg-lightbox" class="cg-lightbox" style="display:none;"></div>
                <div id="st-chatu8-cg-plan-modal" class="cg-lightbox" style="display:none;"></div>
            `;
            document.body.appendChild(root);

            this.rootEl = root;
            this.toggleBtn = root.querySelector("#st-chatu8-cg-fab");
            this.panelEl = root.querySelector("#st-chatu8-cg-drawer");
            this.stripEl = root.querySelector("#st-chatu8-cg-strip");
            this.statusEl = root.querySelector("#st-chatu8-cg-status");
            this.floorLabelEl = root.querySelector("#st-chatu8-cg-floor-label");
            this.busyEl = root.querySelector("#st-chatu8-cg-busy");
            this.lightboxEl = root.querySelector("#st-chatu8-cg-lightbox");
            this.planModalEl = root.querySelector("#st-chatu8-cg-plan-modal");

            // Restore saved position if dragged previously
            try {
                const savedPos = JSON.parse(localStorage.getItem("st_chatu8_cg_fab_pos") || "null");
                if (savedPos && Number.isFinite(savedPos.left) && Number.isFinite(savedPos.top)) {
                    this.toggleBtn.style.left = `${savedPos.left}px`;
                    this.toggleBtn.style.top = `${savedPos.top}px`;
                    this.toggleBtn.style.right = "auto";
                    this.toggleBtn.style.bottom = "auto";
                }
            } catch (_) {}

            this.makeButtonDraggable(this.toggleBtn);

            this.toggleBtn.addEventListener("click", () => {
                if (this.toggleBtn.dataset.wasDragged === "1") {
                    this.toggleBtn.dataset.wasDragged = "0";
                    return;
                }
                this.setOpen(!this.isOpen);
            });

            root.querySelector("#cg-btn-close-drawer").addEventListener("click", () => this.setOpen(false));
            root.querySelector("#cg-btn-prev-floor").addEventListener("click", () => this.stepAiFloor(-1));
            root.querySelector("#cg-btn-next-floor").addEventListener("click", () => this.stepAiFloor(1));
            root.querySelector("#cg-btn-latest-floor").addEventListener("click", () => {
                const latest = findLatestAiFloor();
                if (latest >= 0) {
                    const sw = getContext().chat?.[latest]?.swipe_id ?? 0;
                    this.refreshFloor(latest, sw);
                }
            });
            root.querySelector("#cg-btn-generate-floor").addEventListener("click", async () => {
                const targetMesId = activeFloorMesId >= 0 ? activeFloorMesId : findLatestAiFloor();
                if (targetMesId < 0) {
                    toastr.warning("当前聊天没有可生成 CG 的 AI 楼层");
                    return;
                }
                const sw = getContext().chat?.[targetMesId]?.swipe_id ?? 0;
                await runCgPipelineForFloor(targetMesId, { swipeId: sw });
            });
            root.querySelector("#cg-btn-plan-json").addEventListener("click", () => this.openPlanViewer());
            root.querySelector("#cg-btn-open-settings").addEventListener("click", () => {
                if (typeof openSettingsTab === "function") {
                    openSettingsTab("cg");
                } else if (typeof window.showChatuSettingsPanel === "function") {
                    window.showChatuSettingsPanel();
                }
            });

            // Close lightbox on backdrop click
            this.lightboxEl.addEventListener("click", (e) => {
                if (e.target === this.lightboxEl) this.lightboxEl.style.display = "none";
            });
            this.planModalEl.addEventListener("click", (e) => {
                if (e.target === this.planModalEl) this.planModalEl.style.display = "none";
            });

            this.applyVisibility();
        },

        makeButtonDraggable(btn) {
            let dragging = false;
            let moved = false;
            let startX = 0;
            let startY = 0;
            let origLeft = 0;
            let origTop = 0;

            btn.addEventListener("pointerdown", (e) => {
                dragging = true;
                moved = false;
                startX = e.clientX;
                startY = e.clientY;
                const rect = btn.getBoundingClientRect();
                origLeft = rect.left;
                origTop = rect.top;
                btn.setPointerCapture?.(e.pointerId);
            });
            btn.addEventListener("pointermove", (e) => {
                if (!dragging) return;
                const dx = e.clientX - startX;
                const dy = e.clientY - startY;
                if (Math.hypot(dx, dy) > 6) moved = true;
                if (!moved) return;
                const maxLeft = Math.max(8, window.innerWidth - btn.offsetWidth - 8);
                const maxTop = Math.max(8, window.innerHeight - btn.offsetHeight - 8);
                const nextLeft = Math.min(maxLeft, Math.max(8, origLeft + dx));
                const nextTop = Math.min(maxTop, Math.max(8, origTop + dy));
                btn.style.left = `${nextLeft}px`;
                btn.style.top = `${nextTop}px`;
                btn.style.right = "auto";
                btn.style.bottom = "auto";
            });
            const endDrag = () => {
                if (!dragging) return;
                dragging = false;
                if (moved) {
                    btn.dataset.wasDragged = "1";
                    const rect = btn.getBoundingClientRect();
                    try {
                        localStorage.setItem(
                            "st_chatu8_cg_fab_pos",
                            JSON.stringify({ left: Math.round(rect.left), top: Math.round(rect.top) })
                        );
                    } catch (_) {}
                }
            };
            btn.addEventListener("pointerup", endDrag);
            btn.addEventListener("pointercancel", endDrag);
        },

        applyVisibility() {
            const cfg = ensureSettings();
            if (this.rootEl) {
                this.rootEl.style.display = cfg.showFloatingGallery ? "block" : "none";
                if (!cfg.showFloatingGallery) this.setOpen(false);
            }
        },

        setOpen(open) {
            this.isOpen = Boolean(open);
            if (this.panelEl) {
                this.panelEl.style.display = this.isOpen ? "flex" : "none";
            }
            if (this.isOpen) {
                const targetMesId = activeFloorMesId >= 0 ? activeFloorMesId : findLatestAiFloor();
                if (targetMesId >= 0) {
                    const sw = getContext().chat?.[targetMesId]?.swipe_id ?? 0;
                    this.refreshFloor(targetMesId, sw);
                }
            }
        },

        setBusy(busy, message = "") {
            if (this.busyEl) {
                this.busyEl.style.display = busy ? "flex" : "none";
                this.busyEl.innerHTML = busy
                    ? `<i class="fa-solid fa-spinner fa-spin"></i><span>${escapeHtml(message || "处理中...")}</span>`
                    : "";
            }
            const genBtn = this.rootEl?.querySelector("#cg-btn-generate-floor");
            if (genBtn) genBtn.disabled = Boolean(busy);
        },

        setLastPlan(mesId, swipeId, plan) {
            this.lastPlan = plan ? { mesId, swipeId, ...plan } : null;
        },

        async resolveRecordImage(record) {
            if (!record?.imageId) return "";
            if (objectUrlCache.has(record.imageId)) {
                return objectUrlCache.get(record.imageId);
            }
            const dataUrl = await getChatImage(record.imageId);
            if (dataUrl) {
                objectUrlCache.set(record.imageId, dataUrl);
                return dataUrl;
            }
            return "";
        },

        async refreshFloor(mesId, swipeId = 0) {
            const ctx = getContext();
            const chat = ctx.chat;
            if (!Array.isArray(chat) || !chat[mesId]) return;

            activeFloorMesId = mesId;
            activeFloorSwipeId = swipeId;
            const charInfo = getCurrentCharacterInfo();
            const bucket = getFloorSwipeBucket(mesId, swipeId, false);
            const items = bucket?.list || [];
            this.currentItems = items;
            this.setLastPlan(mesId, swipeId, chat[mesId]?.extra?.cg_last_plan || null);

            const badge = this.rootEl?.querySelector("#st-chatu8-cg-fab-badge");
            if (badge) badge.textContent = String(items.length);

            if (this.floorLabelEl) {
                const cardPart = charInfo.name ? ` · ${charInfo.name}` : "";
                this.floorLabelEl.textContent = `楼层 #${mesId} (Swipe ${swipeId})${cardPart}`;
            }
            if (this.statusEl) {
                this.statusEl.textContent = items.length
                    ? `已绑定 ${items.length} 张 CG`
                    : "本楼暂无 CG";
            }

            if (!this.stripEl) return;
            if (items.length === 0) {
                this.stripEl.innerHTML = `<div class="cg-empty">本楼层还没有 CG。点击右下角「为本楼生成 CG」，或开启自动触发。</div>`;
                return;
            }

            this.stripEl.innerHTML = "";
            for (let i = 0; i < items.length; i++) {
                const rec = items[i];
                const card = document.createElement("div");
                card.className = "cg-thumb-card";
                card.innerHTML = `
                    <div class="cg-thumb-img-wrap">
                        <div class="cg-thumb-placeholder"><i class="fa-solid fa-spinner fa-spin"></i></div>
                        <img class="cg-thumb-img" alt="${escapeHtml(rec.title)}" style="display:none;" />
                        <div class="cg-thumb-chars">${escapeHtml((rec.characters || []).join(" / ") || "无角色Ref")}</div>
                    </div>
                    <div class="cg-thumb-meta" title="${escapeHtml(rec.prompt)}">${escapeHtml(rec.title || `CG #${i + 1}`)}</div>
                `;
                const imgEl = card.querySelector(".cg-thumb-img");
                const phEl = card.querySelector(".cg-thumb-placeholder");
                card.querySelector(".cg-thumb-img-wrap").addEventListener("click", () => this.openLightbox(i));
                this.stripEl.appendChild(card);

                this.resolveRecordImage(rec).then((src) => {
                    if (!src || !imgEl.isConnected) return;
                    imgEl.src = src;
                    imgEl.style.display = "block";
                    if (phEl) phEl.style.display = "none";
                });
            }
        },

        stepAiFloor(delta) {
            const chat = getContext().chat || [];
            let idx = activeFloorMesId >= 0 ? activeFloorMesId : chat.length - 1;
            for (let i = idx + delta; i >= 0 && i < chat.length; i += delta) {
                if (chat[i] && !chat[i].is_user && !chat[i].is_system) {
                    this.refreshFloor(i, chat[i].swipe_id ?? 0);
                    return;
                }
            }
            toastr.info(delta < 0 ? "已经是最早的 AI 楼层" : "已经是最新的 AI 楼层");
        },

        async openLightbox(index) {
            const rec = this.currentItems[index];
            if (!rec) return;
            const src = await this.resolveRecordImage(rec);
            if (!src) {
                toastr.warning("图片文件未能在缓存中找到");
                return;
            }
            const refsHtml = (rec.refUrls || [])
                .map(
                    (r) =>
                        `<span class="cg-ref-chip" title="${escapeHtml(r.url)}">${escapeHtml(r.name || "Ref")}</span>`
                )
                .join("");

            this.lightboxEl.innerHTML = `
                <div class="cg-lightbox-card">
                    <div class="cg-lightbox-head">
                        <span><strong>${escapeHtml(rec.title || `CG #${index + 1}`)}</strong> · 楼层 #${rec.mesId} (Swipe ${rec.swipeId})</span>
                        <button type="button" class="cg-icon-btn" id="cg-lb-close"><i class="fa-solid fa-xmark"></i></button>
                    </div>
                    <div class="cg-lightbox-body">
                        <img src="${src}" alt="${escapeHtml(rec.title)}" class="cg-lightbox-img" />
                    </div>
                    <div class="cg-lightbox-info">
                        ${rec.anchor ? `<div class="cg-info-row"><b>剧情锚点：</b>${escapeHtml(rec.anchor)}</div>` : ""}
                        <div class="cg-info-row"><b>参考角色 (${(rec.refUrls || []).length})：</b>${refsHtml || "无"}</div>
                        <details class="cg-prompt-details">
                            <summary>查看生图 Prompt</summary>
                            <div class="cg-prompt-box">${escapeHtml(rec.prompt || "")}</div>
                        </details>
                    </div>
                    <div class="cg-lightbox-foot">
                        <button type="button" class="cg-secondary-btn" id="cg-lb-copy"><i class="fa-solid fa-copy"></i> 复制 Prompt</button>
                        <button type="button" class="cg-secondary-btn" id="cg-lb-regen"><i class="fa-solid fa-rotate"></i> 重绘此张</button>
                        <button type="button" class="cg-danger-btn" id="cg-lb-delete"><i class="fa-solid fa-trash"></i> 删除</button>
                    </div>
                </div>
            `;
            this.lightboxEl.style.display = "flex";

            this.lightboxEl.querySelector("#cg-lb-close").addEventListener("click", () => {
                this.lightboxEl.style.display = "none";
            });
            this.lightboxEl.querySelector("#cg-lb-copy").addEventListener("click", async () => {
                try {
                    await navigator.clipboard.writeText(rec.prompt || "");
                    toastr.success("已复制 Prompt");
                } catch (_) {
                    toastr.info("复制失败，请手动展开复制");
                }
            });
            this.lightboxEl.querySelector("#cg-lb-regen").addEventListener("click", async () => {
                this.lightboxEl.style.display = "none";
                await regenerateSingleCg(rec.mesId, rec.swipeId, index);
            });
            this.lightboxEl.querySelector("#cg-lb-delete").addEventListener("click", async () => {
                if (!window.confirm(`确定删除 CG「${rec.title || index + 1}」吗？`)) return;
                this.lightboxEl.style.display = "none";
                await deleteSingleCg(rec.mesId, rec.swipeId, index);
            });
        },

        openPlanViewer() {
            const plan = this.lastPlan;
            const formatted = plan
                ? JSON.stringify(
                      {
                          count: plan.count,
                          reason: plan.reason,
                          cgs: plan.cgs,
                      },
                      null,
                      2
                  )
                : "当前楼层尚未运行过 CG 规划。";

            this.planModalEl.innerHTML = `
                <div class="cg-lightbox-card cg-plan-card">
                    <div class="cg-lightbox-head">
                        <span><strong>最近一次 CG 规划 JSON</strong>${plan ? ` · 楼层 #${plan.mesId} (${escapeHtml(plan.modeUsed || "")})` : ""}</span>
                        <button type="button" class="cg-icon-btn" id="cg-plan-close"><i class="fa-solid fa-xmark"></i></button>
                    </div>
                    <pre class="cg-plan-pre">${escapeHtml(formatted)}</pre>
                    <div class="cg-lightbox-foot">
                        <button type="button" class="cg-primary-btn" id="cg-plan-rerun"><i class="fa-solid fa-play"></i> 重新规划本楼</button>
                        <button type="button" class="cg-secondary-btn" id="cg-plan-ok">关闭</button>
                    </div>
                </div>
            `;
            this.planModalEl.style.display = "flex";
            const close = () => {
                this.planModalEl.style.display = "none";
            };
            this.planModalEl.querySelector("#cg-plan-close").addEventListener("click", close);
            this.planModalEl.querySelector("#cg-plan-ok").addEventListener("click", close);
            this.planModalEl.querySelector("#cg-plan-rerun").addEventListener("click", async () => {
                close();
                const target = activeFloorMesId >= 0 ? activeFloorMesId : findLatestAiFloor();
                if (target >= 0) {
                    await runCgPipelineForFloor(target, { swipeId: activeFloorSwipeId });
                }
            });
        },
    };

    function findLatestAiFloor() {
        const chat = getContext().chat || [];
        for (let i = chat.length - 1; i >= 0; i--) {
            if (chat[i] && !chat[i].is_user && !chat[i].is_system) {
                return i;
            }
        }
        return -1;
    }

    // ==================== Settings Tab UI ====================

    function populateCgSettingsUI() {
        const tab = document.getElementById("st-chatu8-tab-cg");
        if (!tab) return;
        const cfg = ensureSettings();
        const root = getRootSettings();
        const banana = root.banana || {};

        const setVal = (id, v) => {
            const el = tab.querySelector(`#${id}`);
            if (!el) return;
            if (el.type === "checkbox") el.checked = Boolean(v);
            else el.value = v ?? "";
        };

        setVal("cg-enabled", cfg.enabled);
        setVal("cg-auto-trigger", cfg.autoTrigger);
        setVal("cg-show-gallery", cfg.showFloatingGallery);
        setVal("cg-sync-native-media", cfg.syncToNativeMedia);
        setVal("cg-context-depth", cfg.contextDepth);
        setVal("cg-extract-content", cfg.extractContentTag);
        setVal("cg-min-count", cfg.minCount);
        setVal("cg-max-count", cfg.maxCount);
        setVal("cg-concurrency", cfg.concurrency);

        setVal("cg-llm-source", cfg.llmSource);
        setVal("cg-chatu8-profile", cfg.chatu8ProfileName);
        setVal("cg-custom-api-url", cfg.customApiUrl);
        setVal("cg-custom-api-key", cfg.customApiKey);
        setVal("cg-custom-model", cfg.customModel);
        setVal("cg-output-mode", cfg.outputMode);
        setVal("cg-planner-temp", cfg.plannerTemperature);
        setVal("cg-planner-max-tokens", cfg.plannerMaxTokens);
        setVal("cg-planner-reasoning", cfg.plannerReasoningEffort);
        setVal("cg-fallback-model", cfg.fallbackModel || "");
        setVal("cg-system-prompt", cfg.systemPrompt || DEFAULT_PLANNER_SYSTEM_PROMPT);

        // Sync image config fields (ignore factory placeholder values from old Banana defaults)
        const stCustomUrl = String(getContext().chatCompletionSettings?.custom_url || "").trim();
        const bananaUrl = String(banana.apiUrl || "").trim();
        const effectiveUrl = cfg.imageApiUrl || (!/localhost:(8008|7860|8188)/i.test(bananaUrl) ? bananaUrl : "") || stCustomUrl;
        const bananaModel = String(banana.editModel || banana.model || "").trim();
        const effectiveModel = cfg.imageModel || (bananaModel && bananaModel !== "gemini-2.5-flash-image" ? bananaModel : "gpustack/qwen-image-2.1-turbo-tianshu25");
        setVal("cg-use-local-proxy", cfg.useLocalProxy);
        setVal("cg-use-st-key-for-image", cfg.useStKeyForImage);
        setVal("cg-use-custom-image", cfg.useCustomImageConfig);
        setVal("cg-image-api-url", effectiveUrl);
        setVal("cg-image-api-key", cfg.imageApiKey || (banana.apiKey && banana.apiKey !== "123456" ? banana.apiKey : ""));
        setVal("cg-image-model", effectiveModel);
        setVal("cg-image-size", cfg.imageSize || banana.imageSize || "1024x1024");
        setVal("cg-edits-multi-format", cfg.editsMultiFormat);
        setVal("cg-cors-fallback-json", cfg.editsCorsFallbackToJson);
        setVal("cg-max-refs", cfg.maxRefsPerCg);
        setVal("cg-allow-gen-fallback", cfg.allowGenerationsFallback);
        setVal("cg-fixed-prefix", cfg.fixedPromptPrefix);
        setVal("cg-fixed-postfix", cfg.fixedPromptPostfix);

        // Refs
        setVal("cg-auto-gensokyo", cfg.autoLoadGensokyoPreset);
        setVal("cg-include-banana", cfg.includeBananaPresets);
        setVal("cg-ref-urls", cfg.refSourceUrls);

        // Populate st-chatu8 LLM profiles dropdown
        const profileSelect = tab.querySelector("#cg-chatu8-profile");
        if (profileSelect) {
            const names = Object.keys(root.llm_profiles || { 默认: {} });
            profileSelect.innerHTML = "";
            names.forEach((n) => {
                const opt = document.createElement("option");
                opt.value = n;
                opt.textContent = n;
                profileSelect.appendChild(opt);
            });
            profileSelect.value = cfg.chatu8ProfileName || names[0] || "默认";
        }

        updateSubSectionVisibility();
        refreshRefStats();
    }

    function updateSubSectionVisibility() {
        const tab = document.getElementById("st-chatu8-tab-cg");
        if (!tab) return;
        const src = tab.querySelector("#cg-llm-source")?.value || "st_main";
        const profRow = tab.querySelector("#cg-row-chatu8-profile");
        const customBox = tab.querySelector("#cg-custom-llm-box");
        if (profRow) profRow.style.display = src === "chatu8_profile" ? "block" : "none";
        if (customBox) customBox.style.display = src === "custom" ? "block" : "none";

        const useCustomImg = Boolean(tab.querySelector("#cg-use-custom-image")?.checked);
        const sharedHint = tab.querySelector("#cg-shared-banana-hint");
        if (sharedHint) {
            sharedHint.textContent = useCustomImg
                ? "当前使用 CG 规划独立生图 API 配置（不修改 Banana /grok 设置）。"
                : "当前与「Banana /grok」共用生图 API 配置。";
        }
    }

    async function refreshRefStats() {
        const tab = document.getElementById("st-chatu8-tab-cg");
        if (!tab) return;
        const { map } = await buildEffectiveRefMap();
        const count = Object.keys(map).length;
        const statusEl = tab.querySelector("#cg-ref-stats");
        if (statusEl) {
            const charInfo = getCurrentCharacterInfo();
            statusEl.innerHTML = `当前可用角色立绘映射：<strong>${count}</strong> 位（当前角色卡：<code>${escapeHtml(charInfo.name || "未选择")}</code>）`;
        }
        const proxyBadge = tab.querySelector("#cg-proxy-status");
        if (proxyBadge) {
            const st = await probeLocalProxy(true);
            if (st.available) {
                proxyBadge.style.color = "#34d399";
                proxyBadge.innerHTML = `<i class="fa-solid fa-circle-check"></i> 本地 CG 代理已连接（免 CORS${st.hasCustomKey ? "，已检测到 ST 当前 Custom Key 可直接复用" : ""}）`;
            } else {
                proxyBadge.style.color = "#fbbf24";
                proxyBadge.innerHTML = `<i class="fa-solid fa-triangle-exclamation"></i> 未检测到本地 CG 代理（将使用浏览器直连；如遇 CORS 请开启 config.yaml 的 enableServerPlugins 并重启酒馆）`;
            }
        }
    }

    function bindCgSettingsUI() {
        const tab = document.getElementById("st-chatu8-tab-cg");
        if (!tab || tab.dataset.cgBound === "1") return;
        tab.dataset.cgBound = "1";

        const save = () => {
            const cfg = ensureSettings();
            const root = getRootSettings();
            const getBool = (id) => Boolean(tab.querySelector(`#${id}`)?.checked);
            const getStr = (id) => (tab.querySelector(`#${id}`)?.value ?? "").trim();
            const getNum = (id, fallback) => {
                const n = Number(tab.querySelector(`#${id}`)?.value);
                return Number.isFinite(n) ? n : fallback;
            };

            cfg.enabled = getBool("cg-enabled");
            cfg.autoTrigger = getBool("cg-auto-trigger");
            cfg.showFloatingGallery = getBool("cg-show-gallery");
            cfg.syncToNativeMedia = getBool("cg-sync-native-media");
            cfg.contextDepth = Math.max(1, Math.min(20, getNum("cg-context-depth", 4)));
            cfg.extractContentTag = getBool("cg-extract-content");
            cfg.minCount = Math.max(0, Math.min(8, getNum("cg-min-count", 0)));
            cfg.maxCount = Math.max(1, Math.min(12, getNum("cg-max-count", 3)));
            cfg.concurrency = Math.max(1, Math.min(4, getNum("cg-concurrency", 2)));

            cfg.llmSource = getStr("cg-llm-source") || "st_main";
            cfg.chatu8ProfileName = getStr("cg-chatu8-profile") || "默认";
            cfg.customApiUrl = getStr("cg-custom-api-url");
            cfg.customApiKey = getStr("cg-custom-api-key");
            cfg.customModel = getStr("cg-custom-model");
            cfg.outputMode = getStr("cg-output-mode") || "function_call";
            cfg.plannerTemperature = getNum("cg-planner-temp", 0.4);
            cfg.plannerMaxTokens = Math.max(512, Math.min(32768, getNum("cg-planner-max-tokens", 4096)));
            cfg.plannerReasoningEffort = getStr("cg-planner-reasoning") || "none";
            cfg.fallbackModel = getStr("cg-fallback-model");
            cfg.systemPrompt = tab.querySelector("#cg-system-prompt")?.value || "";

            cfg.useLocalProxy = getBool("cg-use-local-proxy");
            cfg.useStKeyForImage = getBool("cg-use-st-key-for-image");
            cfg.useCustomImageConfig = getBool("cg-use-custom-image");
            if (cfg.useCustomImageConfig) {
                cfg.imageApiUrl = getStr("cg-image-api-url");
                cfg.imageApiKey = getStr("cg-image-api-key");
                cfg.imageModel = getStr("cg-image-model");
                cfg.imageSize = getStr("cg-image-size");
            } else {
                // Keep Banana settings synced if user edits the quick fields while in shared mode
                if (!root.banana) root.banana = {};
                const urlVal = getStr("cg-image-api-url");
                const keyVal = getStr("cg-image-api-key");
                const modelVal = getStr("cg-image-model");
                const sizeVal = getStr("cg-image-size");
                if (urlVal) root.banana.apiUrl = urlVal;
                if (keyVal) root.banana.apiKey = keyVal;
                if (modelVal) {
                    root.banana.model = modelVal;
                    root.banana.editModel = modelVal;
                }
                if (sizeVal) root.banana.imageSize = sizeVal;
                root.banana.useGrokFormat = "true";
                root.banana.grokRefImageParam = "auto";
                root.banana.grokEditsFormat = cfg.editsMultiFormat === "json_array" ? "json" : "form_data";
            }
            cfg.editsMultiFormat = getStr("cg-edits-multi-format") || "image_bracket";
            cfg.editsCorsFallbackToJson = getBool("cg-cors-fallback-json");
            cfg.maxRefsPerCg = Math.max(1, Math.min(16, getNum("cg-max-refs", 8)));
            cfg.allowGenerationsFallback = getBool("cg-allow-gen-fallback");
            cfg.fixedPromptPrefix = getStr("cg-fixed-prefix");
            cfg.fixedPromptPostfix = getStr("cg-fixed-postfix");

            cfg.autoLoadGensokyoPreset = getBool("cg-auto-gensokyo");
            cfg.includeBananaPresets = getBool("cg-include-banana");
            cfg.refSourceUrls = tab.querySelector("#cg-ref-urls")?.value || "";

            gallery.applyVisibility();
            updateSubSectionVisibility();
            saveSettingsDebounced();
        };

        tab.addEventListener("input", save);
        tab.addEventListener("change", save);

        // Sync ST current custom URL into image API URL button
        tab.querySelector("#cg-btn-copy-st-url")?.addEventListener("click", () => {
            const ctx = getContext();
            const stUrl = (ctx.chatCompletionSettings?.custom_url || "").trim();
            if (!stUrl) {
                toastr.warning("当前 SillyTavern 未配置 Custom OpenAI URL");
                return;
            }
            const urlInput = tab.querySelector("#cg-image-api-url");
            if (urlInput) urlInput.value = stUrl;
            const root = getRootSettings();
            if (!root.banana) root.banana = {};
            root.banana.apiUrl = stUrl;
            root.banana.useGrokFormat = "true";
            root.banana.grokRefImageParam = "auto";
            if (ensureSettings().useCustomImageConfig) {
                ensureSettings().imageApiUrl = stUrl;
            }
            saveSettingsDebounced();
            toastr.success(`已同步 ST API 地址：${stUrl}`);
        });

        tab.querySelector("#cg-btn-reset-prompt")?.addEventListener("click", () => {
            const el = tab.querySelector("#cg-system-prompt");
            if (el) el.value = DEFAULT_PLANNER_SYSTEM_PROMPT;
            save();
            toastr.success("已恢复默认规划师提示词");
        });

        tab.querySelector("#cg-btn-load-gensokyo")?.addEventListener("click", async () => {
            const gsk = await loadBundledGensokyoRefs();
            const cfg = ensureSettings();
            cfg.customRefMap = { ...gsk, ...(cfg.customRefMap || {}) };
            saveSettingsDebounced();
            await refreshRefStats();
            toastr.success(`已导入《幻想乡缘起》${Object.keys(gsk).length} 位角色立绘映射`);
        });

        tab.querySelector("#cg-btn-fetch-script-refs")?.addEventListener("click", async () => {
            const cfg = ensureSettings();
            const urls = String(cfg.refSourceUrls || "")
                .split(/\r?\n/)
                .map((s) => s.trim())
                .filter((s) => /^https?:\/\//i.test(s));
            if (urls.length === 0) {
                toastr.warning("请先在上方输入角色卡脚本 URL（每行一个）");
                return;
            }
            let added = 0;
            for (const u of urls) {
                try {
                    let scriptText = "";
                    try {
                        const resp = await fetch(u);
                        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
                        scriptText = await resp.text();
                    } catch (directErr) {
                        const proxy = await probeLocalProxy();
                        if (!proxy.available) throw directErr;
                        const pResp = await fetch("/api/plugins/st-chatu8-cg-proxy/fetch-ref", {
                            method: "POST",
                            headers: getContext().getRequestHeaders(),
                            body: JSON.stringify({ url: u }),
                        });
                        const pData = await pResp.json();
                        if (!pResp.ok || !pData?.text) throw new Error(pData?.error?.message || `HTTP ${pResp.status}`);
                        scriptText = pData.text;
                    }
                    const extracted = parseRefMapFromScriptText(scriptText);
                    cfg.customRefMap = { ...(cfg.customRefMap || {}), ...extracted };
                    added += Object.keys(extracted).length;
                } catch (err) {
                    toastr.error(`抓取失败 (${u}): ${err.message}`);
                }
            }
            saveSettingsDebounced();
            await refreshRefStats();
            if (added > 0) toastr.success(`成功提取并合并 ${added} 条角色立绘映射`);
        });

        tab.querySelector("#cg-btn-import-refs-json")?.addEventListener("click", () => {
            const input = document.createElement("input");
            input.type = "file";
            input.accept = ".json,application/json";
            input.onchange = async (e) => {
                const file = e.target.files?.[0];
                if (!file) return;
                try {
                    const obj = JSON.parse(await file.text());
                    if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
                        throw new Error("JSON 格式应为 { \"角色名\": \"https://...\" }");
                    }
                    const cfg = ensureSettings();
                    let count = 0;
                    for (const [k, v] of Object.entries(obj)) {
                        if (typeof v === "string" && /^https?:\/\/|^data:image\//i.test(v.trim())) {
                            cfg.customRefMap[k.trim()] = v.trim();
                            count++;
                        }
                    }
                    saveSettingsDebounced();
                    await refreshRefStats();
                    toastr.success(`已导入 ${count} 条自定义角色参考图映射`);
                } catch (err) {
                    toastr.error(`导入失败：${err.message}`);
                }
            };
            input.click();
        });

        tab.querySelector("#cg-btn-export-refs-json")?.addEventListener("click", async () => {
            const { map } = await buildEffectiveRefMap();
            const blob = new Blob([JSON.stringify(map, null, 2)], { type: "application/json" });
            const url = URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = url;
            a.download = "cg-ref-map.json";
            a.click();
            URL.revokeObjectURL(url);
        });

        tab.querySelector("#cg-btn-test-ref-match")?.addEventListener("click", async () => {
            const input = tab.querySelector("#cg-test-char-input");
            const out = tab.querySelector("#cg-test-ref-output");
            const query = (input?.value || "").trim();
            if (!query) {
                toastr.info("请输入角色名（多个可用逗号分隔）");
                return;
            }
            const names = query.split(/[,，、|]/).map((s) => s.trim()).filter(Boolean);
            const refs = await resolveRefsForCharacters(names, "");
            if (out) {
                if (refs.length === 0) {
                    out.innerHTML = `<span style="color:#f59e0b;">未匹配到任何参考图</span>`;
                } else {
                    out.innerHTML = refs
                        .map(
                            (r) =>
                                `<div class="cg-ref-preview-item"><img src="${escapeHtml(r.value)}" /><span>${escapeHtml(r.name)}</span></div>`
                        )
                        .join("");
                }
            }
        });

        populateCgSettingsUI();
    }

    // ==================== Event Listeners ====================

    function initEventListeners() {
        const ctx = getContext();
        const { eventSource, eventTypes } = ctx;

        eventSource.on(eventTypes.GENERATION_STARTED, () => {
            const chat = ctx.chat || [];
            lastGenChatLength = chat.length;
            const last = chat[chat.length - 1];
            lastGenSwipeLen = last?.swipes?.length || 0;
        });

        eventSource.on(eventTypes.GENERATION_ENDED, async (data) => {
            const cfg = ensureSettings();
            const chat = ctx.chat || [];
            const curLen = chat.length;
            const lastMsg = chat[curLen - 1];
            const curSwipeLen = lastMsg?.swipes?.length || 0;
            const increased = curLen > lastGenChatLength || curSwipeLen > lastGenSwipeLen;

            const mesId =
                increased && typeof data === "number" && data >= 0 && data < curLen
                    ? data
                    : curLen - 1;

            if (mesId >= 0 && chat[mesId] && !chat[mesId].is_user && !chat[mesId].is_system) {
                const swipeId = chat[mesId].swipe_id ?? 0;
                gallery.refreshFloor(mesId, swipeId);
            }

            if (!cfg.enabled || !cfg.autoTrigger) return;
            if (!increased) return;
            if (mesId < 0 || !chat[mesId] || chat[mesId].is_user || chat[mesId].is_system) return;

            const swipeId = chat[mesId].swipe_id ?? 0;
            const dedupKey = `${getCurrentChatKey()}::${mesId}::${swipeId}`;
            if (processedKeys.has(dedupKey)) return;
            processedKeys.add(dedupKey);

            const { body } = extractStoryBody(chat[mesId].mes || "", {
                extractContentTag: cfg.extractContentTag,
            });
            if (!body || body.length < 10) {
                log(`Floor #${mesId} body too short (${body.length}), skipping auto CG.`);
                return;
            }

            // Slight delay so同层 UI / message save settles cleanly
            setTimeout(() => {
                runCgPipelineForFloor(mesId, { swipeId });
            }, 350);
        });

        eventSource.on(eventTypes.CHARACTER_MESSAGE_RENDERED, (mesId) => {
            if (typeof mesId === "number" && ctx.chat?.[mesId]) {
                const sw = ctx.chat[mesId].swipe_id ?? 0;
                if (activeFloorMesId === mesId || mesId === findLatestAiFloor()) {
                    gallery.refreshFloor(mesId, sw);
                }
            }
        });

        eventSource.on(eventTypes.MESSAGE_SWIPED, (mesId) => {
            if (typeof mesId === "number" && ctx.chat?.[mesId]) {
                gallery.refreshFloor(mesId, ctx.chat[mesId].swipe_id ?? 0);
            }
        });

        eventSource.on(eventTypes.MESSAGE_DELETED, () => {
            objectUrlCache.clear();
            const latest = findLatestAiFloor();
            if (latest >= 0) {
                gallery.refreshFloor(latest, ctx.chat?.[latest]?.swipe_id ?? 0);
            }
        });

        eventSource.on(eventTypes.CHAT_CHANGED, () => {
            processedKeys.clear();
            objectUrlCache.clear();
            activeFloorMesId = -1;
            activeFloorSwipeId = 0;
            gallery.setLastPlan(-1, 0, null);
            const latest = findLatestAiFloor();
            if (latest >= 0) {
                gallery.refreshFloor(latest, ctx.chat?.[latest]?.swipe_id ?? 0);
            } else {
                gallery.refreshFloor(0, 0);
            }
            refreshRefStats();
        });
    }

    // ==================== Bootstrap ====================

    gallery.init();
    bindCgSettingsUI();
    initEventListeners();
    probeLocalProxy(true);

    // Expose lightweight debug/control hook on window for manual testing or future card integration
    window.stChatu8Cg = {
        runForFloor: (mesId, opts) => runCgPipelineForFloor(mesId, opts),
        resolveRefs: (names, hint) => resolveRefsForCharacters(names, hint),
        extractStoryBody,
        buildCgPlanSchema,
        openGallery: () => gallery.setOpen(true),
        refreshUI: () => {
            populateCgSettingsUI();
            gallery.applyVisibility();
        },
    };

    log("CG Planner module initialized.");
    return window.stChatu8Cg;
}
