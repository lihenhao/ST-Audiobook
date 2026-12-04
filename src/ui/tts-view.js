// Speech service settings: keys, models, voices and preview for Fish Audio and OpenAI-compatible TTS.
import { getKey } from '../keys.js';
import * as player from '../player.js';
import { DEFAULT_PREVIEW_TEXT, getSettings, saveSettings } from '../settings.js';
import { FISH_MODELS, getVoice, listModels as listFishModels, listMyVoices, parseVoiceId, searchVoices } from '../tts/fish.js';
import { describeTtsError, PROVIDERS, synthesize } from '../tts/index.js';
import { isLatent, listModels as listOpenAiModels, listVoices as listOpenAiVoices, normalizeBase, parseVoice } from '../tts/openai.js';
import { listVoices, addVoice, updateVoice, removeVoice, setDefaultVoice, defaultVoice, serviceName, genderLabel, voiceLabelFor, guessGender } from '../voices.js';
import { isAbort, uuid } from '../util.js';
import { button, clear, field, h, icon } from './dom.js';
import { buildKeyField } from './key-field.js';
import { stopReading } from '../reader.js';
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

function previewButton(providerId, getVoiceId, flush = () => {}) {
    const status = h('small', { class: 'stab-status' });
    const btn = button('试听', {
        class: 'stab-primary',
        onclick: async () => {
            if (previewRun) {
                previewRun.abort();
                player.stop();
                return;
            }
            stopReading();
            player.unlock();
            const cfg = cfgOf(providerId);
            const text = (getSettings().tts.previewText || DEFAULT_PREVIEW_TEXT).trim();
            const voice = getVoiceId();
            const cacheKey = JSON.stringify([providerId, cfg.model, cfg.baseUrl ?? '', voice, cfg.speed, cfg.latency ?? '', cfg.format ?? '', text]);
            const run = new AbortController();
            previewRun = run;
            btn.classList.add('stab-busy');
            btn.querySelector('span').textContent = '停止';
            try {
                await flush();
                if (run.signal.aborted) return;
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

function voiceSaveControls(provider, getCurrentVoice, onChange) {
    const name = h('input', { class: 'text_pole stab-input', placeholder: '自定义别名（可不填）', 'aria-label': `${serviceName(provider)} 音色别名`, maxlength: 40 });
    const gender = select([{ id: '', label: '自动识别性别' }, { id: 'f', label: '女声' }, { id: 'm', label: '男声' }], '', () => {});
    gender.setAttribute('aria-label', `${serviceName(provider)} 音色性别`);
    const status = h('small', { class: 'stab-status', 'aria-live': 'polite' });
    const add = button('加入我的音色库', { onclick: () => {
        const current = getCurrentVoice();
        if (!current?.voice) {
            setStatus(status, '请先选择或填写有效音色，再加入音色库。', 'error');
            return;
        }
        const result = addVoice({ ...current, provider, alias: name.value, gender: gender.value || current.gender || guessGender(current.sourceTitle) });
        setStatus(status, result.added ? `已加入我的音色库：${voiceLabelFor(result.voice)}` : `这个声音已在音色库中：${voiceLabelFor(result.voice)}`, result.added ? 'ok' : '');
        if (result.added) {
            name.value = '';
            gender.value = '';
        }
        onChange();
    } }, 'fa-plus');
    return h('div', { class: 'stab-view' }, h('div', { class: 'stab-row' }, name, gender, add), status);
}

function voiceLibrary(focusId = '', onChange = () => {}) {
    const list = h('div', { class: 'stab-voice-list' });
    let editing = focusId;
    const render = () => {
        clear(list);
        const voices = listVoices();
        if (!voices.length) list.append(h('small', { class: 'stab-hint' }, '还没有保存声音。请在语音设置的服务卡中选择音色，试听后直接加入我的音色库。'));
        for (const v of voices) {
            const isEditing = editing === v.id;
            const title = h('input', { class: 'text_pole stab-input', value: v.alias, 'aria-label': '声音自定义别名', maxlength: 40, placeholder: '不填则使用服务原名或音色 ID' });
            const saveAlias = () => { updateVoice(v.id, { alias: title.value }); editing = ''; render(); onChange(); };
            title.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.isComposing) saveAlias(); });
            const rename = button('改名', { onclick: () => { editing = v.id; render(); } });
            const genderEdit = select([{ id: '', label: '不指定性别' }, { id: 'f', label: '女声' }, { id: 'm', label: '男声' }], v.gender, value => updateVoice(v.id, { gender: value }));
            const remove = button('删除', { class: 'stab-quiet', onclick: () => {
                if (confirm(`删除「${voiceLabelFor(v)}」？使用它的角色将改用默认声音。`)) { removeVoice(v.id); render(); onChange(); }
            } });
            const preview = previewButton(v.provider, () => v.voice);
            list.append(h('div', { class: 'stab-card stab-item' },
                h('div', { class: 'stab-row' }, h('strong', { class: 'stab-voice-name' }, voiceLabelFor(v)), !isEditing && rename),
                h('small', { class: 'stab-hint' }, `服务原名：${v.sourceTitle || '未提供'} · ${serviceName(v.provider)}`),
                h('small', { class: 'stab-hint' }, `音色 ID：${v.voice} · ${genderLabel(v.gender) || '未指定性别'}`),
                isEditing && h('div', { class: 'stab-view' }, field('自定义别名', title), h('div', { class: 'stab-actions' },
                    button('保存别名', { onclick: saveAlias }), button('取消', { onclick: () => { editing = ''; render(); } }))),
                genderEdit, h('div', { class: 'stab-actions' }, preview, remove)));
            if (isEditing) queueMicrotask(() => title.focus());
        }
    };
    render();
    return { el: h('div', { class: 'stab-view' },
        h('small', { class: 'stab-hint' }, '别名由你设置，留空也可以。改名不会改变音色 ID 或角色绑定。'),
        list,
    ), render };
}

export function myVoicesView(focusId = '') {
    return { title: '我的音色库', el: voiceLibrary(focusId).el, onLeave: stopPreview };
}

function stopPreview() {
    if (!previewRun) return;
    previewRun.abort();
    player.stop();
}

function fishCard(onSave, onVoiceChange) {
    const cfg = cfgOf('fish');
    const voiceInfo = h('small', { class: 'stab-status' });
    const voiceBox = input(cfg.voice, { placeholder: '音色 ID，或粘贴 fish.audio 音色页面的网址' }, v => setVoiceFromText(v));

    async function describeVoice() {
        const id = cfg.voice;
        if (!id) {
            setStatus(voiceInfo, '不填就用模型的默认声音。');
            return;
        }
        setStatus(voiceInfo, cfg.voiceTitle || '正在读取音色名称…');
        try {
            const v = await getVoice(cfg, getKey('fish'), id);
            if (cfg.voice !== id) return;
            cfg.voiceTitle = voiceLabel(v);
            saveSettings();
            onVoiceChange();
            setStatus(voiceInfo, `${cfg.voiceTitle} ✓`, 'ok');
        } catch (err) {
            if (cfg.voice !== id) return;
            if (err.status === 404 || err.status === 400) setStatus(voiceInfo, '找不到这个音色 ID，请检查。', 'error');
            else if (!cfg.voiceTitle) setStatus(voiceInfo, `暂时无法确认音色名称：${describeTtsError('fish', err)}`);
        }
    }

    function setVoice(id, title = '') {
        cfg.voice = id;
        cfg.voiceTitle = title;
        voiceBox.value = id;
        saveSettings();
        onVoiceChange();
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
    const badge = badgeFor('fish');
    const key = buildKeyField('fish', '粘贴 Fish Audio 的 API Key', badge.paint);
    const refreshModels = readButton('读取模型', async () => {
            setStatus(modelStatus, '');
            try {
                await key.flush();
                const models = await listFishModels(cfg, getKey('fish'));
                if (models.length) {
                    const next = select(models, cfg.model, onModel);
                    modelSel.replaceWith(next);
                    modelSel = next;
                    setStatus(modelStatus, `读到 ${models.length} 个模型`);
                }
            } catch (err) {
                setStatus(modelStatus, describeTtsError('fish', err), 'error');
            }
    });

    describeVoice();
    return card('Fish Audio', badge.el, getSettings().tts.active === 'fish',
        key.el,
        field('模型', h('div', null, h('div', { class: 'stab-row' }, modelSel, refreshModels), modelStatus), '「S2.1 Pro Free」免费，账户没有余额时用它。'),
        field('音色', h('div', null,
            h('div', { class: 'stab-row' }, voiceBox, button('选择', { onclick: async () => {
                try { await key.flush(); } catch { return; }
                const picker = fishVoicePicker(v => setVoice(v.id, voiceLabel(v)));
                pushView('选择 Fish 音色', picker.el, picker.onLeave);
            } })),
            voiceInfo,
            previewButton('fish', () => cfg.voice, key.flush),
            voiceSaveControls('fish', () => {
                const voice = parseVoiceId(voiceBox.value);
                if (!voice) return null;
                const sourceTitle = voice === cfg.voice ? (cfg.voiceTitle || '').split(' · ')[0] : '';
                return { voice, sourceTitle };
            }, onSave),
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
    );
}

function readButton(label, onclick) {
    const btn = button(label, { class: 'stab-quiet' });
    btn.addEventListener('click', async () => {
        btn.disabled = true;
        const old = btn.querySelector('span');
        if (old) old.textContent = '读取中…';
        try {
            await onclick();
        } finally {
            btn.disabled = false;
            if (old) old.textContent = label;
        }
    });
    return btn;
}

function fillDatalist(list, items) {
    clear(list);
    for (const it of items) list.append(h('option', { value: it.id }, it.title ?? it.label ?? it.id));
}

function openAiCard(onSave, onVoiceChange) {
    const cfg = cfgOf('openai');
    const uid = uuid().slice(0, 8);
    const baseHint = h('small', { class: 'stab-hint' });
    const badge = badgeFor('openai');
    const key = buildKeyField('openai', '粘贴语音服务的 API Key', badge.paint);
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
        refreshVoices.hidden = isLatent(cfg);
        refreshModels.hidden = isLatent(cfg);
        clear(voiceList);
        clear(modelList);
        onVoiceChange();
    });

    const modelList = h('datalist', { id: `stab-models-${uid}` });
    const modelStatus = h('small', { class: 'stab-status' });
    const model = input(cfg.model, { placeholder: '例如 tts-1', list: modelList.id }, v => {
        cfg.model = v.trim();
        saveSettings();
    });
    const refreshModels = readButton('读取模型', async () => {
        setStatus(modelStatus, '正在读取…');
        try {
            await key.flush();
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
        onVoiceChange();
    });
    const refreshVoices = readButton('读取音色', async () => {
        setStatus(voiceStatus, '正在读取…');
        try {
            await key.flush();
            const voices = await listOpenAiVoices(cfg, getKey('openai'));
            fillDatalist(voiceList, voices);
            setStatus(voiceStatus, `读到 ${voices.length} 个，点输入框可以选。`);
        } catch (err) {
            setStatus(voiceStatus, isLatent(cfg) ? 'Latent 没有提供音色列表，请从音色库网址复制音色名。' : '这个服务没有提供音色列表，请手动填写。');
        }
    });

    refreshVoices.hidden = isLatent(cfg);
    refreshModels.hidden = isLatent(cfg);
    return card('OpenAI 兼容', badge.el, getSettings().tts.active === 'openai',
        field('接口地址', h('div', null, base, baseHint)),
        key.el,
        field('模型', h('div', null, h('div', { class: 'stab-row' }, model, refreshModels), modelList, modelStatus)),
        field('音色', h('div', null,
            h('div', { class: 'stab-row' }, voice, refreshVoices), voiceList, voiceStatus,
            previewButton('openai', () => cfg.voice, key.flush),
            voiceSaveControls('openai', () => ({ voice: parseVoice(voice.value) }), onSave),
        )),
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
    );
}

export function buildTtsView() {
    const s = getSettings().tts;
    let left = false;
    const defaultSelect = select([], '', value => setDefaultVoice(value));
    defaultSelect.setAttribute('aria-label', '默认声音');
    const renderDefault = () => {
        if (left) return;
        const voices = listVoices();
        const current = defaultVoice();
        const cfg = cfgOf(s.active);
        const fallback = s.active === 'fish' ? cfg.voiceTitle || cfg.voice : cfg.voice;
        clear(defaultSelect);
        defaultSelect.append(h('option', { value: '', selected: !current, disabled: voices.length > 0 },
            `服务当前音色 · ${serviceName(s.active)} · ${fallback || '模型默认声音'}${voices.length ? '（仅音色库为空时使用）' : ''}`));
        for (const v of voices) defaultSelect.append(h('option', { value: v.id, selected: current?.id === v.id }, voiceLabelFor(v)));
    };
    const library = voiceLibrary('', renderDefault);
    const refreshVoices = () => {
        if (left) return;
        library.render();
        renderDefault();
    };
    renderDefault();
    const radios = Object.values(PROVIDERS).map(p => h('label', { class: 'stab-seg' },
        h('input', { type: 'radio', name: 'stab-active', value: p.id, checked: s.active === p.id, onchange: () => {
            s.active = p.id;
            saveSettings();
            renderDefault();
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
        field('默认声音', defaultSelect, '未单独指定声音的角色使用此声音。音色库有声音时，未设置的默认声音回退为库中第一个；音色库为空时才使用下方服务的当前音色。'),
        field('音色库为空时使用的服务', h('div', { class: 'stab-segs' }, radios), '两个服务可以都填好；有已保存的声音时，以下方音色库及上方默认声音选择为准。'),
        fishCard(refreshVoices, renderDefault),
        openAiCard(refreshVoices, renderDefault),
        field('我的音色库', library.el),
        field('试听文字', previewText),
    );
    return { title: '有声书 · 语音设置', el, onLeave: () => { left = true; stopPreview(); } };
}
