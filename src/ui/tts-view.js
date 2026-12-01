// Speech service settings: keys, models, voices and preview for Fish Audio and OpenAI-compatible TTS.
import { getKey, setKey } from '../keys.js';
import * as player from '../player.js';
import { DEFAULT_PREVIEW_TEXT, getSettings, saveSettings } from '../settings.js';
import { FISH_MODELS, getVoice, listModels as listFishModels, listMyVoices, parseVoiceId, searchVoices } from '../tts/fish.js';
import { describeTtsError, PROVIDERS, synthesize } from '../tts/index.js';
import { checkKey as checkOpenAiKey, isLatent, listModels as listOpenAiModels, listVoices as listOpenAiVoices, normalizeBase, parseVoice } from '../tts/openai.js';
import { isAbort, maskKey, uuid } from '../util.js';
import { button, clear, field, h, icon } from './dom.js';
import { popView, pushView } from './float.js';

const previewCache = new Map();
let previewRun = null;

function cfgOf(id) {
    return getSettings().tts[id];
}

function setStatus(el, text, kind = '') {
    el.textContent = text;
    el.className = `stab-status ${kind ? `stab-${kind}` : ''}`;
}

function select(options, value, onChange) {
    const el = h('select', { class: 'text_pole stab-select' });
    for (const o of options) el.append(h('option', { value: o.id, selected: o.id === value }, o.label));
    if (value && !options.some(o => o.id === value)) el.append(h('option', { value, selected: true }, value));
    el.addEventListener('change', () => onChange(el.value));
    return el;
}

function input(value, props, onCommit) {
    const el = h('input', { class: 'text_pole stab-input', value: value ?? '', autocomplete: 'off', spellcheck: 'false', ...props });
    el.addEventListener('change', () => onCommit(el.value));
    return el;
}

function speedField(cfg) {
    const out = h('span', { class: 'stab-range-value' }, Number(cfg.speed || 1).toFixed(2));
    const range = h('input', { type: 'range', min: '0.5', max: '2', step: '0.05', value: String(cfg.speed || 1), class: 'stab-range' });
    range.addEventListener('input', () => {
        out.textContent = Number(range.value).toFixed(2);
    });
    range.addEventListener('change', () => {
        cfg.speed = Number(range.value);
        saveSettings();
    });
    return field('语速', h('div', { class: 'stab-row' }, range, out));
}

function transportField(cfg) {
    return field('连接方式', select([
        { id: 'direct', label: '直接连接（推荐）' },
        { id: 'st-proxy', label: '通过酒馆转发（需在 config.yaml 打开 enableCorsProxy）' },
    ], cfg.transport, v => {
        cfg.transport = v;
        saveSettings();
    }));
}

/** Key row: the saved key is never shown again, only its last four characters. */
function keyField(slot, placeholder, verify, onChange) {
    const status = h('small', { class: 'stab-status' });
    const showSaved = () => {
        setStatus(status, getKey(slot) ? `已保存 ${maskKey(getKey(slot))}` : '还没有保存 Key');
        onChange?.();
    };
    showSaved();
    const box = h('input', { type: 'text', class: 'text_pole stab-input masked-secret stab-secret', placeholder, autocomplete: 'off', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false' });
    const save = button('保存', {
        onclick: async () => {
            if (!box.value.trim()) return;
            const key = await setKey(slot, box.value);
            box.value = '';
            showSaved();
            if (!verify) return;
            setStatus(status, `已保存 ${maskKey(key)}，正在检查…`);
            try {
                const result = await verify(key);
                if (result === 'unknown') setStatus(status, `已保存 ${maskKey(key)}。这个服务没法自动检查 Key，点试听就知道能不能用。`);
                else setStatus(status, `已保存 ${maskKey(key)}，Key 可以用 ✓`, 'ok');
            } catch (err) {
                setStatus(status, `已保存 ${maskKey(key)}。${describeTtsError(slot, err)}`, 'error');
            }
        },
    });
    const wipe = button('清除', {
        class: 'stab-quiet',
        onclick: async () => {
            await setKey(slot, '');
            showSaved();
        },
    });
    return field('API Key', h('div', null, h('div', { class: 'stab-row' }, box, save, wipe), status),
        'Key 只存在这台设备的浏览器里，不会存进酒馆设置，也不会上传。');
}

function previewButton(providerId, getVoiceId) {
    const status = h('small', { class: 'stab-status' });
    const btn = button('试听', {
        class: 'stab-primary',
        onclick: async () => {
            if (previewRun) {
                previewRun.abort();
                player.stop();
                return;
            }
            const cfg = cfgOf(providerId);
            const text = (getSettings().tts.previewText || DEFAULT_PREVIEW_TEXT).trim();
            const voice = getVoiceId();
            const cacheKey = JSON.stringify([providerId, cfg.model, cfg.baseUrl ?? '', voice, cfg.speed, cfg.latency ?? '', cfg.format ?? '', text]);
            const run = new AbortController();
            previewRun = run;
            btn.classList.add('stab-busy');
            btn.querySelector('span').textContent = '停止';
            try {
                let blob = previewCache.get(cacheKey);
                if (!blob) {
                    setStatus(status, '正在合成…');
                    blob = await synthesize(providerId, { text, voice, signal: run.signal });
                    previewCache.set(cacheKey, blob);
                    if (previewCache.size > 8) previewCache.delete(previewCache.keys().next().value);
                }
                if (run.signal.aborted) return;
                setStatus(status, '正在播放…');
                await player.play(blob);
                setStatus(status, '');
            } catch (err) {
                if (isAbort(err) || run.signal.aborted) setStatus(status, '');
                else setStatus(status, err?.kind ? describeTtsError(providerId, err) : String(err?.message ?? err), 'error');
            } finally {
                if (previewRun === run) previewRun = null;
                btn.classList.remove('stab-busy');
                btn.querySelector('span').textContent = '试听';
            }
        },
    }, 'fa-play');
    return h('div', { class: 'stab-preview' }, btn, status);
}

function card(title, badge, open, ...content) {
    const el = h('details', { class: 'stab-card', open }, h('summary', null, h('span', { class: 'stab-card-title' }, title), badge), ...content);
    return el;
}

function badgeFor(slot) {
    const el = h('span', { class: 'stab-badge' });
    const paint = () => {
        el.textContent = getKey(slot) ? '已填 Key' : '未填 Key';
        el.classList.toggle('stab-ok', !!getKey(slot));
    };
    paint();
    return { el, paint };
}

function voiceLabel(v) {
    const langs = v.languages?.length ? v.languages.join('/') : '';
    return [v.title, langs].filter(Boolean).join(' · ');
}

function voiceRow(v, onPick) {
    let playing = false;
    const sampleBtn = v.sample ? h('button', {
        type: 'button', class: 'stab-icon-btn', title: '听样音（不花额度）', 'aria-label': '听样音',
        onclick: async () => {
            if (playing) {
                player.stop();
                return;
            }
            playing = true;
            sampleBtn.classList.add('stab-busy');
            try {
                await player.play(v.sample);
            } catch {
                // Sample links can expire; the voice itself still works.
            } finally {
                playing = false;
                sampleBtn.classList.remove('stab-busy');
            }
        },
    }, icon('fa-volume-high')) : null;
    return h('li', { class: 'stab-voice' },
        h('div', { class: 'stab-voice-main' },
            h('div', { class: 'stab-voice-title' }, v.title),
            h('small', { class: 'stab-hint' }, [v.languages.join('/'), v.tags.slice(0, 4).join(' '), v.state && v.state !== 'trained' ? `状态：${v.state}` : ''].filter(Boolean).join(' · ')),
        ),
        sampleBtn,
        button('使用', { onclick: () => onPick(v) }),
    );
}

function fishVoicePicker(onPick) {
    const cfg = cfgOf('fish');
    const list = h('ul', { class: 'stab-voice-list' });
    const status = h('small', { class: 'stab-status' });
    const more = button('更多结果', { class: 'stab-quiet', hidden: true });
    let page = 1;

    const query = h('input', { class: 'text_pole stab-input', placeholder: '搜索：例如 温柔 男声 / narrator', autocomplete: 'off' });
    const lang = select([
        { id: '', label: '全部语言' }, { id: 'zh', label: '中文' }, { id: 'en', label: '英文' }, { id: 'ja', label: '日语' },
    ], '', () => {});
    const searchRow = h('div', { class: 'stab-row', hidden: true }, query, lang, button('搜索', { onclick: () => runSearch(true) }));
    query.addEventListener('keydown', e => {
        if (e.key === 'Enter') runSearch(true);
    });

    const pick = v => {
        player.stop();
        onPick(v);
        popView();
    };

    async function loadMine() {
        clear(list);
        more.hidden = true;
        if (!getKey('fish')) {
            setStatus(status, '先在上一页保存 Fish Audio 的 Key，才能看到你自己的音色。也可以切到“搜索音色库”。');
            return;
        }
        setStatus(status, '正在读取你的音色…');
        try {
            const voices = await listMyVoices(cfg, getKey('fish'));
            setStatus(status, voices.length ? `共 ${voices.length} 个` : '你的账号下还没有音色。');
            for (const v of voices) list.append(voiceRow(v, pick));
        } catch (err) {
            setStatus(status, describeTtsError('fish', err), 'error');
        }
    }

    async function runSearch(reset) {
        if (reset) {
            page = 1;
            clear(list);
        }
        more.hidden = true;
        setStatus(status, '正在搜索…');
        try {
            const res = await searchVoices(cfg, getKey('fish'), { query: query.value.trim(), language: lang.value, page });
            for (const v of res.items) list.append(voiceRow(v, pick));
            const shown = list.children.length;
            setStatus(status, shown ? `显示 ${shown} 个，共约 ${res.total} 个` : '没有找到，换个词试试。');
            more.hidden = shown >= res.total || !res.items.length;
        } catch (err) {
            setStatus(status, describeTtsError('fish', err), 'error');
        }
    }
    more.addEventListener('click', () => {
        page++;
        runSearch(false);
    });

    const tabMine = button('我的音色', { class: 'stab-tab stab-on' });
    const tabSearch = button('搜索音色库', { class: 'stab-tab' });
    const switchTo = m => {
        tabMine.classList.toggle('stab-on', m === 'mine');
        tabSearch.classList.toggle('stab-on', m === 'search');
        searchRow.hidden = m !== 'search';
        clear(list);
        setStatus(status, '');
        if (m === 'mine') loadMine();
        else query.focus();
    };
    tabMine.addEventListener('click', () => switchTo('mine'));
    tabSearch.addEventListener('click', () => switchTo('search'));

    const el = h('div', { class: 'stab-view' },
        h('div', { class: 'stab-tabs' }, tabMine, tabSearch),
        searchRow,
        status,
        list,
        more,
        h('small', { class: 'stab-hint' }, '喇叭按钮播放音色自带的样音，不花额度。'),
    );
    loadMine();
    return { el, onLeave: () => player.stop() };
}

function fishCard() {
    const cfg = cfgOf('fish');
    const voiceInfo = h('small', { class: 'stab-status' });
    const voiceBox = input(cfg.voice, { placeholder: '音色 ID，或粘贴 fish.audio 音色页面的网址' }, v => setVoiceFromText(v));

    async function describeVoice() {
        if (!cfg.voice) {
            setStatus(voiceInfo, '不填就用模型的默认声音。');
            return;
        }
        if (cfg.voiceTitle) setStatus(voiceInfo, cfg.voiceTitle);
        try {
            const v = await getVoice(cfg, getKey('fish'), cfg.voice);
            cfg.voiceTitle = voiceLabel(v);
            saveSettings();
            setStatus(voiceInfo, `${cfg.voiceTitle} ✓`, 'ok');
        } catch (err) {
            if (err.status === 404 || err.status === 400) setStatus(voiceInfo, '找不到这个音色 ID，请检查。', 'error');
            else if (!cfg.voiceTitle) setStatus(voiceInfo, `暂时无法确认音色名称：${describeTtsError('fish', err)}`);
        }
    }

    function setVoice(id, title = '') {
        cfg.voice = id;
        cfg.voiceTitle = title;
        voiceBox.value = id;
        saveSettings();
        describeVoice();
    }

    function setVoiceFromText(text) {
        const id = parseVoiceId(text);
        if (text.trim() && !id) {
            setStatus(voiceInfo, '这不像 Fish 的音色 ID（应是 32 位字母数字）。', 'error');
            return;
        }
        setVoice(id);
    }

    const modelStatus = h('small', { class: 'stab-status' });
    const onModel = v => {
        cfg.model = v;
        saveSettings();
    };
    let modelSel = select(FISH_MODELS, cfg.model, onModel);
    const refreshModels = h('button', {
        type: 'button', class: 'stab-icon-btn', title: '从 Fish 读取最新模型列表', 'aria-label': '刷新模型列表',
        onclick: async () => {
            refreshModels.classList.add('stab-loading');
            setStatus(modelStatus, '');
            try {
                const models = await listFishModels(cfg, getKey('fish'));
                if (models.length) {
                    const next = select(models, cfg.model, onModel);
                    modelSel.replaceWith(next);
                    modelSel = next;
                    setStatus(modelStatus, `读到 ${models.length} 个模型`);
                }
            } catch (err) {
                setStatus(modelStatus, describeTtsError('fish', err), 'error');
            } finally {
                refreshModels.classList.remove('stab-loading');
            }
        },
    }, icon('fa-rotate'));

    describeVoice();
    const badge = badgeFor('fish');
    return card('Fish Audio', badge.el, getSettings().tts.active === 'fish',
        keyField('fish', '粘贴 Fish Audio 的 API Key', key => listMyVoices(cfg, key), badge.paint),
        field('模型', h('div', null, h('div', { class: 'stab-row' }, modelSel, refreshModels), modelStatus), '「S2.1 Pro Free」免费，账户没有余额时用它。'),
        field('音色', h('div', null,
            h('div', { class: 'stab-row' }, voiceBox, button('选择', { onclick: () => {
                const picker = fishVoicePicker(v => setVoice(v.id, voiceLabel(v)));
                pushView('选择 Fish 音色', picker.el, picker.onLeave);
            } })),
            voiceInfo,
        )),
        speedField(cfg),
        field('合成质量', select([
            { id: 'normal', label: '质量优先（推荐）' },
            { id: 'balanced', label: '平衡' },
            { id: 'low', label: '速度优先' },
        ], cfg.latency, v => {
            cfg.latency = v;
            saveSettings();
        })),
        transportField(cfg),
        previewButton('fish', () => cfg.voice),
    );
}

function iconButton(name, title, onclick) {
    const btn = h('button', { type: 'button', class: 'stab-icon-btn', title, 'aria-label': title });
    btn.append(icon(name));
    btn.addEventListener('click', async () => {
        btn.classList.add('stab-loading');
        try {
            await onclick();
        } finally {
            btn.classList.remove('stab-loading');
        }
    });
    return btn;
}

function fillDatalist(list, items) {
    clear(list);
    for (const it of items) list.append(h('option', { value: it.id }, it.title ?? it.label ?? it.id));
}

function openAiCard() {
    const cfg = cfgOf('openai');
    const uid = uuid().slice(0, 8);
    const baseHint = h('small', { class: 'stab-hint' });
    const updateHint = () => {
        baseHint.textContent = isLatent(cfg)
            ? 'Latent：音色可以直接粘贴音色库里那个声音的网址，也可以只填网址最后一段（例如 aria）。只能用已经发布的音色；模型不用改。Key 30 天过期，重新登录 Latent 网站会续期。'
            : '一般以 /v1 结尾。插件会在后面加 /audio/speech。';
    };
    updateHint();
    const base = input(cfg.baseUrl, { placeholder: 'https://…/v1', inputmode: 'url' }, v => {
        cfg.baseUrl = normalizeBase(v);
        base.value = cfg.baseUrl;
        saveSettings();
        updateHint();
    });

    const modelList = h('datalist', { id: `stab-models-${uid}` });
    const modelStatus = h('small', { class: 'stab-status' });
    const model = input(cfg.model, { placeholder: '例如 tts-1', list: modelList.id }, v => {
        cfg.model = v.trim();
        saveSettings();
    });
    const refreshModels = iconButton('fa-rotate', '读取模型列表', async () => {
        setStatus(modelStatus, '正在读取…');
        try {
            const models = await listOpenAiModels(cfg, getKey('openai'));
            fillDatalist(modelList, models);
            setStatus(modelStatus, models.length ? `读到 ${models.length} 个，点输入框可以选。` : '没有读到模型，请手动填写。');
        } catch (err) {
            setStatus(modelStatus, isLatent(cfg) ? 'Latent 没有模型列表，也不需要，保持默认即可。' : `${describeTtsError('openai', err)} 可以手动填写。`);
        }
    });

    const voiceList = h('datalist', { id: `stab-voices-${uid}` });
    const voiceStatus = h('small', { class: 'stab-status' });
    const voice = input(cfg.voice, { placeholder: '音色名或 ID，也可以粘贴音色页面的网址', list: voiceList.id }, v => {
        cfg.voice = parseVoice(v);
        voice.value = cfg.voice;
        saveSettings();
    });
    const refreshVoices = iconButton('fa-list', '读取音色列表', async () => {
        setStatus(voiceStatus, '正在读取…');
        try {
            const voices = await listOpenAiVoices(cfg, getKey('openai'));
            fillDatalist(voiceList, voices);
            setStatus(voiceStatus, `读到 ${voices.length} 个，点输入框可以选。`);
        } catch (err) {
            setStatus(voiceStatus, isLatent(cfg) ? 'Latent 没有提供音色列表，请从音色库网址复制音色名。' : '这个服务没有提供音色列表，请手动填写。');
        }
    });

    const badge = badgeFor('openai');
    return card('OpenAI 兼容', badge.el, getSettings().tts.active === 'openai',
        field('接口地址', h('div', null, base, baseHint)),
        keyField('openai', '粘贴 Key（Latent 的 Key 以 lat_tk_ 开头）', key => checkOpenAiKey(cfg, key), badge.paint),
        field('模型', h('div', null, h('div', { class: 'stab-row' }, model, refreshModels), modelList, modelStatus)),
        field('音色', h('div', null, h('div', { class: 'stab-row' }, voice, refreshVoices), voiceList, voiceStatus)),
        speedField(cfg),
        field('音频格式', select([
            { id: 'mp3', label: 'mp3（推荐）' },
            { id: 'opus', label: 'opus（更省流量）' },
            { id: 'wav', label: 'wav' },
        ], cfg.format, v => {
            cfg.format = v;
            saveSettings();
        })),
        transportField(cfg),
        previewButton('openai', () => cfg.voice),
    );
}

/** Home view of the panel for this release: speech service settings and preview. */
export function buildTtsView() {
    const s = getSettings().tts;
    const radios = Object.values(PROVIDERS).map(p => h('label', { class: 'stab-seg' },
        h('input', { type: 'radio', name: 'stab-active', value: p.id, checked: s.active === p.id, onchange: () => {
            s.active = p.id;
            saveSettings();
        } }),
        h('span', null, p.label),
    ));
    const previewText = h('textarea', { class: 'text_pole stab-textarea', rows: '2', placeholder: DEFAULT_PREVIEW_TEXT });
    previewText.value = s.previewText ?? '';
    previewText.addEventListener('change', () => {
        s.previewText = previewText.value.trim() || DEFAULT_PREVIEW_TEXT;
        saveSettings();
    });

    const el = h('div', { class: 'stab-view' },
        field('默认语音服务', h('div', { class: 'stab-segs' }, radios), '两个服务可以都填好。以后给角色选声音时，两边的声音都能选。'),
        fishCard(),
        openAiCard(),
        field('试听文字', previewText),
    );
    return { title: '有声书 · 语音设置', el, onLeave: () => {
        previewRun?.abort();
        player.stop();
    } };
}
