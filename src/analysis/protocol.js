// Labeling protocol between the plugin and the analysis model.
// The model only sees numbered units and answers one line per unit: n|type|speaker|tone.

export const PROTOCOL_VERSION = 3;

export const TYPES = /** @type {const} */ (['N', 'D', 'T', 'Q', 'S']);

export const USER_SPEAKER = '你';

const SYSTEM_PROMPT = `你是有声书的配音标注员。用户给你一段小说或角色扮演的回复，已经切成带编号的片段，⟦编号⟧写在每个片段的开头。逐个片段标注它是什么、是谁说的。

【类型】
N：旁白、叙述、动作和神态描写
D：角色说出口的话（对话、喊话、自言自语、电话里的话）
T：角色心里想的话（心声、内心独白）
Q：带引号但没有人在说话，比如强调的词、引用的说法、外号、称呼、书名、招牌
S：不该读出来的内容，比如模型思维链或推理草稿（不是角色心声）、状态栏、数值面板、系统提示、OOC、作者的话

【说话人】
- D 和 T 必须写说话人，N、Q、S 写 -
- 用户扮演的角色写"你"
- 角色表里有的人，写角色表里的名字；文中用的是昵称、简称、译名、代词时，换成角色表里对应的名字
- 根据动作描写、称呼、对话轮次和代词判断
- 不要默认把引号里的话算给主角。尤其有多个说话人时，先核对称呼和紧邻的动作描写。判断不出来就写 ?，不要猜
- 角色表里没有的人，写他在文中的名字

【语气】只给 D 和 T 写，用 1~3 个英文单词描述说话的语气，例如 teasing、gentle、angry、whispering、sobbing、cold；没有明显语气写 -

【输出】按编号顺序每个片段一行，不能漏号，不要解释，不要加别的内容：
编号|类型|说话人|语气

如果出现了角色表里没有的人，在最后每人加一行：
@名字|性别（男/女/?）|文中的其他叫法，用逗号隔开，没有写 -`;

/**
 * @typedef {{ name: string, aliases?: string[], note?: string }} RosterEntry
 */

/**
 * @param {{ units: { n: number, shown: string }[], paragraphs: { label: string|null, units: number[] }[] }} seg
 */
export function renderSegments(seg) {
    return seg.paragraphs
        .map(p => (p.label ? `${p.label}：` : '') + p.units.map(i => {
            const u = seg.units[i];
            return `⟦${u.n}⟧${u.shown}${u.tr?.shown ?? ''}`;
        }).join(''))
        .join('\n');
}

/**
 * @param {object} args
 * @param {ReturnType<typeof import('../text/segment.js').segmentMessage>} args.seg
 * @param {RosterEntry[]} args.roster characters known for this chat, without the user
 * @param {string} [args.userName] the user's persona name
 * @param {string} [args.before] tail of the previous message, used only for context
 * @param {boolean} [args.review] run a fresh check of the types and speakers
 */
export function buildLabelMessages({ seg, roster, userName, before, review = false }) {
    const lines = ['【角色表】'];
    const userAlias = userName && userName !== USER_SPEAKER ? `，文中也可能叫"${userName}"` : '';
    lines.push(`- 你（用户扮演的角色${userAlias}）`);
    for (const r of roster) {
        const aliases = (r.aliases ?? []).filter(Boolean);
        const extra = [aliases.length ? `也叫：${aliases.join('、')}` : '', r.note ?? ''].filter(Boolean).join('；');
        lines.push(`- ${r.name}${extra ? `（${extra}）` : ''}`);
    }
    if (before?.trim()) {
        lines.push('', '【上文结尾】（只用来理解上下文，不要标注）', before.trim());
    }
    if (review) lines.push('', '【复核】重新判断每段的类型与归属。重点核对哪些话真的说出口，不要把被称呼的人误当成说话人；没有足够线索就填 ?。');
    lines.push('', `【正文】共 ${seg.units.length} 个片段`, renderSegments(seg));
    return [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: lines.join('\n') },
    ];
}

function cleanSpeaker(s) {
    const v = String(s ?? '').trim().replace(/^["'“”「」『』【】\[\]()（）]+|["'“”「」『』【】\[\]()（）]+$/g, '').trim();
    if (!v || v === '-' || v === '—' || v === '无') return null;
    if (/^[?？]+$/.test(v) || /^(未知|不明|unknown)$/i.test(v)) return '?';
    return v.slice(0, 40);
}

function cleanTone(s) {
    const v = String(s ?? '').trim();
    if (!v || v === '-' || v === '—' || v === '无') return null;
    const t = v.replace(/[^A-Za-z ,'-]/g, '').replace(/\s+/g, ' ').trim();
    return t ? t.slice(0, 40) : null;
}

/**
 * Tolerant parser: ignores reasoning blocks, code fences, bullets and stray prose.
 * @param {string} reply raw model output
 * @param {number} count number of units that were sent
 */
export function parseLabels(reply, count) {
    const text = String(reply ?? '')
        .replace(/<(think|thinking|reasoning)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
        .replace(/```[a-z]*/gi, '');
    /** @type {Map<number, { type: string, speaker: string|null, tone: string|null }>} */
    const labels = new Map();
    const newcomers = [];
    for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim().replace(/^[-*•>]\s*/, '');
        let m = line.match(/^[⟦\[【(（]?\s*(\d{1,4})\s*[⟧\]】)）]?\s*[|｜:：]\s*([NDTQS])\s*(?:[|｜]\s*([^|｜]*?)\s*)?(?:[|｜]\s*(.*?)\s*)?$/i);
        if (m) {
            const n = Number(m[1]);
            if (n < 1 || n > count || labels.has(n)) continue;
            const type = m[2].toUpperCase();
            const spoken = type === 'D' || type === 'T';
            labels.set(n, {
                type,
                speaker: spoken ? (cleanSpeaker(m[3]) ?? '?') : null,
                tone: spoken ? cleanTone(m[4]) : null,
            });
            continue;
        }
        m = line.match(/^@\s*([^|｜]+?)\s*[|｜]\s*([^|｜]*?)\s*(?:[|｜]\s*(.*?))?\s*$/);
        if (m) {
            const name = cleanSpeaker(m[1]);
            if (!name || name === '?') continue;
            const g = m[2].trim();
            const gender = /^(男|male|m)$/i.test(g) ? 'm' : /^(女|female|f)$/i.test(g) ? 'f' : null;
            const aliases = String(m[3] ?? '').split(/[,，、]/).map(cleanSpeaker).filter(a => a && a !== '?' && a !== name);
            newcomers.push({ name, gender, aliases });
        }
    }
    const missing = [];
    for (let n = 1; n <= count; n++) if (!labels.has(n)) missing.push(n);
    return { labels, newcomers, missing };
}
