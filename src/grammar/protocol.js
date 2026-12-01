// Grammar-check protocol for the user's own English messages.

export const GRAMMAR_PROTOCOL_VERSION = 1;

const SYSTEM_PROMPT = `You check English written by a Chinese learner who is chatting in English during a role-play.
Check only the text inside <msg>. Report real mistakes:
- grammar: tense, agreement, articles, word order, missing or extra words
- a wrong word or a wrong word form
- spelling
- punctuation, spacing or capitalization that is wrong in English, for example Chinese full-width punctuation such as ，。？！ inside English, a missing space after a comma, a capital letter after a comma

Do not report:
- casual spoken style: gonna, wanna, gotta, kinda, ain't, dropped subjects or auxiliaries that are normal in speech ("You gonna...?", "Sounds good.")
- slang, interjections, deliberate repetition, emoji, names
- role-play formatting such as *actions* and quotation marks around the whole message

Keep the writer's meaning and tone. Make the smallest change that fixes each mistake. Do not rewrite for style.

Reply with JSON only, no code fence:
{"corrected":"<the whole message with every fix applied, or exactly the input if nothing is wrong>","issues":[{"wrong":"<exact text from the message>","right":"<replacement>","level":"major or minor","why":"<one short sentence in Simplified Chinese>"}]}
level is "major" for grammar, wrong words and spelling, "minor" for punctuation, spacing and capitalization.`;

const NATURAL_RULE = `
Also add "natural": one more natural way a native speaker would say the whole message in the same tone. Omit it if the corrected message already sounds natural.`;

/**
 * @param {string} message the user's message as sent
 * @param {{ natural?: boolean }} [options]
 */
export function buildGrammarMessages(message, options = {}) {
    return [
        { role: 'system', content: SYSTEM_PROMPT + (options.natural ? NATURAL_RULE : '') },
        { role: 'user', content: `<msg>${message}</msg>` },
    ];
}

function extractJson(text) {
    const s = String(text ?? '')
        .replace(/<(think|thinking|reasoning)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
        .replace(/```(?:json)?/gi, '');
    const start = s.indexOf('{');
    const end = s.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    try {
        return JSON.parse(s.slice(start, end + 1));
    } catch {
        return null;
    }
}

/**
 * @param {string} reply raw model output
 * @param {string} original the message that was checked
 * @returns {{ corrected: string, natural: string|null, issues: { wrong: string, right: string, level: 'major'|'minor', why: string }[] } | null}
 */
export function parseGrammar(reply, original) {
    const j = extractJson(reply);
    if (!j || typeof j !== 'object') return null;
    const corrected = typeof j.corrected === 'string' && j.corrected.trim() ? j.corrected.trim() : original;
    const issues = Array.isArray(j.issues) ? j.issues : [];
    return {
        corrected,
        natural: typeof j.natural === 'string' && j.natural.trim() && j.natural.trim() !== corrected ? j.natural.trim() : null,
        issues: issues
            .filter(x => x && typeof x === 'object' && typeof x.wrong === 'string')
            .map(x => ({
                wrong: x.wrong,
                right: typeof x.right === 'string' ? x.right : '',
                level: x.level === 'minor' ? 'minor' : 'major',
                why: typeof x.why === 'string' ? x.why.slice(0, 200) : '',
            }))
            .filter(x => x.wrong !== x.right),
    };
}
