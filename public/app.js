/* PacePro: app de plano de treino com Strava. */
(function () {
  const A = window.Analysis, P = window.PlanParser;
  const $ = id => document.getElementById(id);
  // Tira os emojis do texto do plano na hora de mostrar (o arquivo .md continua com eles, que servem de marcador).
  const noEmoji = t => String(t || '').replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{26FF}]\uFE0F?\s*/gu, '');
  // Cor da barra do celular acompanha o fundo do tema escolhido.
  function syncThemeColor() {
    const m = document.querySelector('meta[name="theme-color"]'); if (!m) return;
    const c = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim(); if (c) m.setAttribute('content', c);
  }
  syncThemeColor();
  try { matchMedia('(prefers-color-scheme: light)').addEventListener('change', syncThemeColor); } catch (e) {}
  const pad = n => String(n).padStart(2, '0');
  const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const store = {
    get(k, f) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : f; } catch (e) { return f; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} },
    del(k) { try { localStorage.removeItem(k); } catch (e) {} }
  };
  const TZ = 'America/Fortaleza';
  const isoLocal = d => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  const D = s => new Date(s + 'T12:00:00-03:00');
  const addDays = (s, n) => isoLocal(new Date(D(s).getTime() + n * 864e5));
  const WD = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'];
  const WDL = ['Domingo', 'Segunda', 'Terça', 'Quarta', 'Quinta', 'Sexta', 'Sábado'];
  const MON = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];
  const ddmm = s => `${s.slice(8, 10)}/${s.slice(5, 7)}`;
  // Campos de tempo: o teclado numérico do celular não tem ":", então os dois-pontos entram sozinhos (3000 vira 30:00, 15900 vira 1:59:00).
  const TIME_INPUTS = new Set(['cPace', 'cGoal', 'gGoal', 'gCur', 'testTime', 'nGoal', 'rfGoal']);
  document.addEventListener('input', e => {
    const el = e.target;
    if (!el || !TIME_INPUTS.has(el.id)) return;
    if (!el.value) { delete el.dataset.typed; return; }
    // Quem digita os dois-pontos (teclado completo) escreve do seu jeito.
    if (e.data && /[:.,h]/.test(e.data)) el.dataset.typed = '1';
    if (el.dataset.typed || /[.,h]/.test(el.value)) return;
    const d = el.value.replace(/\D/g, '').slice(0, 6);
    el.value = d.length <= 2 ? d : d.length <= 4 ? `${d.slice(0, -2)}:${d.slice(-2)}` : `${d.slice(0, -4)}:${d.slice(-4, -2)}:${d.slice(-2)}`;
  }, true);
  // Contagem de uso no Vercel Web Analytics. Cada funcionalidade aparece como uma página /uso/... no painel.
  // Não envia nome, Strava nem dados dos treinos: só o nome da funcionalidade.
  function track(name) {
    try {
      if (!window.va || /^(localhost|127\.)/.test(location.hostname)) return;
      const path = '/uso/' + name;
      window.va('pageview', { route: path, path });
      window.va('event', { name });
    } catch (e) {}
  }


  let plan = null, planSource = '';
  let done = {};
  let runs = [];
  let planMd = null;
  // Dados pessoais além do plano: como foi cada treino, peso, alimentação, ajustes do plano e FC máxima.
  const defaultExtra = () => ({ feel: {}, weights: [], diet: {}, moves: {}, skips: {}, soft: {}, dismiss: {}, hrMax: null });
  let extra = defaultExtra();
  const userKey = k => `pp.local.${k}`;
  let strava = { connected: false, configured: true, athlete: null, checked: false };
  const today = isoLocal(new Date());
  let selected = today;
  let busy = false;

  /* ---------- Regras do Strava: nada do Strava fica guardado por mais de 7 dias ---------- */
  // Política da API do Strava, item 6.2: os dados do Strava só podem ficar no cache por até 7 dias.
  // Por isso tudo que vem do Strava leva a hora em que chegou e sai do aparelho depois de 7 dias
  // (o app busca de novo quando precisa). Para a nuvem e o backup não vai nada do Strava.
  // O que a pessoa marca ou digita (treino feito, esforço, dor, sono, tempos) é dela e fica.
  const STRAVA_TTL = 7 * 864e5;
  // Selo pedido pelo guia de marca do Strava onde aparecem dados vindos de lá.
  const PWR = '<img class="pwr" src="/strava/powered-by-strava.svg" alt="Powered by Strava" width="118" height="12">';
  const STRAVA_FIELDS = ['activityId', 'name', 'analysis', 'auto'];
  const isFresh = at => !!at && Date.now() - at < STRAVA_TTL;
  // sx: o dia tinha análise do Strava que já saiu do aparelho (dá para analisar de novo).
  const stripDay = v => { const o = { ...v }; STRAVA_FIELDS.forEach(k => delete o[k]); if (v.activityId) o.sx = 1; return o; };
  // Cópia de "done" sem nada do Strava (para a nuvem e o backup).
  const doneNoStrava = d => { const o = {}; Object.entries(d || {}).forEach(([k, v]) => { o[k] = v && typeof v === 'object' && k[0] !== '_' ? stripDay(v) : v; }); return o; };
  // Volta para "done" as análises do Strava ainda válidas que estavam neste aparelho.
  function keepLocalStrava(next, prev) {
    Object.entries(prev || {}).forEach(([k, v]) => {
      if (k[0] === '_' || !v || !v.activityId || !isFresh(v.at) || !next[k]) return;
      const o = { ...next[k] }; STRAVA_FIELDS.forEach(f => { if (v[f] !== undefined) o[f] = v[f]; }); delete o.sx;
      next[k] = o;
    });
    return next;
  }
  // Tira do aparelho o que veio do Strava há mais de 7 dias (ou tudo, com all = true, ao desconectar).
  // Devolve true se algo saiu.
  function purgeStrava(all) {
    let changed = false;
    Object.keys(done).forEach(k => {
      const v = done[k];
      if (k[0] !== '_' && v && v.activityId && (all || !isFresh(v.at))) { done[k] = stripDay(v); changed = true; }
    });
    const keepRuns = all ? [] : runs.filter(r => isFresh(r.at));
    if (keepRuns.length !== runs.length) { runs = keepRuns; changed = true; }
    store.set(userKey('runs'), runs);
    if (all) store.del(userKey('synced'));
    const streams = store.get('pp.streams', {}), sNext = {};
    Object.entries(streams).forEach(([id, s]) => { if (!all && s && isFresh(s._at)) sNext[id] = s; });
    store.set('pp.streams', sNext);
    const fix = store.get('pp.polyfix2', {}), fNext = {};
    Object.entries(fix).forEach(([id, v]) => { if (!all && Array.isArray(v) && isFresh(v[1])) fNext[id] = v; });
    store.set('pp.polyfix2', fNext);
    store.del('pp.polyfix'); // formato antigo, sem data
    // Cópias antigas que podem ter dados do Strava.
    const bl = store.get(userKey('beforeLogin'), null);
    if (bl && bl.done) store.set(userKey('beforeLogin'), { ...bl, done: doneNoStrava(bl.done) });
    const legacy = store.get('sub30.done', null);
    if (legacy) store.set('sub30.done', doneNoStrava(legacy));
    return changed;
  }
  // Salva a limpeza sem contar como mudança nova (a nuvem já não tem dados do Strava).
  function purgeAndSave(all) {
    if (!purgeStrava(all)) return false;
    const row = store.get(userKey('state'), null);
    store.set(userKey('state'), { plan_md: planMd, done, extra, updated_at: (row && row.updated_at) || new Date().toISOString() });
    return true;
  }

  // Um resumo curto de cada km para o vídeo: ritmo, FC e terreno comparados com o km anterior.
  function kmAnalysis(s, Z, reps) {
    const total = s.d[s.n - 1], out = [];
    const idx = m => { let i = 0; while (i < s.n - 1 && s.d[i] < m) i++; return i; };
    const segs = [];
    for (let k = 1; (k - 1) * 1000 < total - 300; k++) {
      const i0 = idx((k - 1) * 1000), i1 = k * 1000 <= total ? idx(k * 1000) : s.n - 1;
      const dist = s.d[i1] - s.d[i0], sec = s.t[i1] - s.t[i0];
      if (dist < 300 || sec <= 0) break;
      const hrs = s.hr ? s.hr.slice(i0, i1 + 1).filter(h => h > 0) : [];
      let up = 0, down = 0;
      if (s.alt) for (let i = i0 + 1; i <= i1; i++) { const x = s.alt[i] - s.alt[i - 1]; if (x > 0) up += x; else down -= x; }
      segs.push({ k, i0, i1, dist, pace: sec / (dist / 1000), hr: hrs.length ? Math.round(hrs.reduce((a, b) => a + b, 0) / hrs.length) : 0, up, down, last: k * 1000 > total });
    }
    if (segs.length < 2) return [];
    const full = segs.filter(x => !x.last || x.dist > 800), paces = full.map(x => x.pace);
    const best = Math.min(...paces), worst = Math.max(...paces), avg = paces.reduce((a, b) => a + b, 0) / paces.length;
    const kmh = p => (3600 / p).toFixed(1).replace('.', ',');
    const zt = h => (Z && h ? ` (Z${zoneOf(h, Z) + 1})` : '');
    const step = Math.ceil(segs.length / 12);
    segs.forEach((g, n) => {
      if (n % step && !g.last && n !== segs.length - 1) return;
      const pv = segs[n - 1], parts = [];
      const p = A.fmtPace(g.pace), dp = pv ? Math.round(g.pace - pv.pace) : 0;
      if (!pv) parts.push(`${g.pace > avg + 5 ? 'Começou leve' : g.pace < avg - 5 ? 'Começou forte' : 'Começou no ritmo'}, a ${p}/km (${kmh(g.pace)} km/h)`);
      else if (dp <= -8) parts.push(`Acelerou para ${p}/km (${kmh(g.pace)} km/h), ${-dp} s mais rápido que o km ${pv.k}`);
      else if (dp >= 8) parts.push(`O ritmo caiu para ${p}/km, ${dp} s mais lento que o km ${pv.k}`);
      else parts.push(`Ritmo constante em ${p}/km`);
      if (g.hr) {
        const dh = pv && pv.hr ? g.hr - pv.hr : 0;
        parts.push(!pv ? `FC média ${g.hr}${zt(g.hr)}` : dh >= 5 ? `FC subiu para ${g.hr}${zt(g.hr)}` : dh <= -5 ? `FC baixou para ${g.hr}${zt(g.hr)}` : `FC em ${g.hr}${zt(g.hr)}`);
      }
      if (g.up >= 10 && g.up > g.down * 1.5) parts.push(`subida de ${Math.round(g.up)} m`);
      else if (g.down >= 10 && g.down > g.up * 1.5) parts.push(`descida de ${Math.round(g.down)} m`);
      let txt = parts.join(', ').replace(/^./, c => c.toUpperCase()) + '.';
      const uniq = (v, f) => full.length > 2 && g.pace === v && full.filter(x => Math.abs(x.pace - v) < 3).length === 1 && f;
      const fast = uniq(best, true), slow = uniq(worst, true);
      if (g.last) txt = (g.pace < avg - 3 ? 'Fechou forte! ' : '') + txt;
      out.push({ i: g.i1, km: true, ico: String(g.k), color: '#1a1d23', t: g.last ? `Últimos ${Math.round(g.dist)} m` : `Km ${g.k}${fast ? ' · o mais rápido' : slow ? ' · o mais lento' : ''}`, d: txt });
    });
    // Análise geral para o cartão final
    const half = total / 2, ih = idx(half), sum = [];
    const p1 = (s.t[ih] - s.t[0]) / (half / 1000), p2 = (s.t[s.n - 1] - s.t[ih]) / ((total - half) / 1000), ds = Math.round(p2 - p1);
    if (reps) sum.push(`Treino de ${reps} tiros concluído.`);
    else if (ds <= -5) sum.push(`Split negativo: a segunda metade foi ${-ds} s/km mais rápida. Ótima gestão de ritmo.`);
    else if (ds >= 10) sum.push(`A segunda metade foi ${ds} s/km mais lenta. Comece um pouco mais devagar para chegar inteiro.`);
    else sum.push('Ritmo bem distribuído entre as duas metades.');
    const spread = Math.round(worst - best);
    if (full.length > 2) sum.push(spread <= 12 ? `Kms muito regulares, variação de só ${spread} s.` : `Melhor km: ${A.fmtPace(best)}/km; o mais lento: ${A.fmtPace(worst)}/km.`);
    const hrA = segs.filter(x => x.hr), h1 = hrA.slice(0, Math.ceil(hrA.length / 2)), h2 = hrA.slice(Math.ceil(hrA.length / 2));
    const av = a => a.reduce((x, y) => x + y.hr, 0) / a.length;
    if (h1.length && h2.length) { const dh = Math.round(av(h2) - av(h1)); sum.push(dh >= 8 ? `A FC subiu ${dh} bpm do início ao fim: sinal de cansaço acumulado.` : dh <= 2 ? 'FC controlada até o fim.' : `A FC subiu ${dh} bpm ao longo da corrida, dentro do esperado.`); }
    out.summary = sum.join(' ');
    return out;
  }

  /* ---------- Plano ---------- */
  function applyPlanMd(md, source) {
    planMd = md || null;
    plan = null;
    if (md) { try { const p = P.parse(md); if (p.days.length) { plan = p; planSource = source || 'salvo'; } } catch (e) {} }
    if (plan) { plan.gymOrig = { ...plan.gym }; plan.base = plan.days.map(d => ({ ...d })); plan.weeks.forEach(w => { w.dates = w.days.map(x => x.date); }); applyAdjust(); }
  }

  /* ---------- Ajustes do plano (treino remarcado, pulado ou aliviado) ---------- */
  // Atividades que não são corrida: natação, bike, mobilidade e outra escolhida pela pessoa.
  const CROSS_T = ['swim', 'bike', 'mobility', 'cross', 'hyrox', 'crossfit', 'brick', 'gym', 'event'];
  const isCross = t => CROSS_T.includes(t);
  const isRunType = t => !isCross(t) && t !== 'rest';
  // Plano híbrido (várias modalidades): a prova principal pode não ser de corrida.
  const hybridPlan = () => !!(plan && plan.sports && plan.sports.length);
  const runEventPlan = () => !plan || !plan.event || plan.event === 'run';
  const SPORT_LABEL = { run: 'Corrida', swim: 'Natação', bike: 'Bike', gym: 'Musculação', hyrox: 'Hyrox', crossfit: 'Crossfit', tri: 'Triatlo', mobility: 'Mobilidade', other: 'Outra' };
  const EVENT_LABEL = { run: 'Prova de corrida', swim: 'Prova de natação', bike: 'Prova de bike', hyrox: 'Prova de Hyrox', crossfit: 'Competição de Crossfit', tri: 'Prova de triatlo', goal: 'Dia da meta' };
  const eventLabel = () => EVENT_LABEL[plan && plan.event] || 'Prova';
  const eventGoal = () => { const s = plan && plan.sports && plan.sports.find(x => x.event); return s ? s.goal : ''; };
  const isTrainDay = x => !!x && (x.type !== 'rest' || !!x.gym || !!x.second);
  // Treino forte: intervalado, limiar, teste ou o longo do fim de semana.
  const isHard = d => !!d && (['interval', 'threshold', 'test'].includes(d.type) || (d.type === 'easy' && d.key && [0, 6].includes(D(d.date).getDay())));
  function applyAdjust() {
    if (!plan) return;
    const base = {}; plan.base.forEach(d => { base[d.date] = d; });
    const movedTo = {}; Object.entries(extra.moves).forEach(([to, from]) => { movedTo[from] = to; });
    const fmtD = dt => `${WD[D(dt).getDay()]} ${ddmm(dt)}`;
    plan.days = plan.base.map(d0 => {
      let d = { ...d0 };
      const from = extra.moves[d.date];
      if (from && base[from]) {
        const f = base[from];
        d = { ...d, type: f.type, title: f.title, rua: f.rua, esteira: f.esteira, targetPace: f.targetPace, key: f.key, movedFrom: from };
      } else if (movedTo[d.date]) {
        d = { ...d, type: 'rest', title: 'Treino remarcado', rua: `Este treino foi passado para ${fmtD(movedTo[d.date])}.`, esteira: '', targetPace: null, key: false, movedTo: movedTo[d.date] };
      } else if (extra.skips[d.date]) {
        d = { ...d, type: 'rest', title: 'Treino pulado', rua: 'Treino pulado para não acumular cansaço. Siga a semana normalmente.', esteira: '', targetPace: null, key: false, skipped: true };
      }
      if (extra.soft[d.date] && isRunType(d.type) && d.type !== 'race') {
        d = { ...d, type: 'easy', title: 'Leve (aliviado)', rua: "30–40' leve pela FC (até ~145)", esteira: '', targetPace: null, key: false, softened: d.title };
      }
      return applyTestPaces(d, d0);
    });
    plan.days = applyActs(plan.days);
    const by = {}; plan.days.forEach(d => { by[d.date] = d; });
    plan.weeks.forEach(w => { w.days = w.dates.map(dt => by[dt]).filter(Boolean); });
  }
  /* ---------- Atividades além da corrida no plano atual ---------- */
  // extra.acts = { gym, cross: ['swim'|'bike'|'mobility'], other } muda os dias de hoje em diante, sem mexer nas corridas.
  const ACT_KEYS = ['swim', 'bike', 'mobility'];
  function planActs() {
    if (extra.acts) return extra.acts;
    const types = new Set(plan.base.map(d => d.type));
    const otherDay = plan.base.find(d => d.type === 'cross');
    return { gym: plan.base.some(d => d.gym), cross: ACT_KEYS.filter(k => types.has(k)), other: otherDay ? otherDay.title.split(/\s+leve|,/)[0] : '' };
  }
  let gymLib = null;
  function applyActs(days) {
    const a = extra.acts; if (!a) return days;
    const G = window.PlanGenerator, T = (G && G.CROSS_TEXT) || {};
    if (a.gym && !Object.keys(plan.gym).length && G && G.GYM_MD) { gymLib = gymLib || P.parse(G.GYM_MD).gym; plan.gym = { ...gymLib }; }
    const list = (a.cross || []).filter(k => T[k]).map(k => ({ k, ...T[k] }));
    if (a.other) list.push({ k: 'cross', ico: '🔸', leve: `${a.other} leve, 30 min`, moderada: `${a.other} leve a moderado, 30–45 min` });
    const race = raceISO(), out = days.map(d => ({ ...d }));
    const by = {}; out.forEach(d => { by[d.date] = d; });
    plan.weeks.forEach((w, wi) => {
      const ds = w.dates.map(dt => by[dt]).filter(d => d && d.date >= today && d.date < race && !d.movedTo && !d.skipped);
      const near = d => (D(race) - D(d.date)) / 864e5 <= 3;
      // Dias livres: os que já eram de outra atividade e, se faltar, dias de semana de descanso. Fim de semana fica livre.
      const cross = ds.filter(d => isCross(d.type));
      const restWk = ds.filter(d => d.type === 'rest' && !d.gymOnly && [1, 2, 3, 4, 5].includes(D(d.date).getDay()));
      const slots = cross.concat(list.length ? restWk : []).filter(d => !near(d)).slice(0, Math.max(2, cross.length));
      const light = /leve|teste|polimento|retomada|prova/i.test(w.title || '');
      cross.filter(d => !slots.includes(d) || !list.length).forEach(d => Object.assign(d, { type: 'rest', title: 'Descanso', rua: 'Descanso', key: false }));
      if (list.length) slots.forEach((d, i) => {
        const c = list[(i + (list.length > slots.length ? wi * slots.length : 0)) % list.length];
        const txt = near(d) || light ? c.leve : c.moderada;
        Object.assign(d, { type: c.k, title: txt.charAt(0).toUpperCase() + txt.slice(1), rua: `${c.ico} ${txt}`, esteira: '', targetPace: null, key: false });
      });
      // Musculação: tira, ou põe de segunda a sexta (A no intervalado, C no limiar, B/D/E nos outros).
      const weekdays = ds.filter(d => [1, 2, 3, 4, 5].includes(D(d.date).getDay()));
      if (!a.gym) ds.forEach(d => { d.gym = null; d.gymText = ''; });
      else if (!weekdays.some(d => d.gym)) {
        const others = ['B', 'D', 'E']; let oi = 0;
        weekdays.forEach(d => { if (near(d)) return; const L = d.type === 'interval' ? 'A' : d.type === 'threshold' ? 'C' : others[oi++] || 'E'; d.gym = L; d.gymText = L; });
      }
    });
    return out;
  }
  /* ---------- Modalidades e metas (plano híbrido) ---------- */
  // Em que modalidade conta cada tipo de sessão do plano.
  const SPORT_OF = { swim: 'swim', bike: 'bike', hyrox: 'hyrox', crossfit: 'crossfit', mobility: 'mobility', cross: 'other', gym: 'gym', brick: 'brick' };
  const sportOfType = t => SPORT_OF[t] || (isRunType(t) ? 'run' : null);
  // Sessões de cada modalidade numa semana: quantas há e quantas já foram feitas (o dia marcado como feito conta para todas).
  function sportTally(w) {
    const t = {};
    const add = (k, dt) => { if (!k) return; t[k] = t[k] || { n: 0, done: 0 }; t[k].n++; if (done[dt]) t[k].done++; };
    w.days.forEach(x => {
      if (x.type === 'event') add(plan.event, x.date);
      else if (x.type !== 'rest' || x.gym) { if (x.type !== 'rest') add(sportOfType(x.type), x.date); }
      if (x.gym && x.type !== 'gym') add('gym', x.date);
      (x.seconds || []).forEach(y => add(sportOfType(y.type), x.date));
    });
    const tri = ['swim', 'bike', 'run', 'brick'].reduce((a, k) => t[k] ? { n: a.n + t[k].n, done: a.done + t[k].done } : a, { n: 0, done: 0 });
    if (tri.n) t.tri = tri;
    return t;
  }
  function sportsHtml(compact) {
    const cur = dayOf(today) || dayOf(selected);
    const w = cur ? plan.weeks.find(x => x.n === cur.week) : (today < firstDay() ? plan.weeks[0] : null);
    const tally = w ? sportTally(w) : {};
    const rows = plan.sports.map(sp => {
      const t = tally[sp.k] || { n: 0, done: 0 };
      const ico = ICON[sp.k === 'run' ? 'run' : sp.k] || ICON.cross;
      const cls = sp.k === 'run' ? 'run' : sp.k === 'gym' ? 'gym' : 'swim';
      return `<div class="sp-row"><span class="ico ${cls}">${ico}</span><span class="sp-txt"><span class="t">${esc(sp.label)}${sp.focus ? ' <span class="chip key sm">Foco</span>' : ''}${sp.event ? ' <span class="chip sm">prova</span>' : ''}</span>` +
        `<span class="s">${sp.goal ? 'Meta: ' + esc(sp.goal) : 'Sem meta: treinos leves em volta do foco'}${sp.days && sp.days.length ? ' · ' + sp.days.map(d => WD[(d + 1) % 7]).join(', ') : ''}</span></span>` +
        (w ? `<span class="sp-n"><b>${t.done}/${t.n}</b><small>${t.n === 1 ? 'treino' : 'treinos'}</small></span>` : '') + `</div>`;
    }).join('');
    return `<div class="card-head"><div><span class="eyebrow">${w ? `Semana ${w.n}` : 'Ciclo'} · ${esc(eventLabel())} em ${ddmm(raceISO())}</span><h3>Modalidades e metas</h3></div></div>` +
      `<div class="sports">${rows}</div>` +
      (compact ? '<a class="linkbtn" href="#plano" data-goto="sportsCard">Ver a semana no Plano ›</a>' : '<button class="linkbtn" type="button" data-sports-edit>Mudar modalidades, foco ou metas ›</button>');
  }
  function renderSports() {
    const on = hybridPlan();
    ['sportsCard', 'sportsHome'].forEach(id => {
      const box = $(id); if (!box) return;
      box.hidden = !on; if (!on) { box.innerHTML = ''; return; }
      box.innerHTML = sportsHtml(id === 'sportsHome');
      bindGoto(box);
      box.querySelectorAll('[data-sports-edit]').forEach(b => b.onclick = () => { fillGenFromPlan(); location.hash = 'ajustes'; openGen(true); });
    });
  }

  function renderActs() {
    const box = $('actsCard'); if (!box) return;
    if (!plan || hybridPlan()) { box.hidden = true; return; }
    const a = planActs();
    const ck = (id, on, label, k) => `<label for="${id}"><input id="${id}" type="checkbox"${k ? ` data-act="${k}"` : ''}${on ? ' checked' : ''}> ${label}</label>`;
    box.hidden = false;
    box.innerHTML = `<details class="acts"${extra.acts ? ' open' : ''}><summary><span><b>Atividades além da corrida</b><small class="muted">${esc([a.gym ? 'Musculação' : '', ...a.cross.map(k => TYPE_LABEL[k]), a.other].filter(Boolean).join(', ') || 'Só corrida')}</small></span></summary>` +
      `<div class="checks">${ck('aGym', a.gym, 'Musculação')}${ck('aSwim', a.cross.includes('swim'), 'Natação', 'swim')}${ck('aBike', a.cross.includes('bike'), 'Bike', 'bike')}${ck('aMob', a.cross.includes('mobility'), 'Mobilidade', 'mobility')}</div>` +
      `<input id="aOther" type="text" maxlength="40" placeholder="Outra: funcional, pilates, remo…" value="${esc(a.other || '')}" aria-label="Outra atividade">` +
      `<small class="muted">Vale de hoje em diante. As corridas não mudam: as outras atividades vão para os dias sem corrida e a musculação de segunda a sexta.</small>` +
      `<div class="row-actions"><button class="btn" id="aSave" type="button">Aplicar ao plano</button>${extra.acts ? '<button class="btn ghost" id="aReset" type="button">Voltar ao original</button>' : ''}</div></details>`;
    $('aSave').onclick = () => {
      extra.acts = { gym: $('aGym').checked, cross: [...box.querySelectorAll('[data-act]:checked')].map(b => b.dataset.act), other: $('aOther').value.trim() };
      refreshAdjust(); showToast('Plano atualizado.');
    };
    const r = $('aReset'); if (r) r.onclick = () => { extra.acts = null; plan.gym = plan.gymOrig || plan.gym; refreshAdjust(); showToast('Atividades do plano original.'); };
  }

  function refreshAdjust() { applyAdjust(); persist(); renderAll(); }
  function setPlanMd(md, source) {
    applyPlanMd(md, source);
    planWeek = null; selected = today; if (plan) clampSelected();
    persist(); renderAll();
  }
  async function examplePlanMd() { const r = await fetch('/plano.md', { cache: 'no-cache' }); return r.text(); }

  /* ---------- Dados (salvos neste aparelho) ---------- */
  let saveTimer = null;
  function persist() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveNow, 600);
  }
  // at: horário da versão. Só vem preenchido quando os dados chegam da conta (aí não é uma mudança nova).
  function saveNow(at) {
    store.set(userKey('state'), { plan_md: planMd, done, extra, updated_at: at || new Date().toISOString() });
    if (!at) acctChanged();
    pushLater();
  }
  // Salva na hora ao fechar ou trocar de app, para não perder a última mudança.
  const flushSave = () => { if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; saveNow(); } if (acctTimer) { clearTimeout(acctTimer); acctTimer = null; acctPush(true); } };
  window.addEventListener('pagehide', flushSave);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushSave(); });
  function loadState() {
    let row = store.get(userKey('state'), null);
    if (!row) { // versão antiga do site
      const legacyPlan = store.get('sub30.planmd', null), legacyDone = store.get('sub30.done', null);
      if (legacyPlan || legacyDone) row = { plan_md: legacyPlan, done: legacyDone || {} };
    }
    done = (row && row.done) || {};
    extra = { ...defaultExtra(), ...((row && row.extra) || {}) };
    applyPlanMd(row && row.plan_md, 'salvo');
    runs = store.get(userKey('runs'), []);
    // Corridas guardadas antes da regra dos 7 dias não têm data de chegada: valem a da última sincronização.
    const syncedAt = store.get(userKey('synced'), null);
    runs.forEach(r => { if (!r.at) r.at = syncedAt || 0; });
    // Primeira visita: mostra as boas-vindas em vez do plano de exemplo.
    if (!row) { extra.fresh = true; saveNow(); }
    purgeAndSave(false);
  }

  /* ---------- Conta (login com Google): guarda os dados na nuvem ---------- */
  // pp.local.sync = { sub: conta ligada a este aparelho, at: versão da nuvem que este aparelho tem, dirty: há mudança para enviar }
  let acct = { checked: false, configured: null, user: null, busy: false, error: null };
  let acctTimer = null;
  const syncMeta = () => store.get(userKey('sync'), {}) || {};
  const setSyncMeta = m => store.set(userKey('sync'), m);
  const localRow = () => store.get(userKey('state'), null);
  const hasLocalData = row => !!(row && (row.plan_md || Object.keys(row.done || {}).length || (row.extra && ((row.extra.races || []).length || Object.keys(row.extra.weights || {}).length))));
  function acctPayload() {
    const row = localRow() || { plan_md: planMd, done, extra, updated_at: new Date().toISOString() };
    // Nada do Strava vai para a nuvem (regra dos 7 dias): só o plano e o que a pessoa marcou ou digitou.
    const data = { app: 'pacepro', v: 3, plan_md: row.plan_md, done: doneNoStrava(row.done), extra: row.extra };
    return { data, updated_at: row.updated_at };
  }
  async function acctApi(path, opts) {
    const r = await fetch(path, { credentials: 'same-origin', ...(opts || {}) });
    let j = null; try { j = await r.json(); } catch (e) {}
    if (!r.ok) throw Object.assign(new Error((j && j.error) || 'Falha ao falar com a conta.'), { status: r.status, body: j });
    return j;
  }
  function acctChanged() {
    if (!acct.user) return;
    const m = syncMeta(); if (m.sub !== acct.user.sub) return;
    if (!m.dirty) setSyncMeta({ ...m, dirty: true });
    clearTimeout(acctTimer); acctTimer = setTimeout(() => { acctTimer = null; acctPush(); }, 2000);
  }
  // Envia os dados deste aparelho. Ao fechar o app, usa keepalive (só cabe se for pequeno; senão vai na próxima abertura).
  async function acctPush(closing) {
    if (!acct.user) return;
    const m = syncMeta(); if (m.sub !== acct.user.sub) return;
    const p = acctPayload(), body = JSON.stringify(p);
    if (closing && body.length > 60000) return;
    try {
      const j = await acctApi('/api/account', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body, keepalive: !!closing });
      const now = syncMeta(); const row = localRow();
      // Só limpa a marca se nada mudou enquanto enviava.
      setSyncMeta({ ...now, sub: acct.user.sub, at: j.updated_at, dirty: !!(row && row.updated_at !== p.updated_at) });
      acct.error = null;
    } catch (e) {
      if (e.status === 409) { try { await acctPull(); acct.error = null; } catch (er) { acct.error = er.message; } if (!closing) renderAcct(); return; }
      if (e.status === 401) { acct.user = null; }
      acct.error = e.message;
    }
    if (!closing) renderAcct();
  }
  // Traz os dados da conta e troca os deste aparelho.
  async function acctPull() {
    const j = await acctApi('/api/account?full=1');
    if (!j.user) { acct.user = null; return false; }
    if (!j.data) return false;
    const d = j.data;
    done = keepLocalStrava(doneNoStrava(d.done), done); extra = { ...defaultExtra(), ...(d.extra || {}) }; extra.fresh = false;
    applyPlanMd(d.plan_md || null, 'salvo');
    planWeek = null; if (plan) clampSelected();
    clearTimeout(saveTimer); saveTimer = null;
    saveNow(j.updated_at);
    setSyncMeta({ sub: j.user.sub, at: j.updated_at, dirty: false });
    renderAll();
    return true;
  }
  // Confere a conta e sincroniza nos dois sentidos. A versão mais nova ganha.
  async function acctSync(manual) {
    if (!acct.user || acct.busy) return;
    acct.busy = true; renderAcct();
    try {
      const j = await acctApi('/api/account');
      if (!j.user) { acct.user = null; return; }
      const m = syncMeta(), row = localRow(), server = j.updated_at;
      if (m.sub !== j.user.sub) {
        // Primeira vez desta conta neste aparelho.
        const local = hasLocalData(row) ? row.updated_at : null;
        if (!server) { setSyncMeta({ sub: j.user.sub, at: null, dirty: true }); await acctPush(); showToast('Conta ligada. Seus dados agora ficam guardados na nuvem.'); }
        else if (local && local > server) { setSyncMeta({ sub: j.user.sub, at: server, dirty: true }); await acctPush(); showToast('Conta ligada. Os dados deste aparelho (mais novos) foram para a nuvem.'); }
        else {
          if (local) store.set(userKey('beforeLogin'), { ...row, done: doneNoStrava(row.done) }); // guarda a versão deste aparelho, por segurança
          await acctPull(); showToast('Dados da sua conta carregados.');
        }
      } else if (server && server !== m.at && !(m.dirty && row && row.updated_at > server)) {
        await acctPull(); if (manual) showToast('Dados atualizados com a nuvem.');
      } else if (m.dirty || !server) {
        await acctPush(); if (manual && !acct.error) showToast('Dados salvos na nuvem.');
      } else if (manual) showToast('Tudo sincronizado.');
      acct.error = null;
    } catch (e) {
      if (e.status === 401) acct.user = null;
      acct.error = e.message; if (manual) showToast(e.message, true);
    } finally { acct.busy = false; renderAcct(); }
  }
  async function checkAccount() {
    try { const j = await acctApi('/api/account'); acct = { ...acct, checked: true, configured: j.configured, user: j.user }; }
    catch (e) { acct = { ...acct, checked: true, configured: null, user: null, error: e.message }; }
  }
  // Nome e foto de quem está logado, no topo de todas as abas.
  function renderMe() {
    const u = acct.user, el = $('meChip'); if (!el) return;
    el.hidden = !u; if (!u) return;
    const name = (u.name || u.email || '').trim(), first = name.split(/[\s@]/)[0];
    $('meName').textContent = first;
    el.setAttribute('aria-label', `Sua conta: ${name}`); el.title = name;
    const ini = esc(name.split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0]).join('').toUpperCase() || '?');
    const pic = $('mePic');
    if (/^https:\/\//.test(u.pic || '')) {
      if (!pic.querySelector('img') || pic.dataset.src !== u.pic) {
        pic.dataset.src = u.pic;
        pic.innerHTML = `<img src="${esc(u.pic)}" alt="" referrerpolicy="no-referrer">`;
        pic.querySelector('img').onerror = () => { pic.textContent = ini; };
      }
    } else { pic.dataset.src = ''; pic.innerHTML = ini; }
  }
  function renderAcct() {
    renderMe();
    try { renderHeader(); } catch (e) {} // saudação com o nome no topo
    const chip = $('acctChip'); if (!chip) return;
    const u = acct.user, m = syncMeta();
    const w = $('wAcct'); if (w) w.hidden = !!u || acct.configured !== true;
    if (!acct.checked) { chip.textContent = 'verificando'; chip.className = 'chip'; }
    else if (u && acct.busy) { chip.textContent = 'sincronizando'; chip.className = 'chip'; }
    else if (u && acct.error) { chip.textContent = 'sem sincronizar'; chip.className = 'chip warn'; }
    else if (u) { chip.textContent = 'na nuvem'; chip.className = 'chip good'; }
    else { chip.textContent = 'sem conta'; chip.className = 'chip'; }
    const when = m.at ? new Date(m.at).toLocaleString('pt-BR', { timeZone: TZ, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : null;
    const t = $('acctText');
    if (u) {
      const pic = /^https:\/\//.test(u.pic || '') ? `<img class="acct-pic" src="${esc(u.pic)}" alt="" referrerpolicy="no-referrer">` : '';
      t.innerHTML = `${pic}<b>${esc(u.name || u.email)}</b>${u.name && u.email ? ' · ' + esc(u.email) : ''}<br>` +
        (acct.error ? esc(acct.error) + ' Os dados continuam salvos neste aparelho.' : `Seus dados ficam guardados na nuvem e aparecem em qualquer aparelho em que você entrar.${when ? ' Última versão salva em ' + when + '.' : ''}`);
    } else {
      t.textContent = acct.configured === false ? 'O login com Google ainda não foi configurado neste site (faltam as chaves do Google e o banco de dados no Vercel).'
        : 'Entre com o Google para guardar seus dados na nuvem e usar o PacePro em outro aparelho. Sem senha nova.';
    }
    $('acctIn').hidden = !!u || acct.configured === false;
    $('acctSync').hidden = !u; $('acctSync').disabled = acct.busy;
    $('acctOut').hidden = !u;
    $('acctDel').hidden = !u || !$('acctDelAsk').hidden;
    if (!u) $('acctDelAsk').hidden = true;
    const bk = $('bkText'); if (bk) bk.textContent = u ? 'Seus dados estão neste aparelho e na sua conta. Se quiser, baixe também um backup em arquivo.' : 'Tudo fica salvo neste aparelho. Entre com o Google em Sua conta para guardar na nuvem, ou baixe um backup.';
  }
  document.querySelectorAll('[data-google-login]').forEach(b => b.onclick = () => { track('conta-clique-entrar'); flushSave(); location.href = '/api/auth/google'; });
  $('acctSync').onclick = () => acctSync(true);
  $('acctOut').onclick = async () => {
    flushSave();
    if (syncMeta().dirty) await acctPush();
    try { await acctApi('/api/account?a=logout', { method: 'POST' }); } catch (e) {}
    acct.user = null; acct.error = null; setSyncMeta({}); renderAcct(); showToast('Você saiu da conta. Os dados continuam neste aparelho.');
  };
  $('acctDel').onclick = () => { $('acctDel').hidden = true; $('acctDelAsk').hidden = false; };
  $('acctDelNo').onclick = () => { $('acctDelAsk').hidden = true; renderAcct(); };
  $('acctDelYes').onclick = async () => {
    try { await acctApi('/api/account', { method: 'DELETE' }); acct.user = null; setSyncMeta({}); $('acctDelAsk').hidden = true; renderAcct(); showToast('Dados da conta apagados. Os deste aparelho continuam aqui.'); }
    catch (e) { showToast(e.message, true); }
  };
  // Ao voltar para o app, traz o que mudou em outro aparelho.
  let lastAcct = 0;
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && acct.user && Date.now() - lastAcct > 60 * 1000) { lastAcct = Date.now(); acctSync(); } });

  function showToast(text, bad) {
    let el = $('toast'); if (!el) { el = document.createElement('div'); el.id = 'toast'; el.className = 'toast'; document.body.appendChild(el); }
    el.textContent = text; el.classList.toggle('bad', !!bad); el.hidden = false;
    clearTimeout(el._t); el._t = setTimeout(() => { el.hidden = true; }, 3500);
  }

  const dayOf = date => plan.days.find(d => d.date === date) || null;
  const raceISO = () => plan ? (plan.race || plan.days[plan.days.length - 1].date) : addDays(today, 60);
  const goalSec = () => (plan && plan.goalSec) || 1800;
  const distKm = () => (plan && plan.distanceKm) || 5;
  const firstDay = () => plan ? plan.days[0].date : today;
  const lastDay = () => { if (!plan) return today; const l = plan.days[plan.days.length - 1].date, r = addDays(raceISO(), 7); let x = l > r ? l : r; if (today > x) x = today; return x; };
  // Antes do início do plano, o app abre em hoje e mostra quanto falta.
  const minDay = () => (today < firstDay() ? today : firstDay());
  function clampSelected() {
    if (selected < minDay()) selected = minDay();
    if (selected > lastDay()) selected = lastDay();
  }

  /* ---------- Estimativa ---------- */
  function allRuns() {
    const byId = {};
    runs.forEach(r => { byId[r.id] = r; });
    return Object.values(byId).sort((a, b) => a.date.localeCompare(b.date));
  }
  function analyses() {
    const list = Object.entries(done).filter(([, v]) => v && v.analysis && v.analysis.estimateSec).map(([date, v]) => ({ date, estimateSec: v.analysis.estimateSec, basis: v.analysis.estimateBasis }));
    if (done._base && done._base.sec) list.push({ date: done._base.date, estimateSec: done._base.sec, basis: 'tempo informado' });
    return list;
  }
  const estimateAt = date => A.estimate(date, allRuns(), analyses(), distKm());

  /* ---------- Strava ---------- */
  async function api(path, opts) {
    const r = await fetch(path, { credentials: 'same-origin', ...(opts || {}) });
    let j = null; try { j = await r.json(); } catch (e) {}
    if (!r.ok) throw Object.assign(new Error((j && j.error) || 'Falha ao falar com o Strava.'), { status: r.status });
    return j;
  }
  async function checkStrava() {
    try {
      const s = await api('/api/strava/status'); strava = { ...s, checked: true };
      // Sem conexão (a pessoa desconectou, aqui ou no próprio Strava): apaga o que veio do Strava.
      if (!s.connected) purgeAndSave(true);
    }
    catch (e) { strava = { connected: false, configured: false, athlete: null, checked: true, error: e.message }; }
  }
  // Busca as corridas dos últimos 90 dias (uma consulta ao Strava) e troca as guardadas.
  // Com o webhook do Strava ligado, só busca quando há atividade nova, mudada ou apagada, ou para
  // renovar o cache antes dos 7 dias. Sem webhook, no máximo a cada 15 minutos. force: sempre busca.
  async function syncRuns(force) {
    if (!strava.connected) return;
    const last = store.get(userKey('synced'), 0) || 0, hook = strava.hook || {}, age = Date.now() - last;
    const need = force || !last || age > 6 * 864e5 || (hook.on ? (hook.t || 0) > last : age > 15 * 60 * 1000);
    if (!need) return;
    const fromDay = addDays(today, -90), at = Date.now();
    // Sem "after": o Strava devolve das mais novas para as mais antigas (com "after", começaria pelas antigas).
    const j = await api('/api/strava/activities');
    const pf = polyFix();
    runs = j.list.filter(a => a.start.slice(0, 10) >= fromDay).map(a => ({ id: 's' + a.id, stravaId: a.id, date: a.start.slice(0, 10), name: a.name, km: a.distance / 1000, sec: a.moving_time, hr: a.average_heartrate ? Math.round(a.average_heartrate) : null, poly: a.poly || pf[a.id] || null, trainer: !!a.trainer, at }));
    // O que foi apagado no Strava (ou deixou de ser corrida) sai daqui também (item 6.3 da política).
    const ids = new Set(runs.map(r => String(r.stravaId))), from = j.from && j.from > fromDay ? j.from : fromDay;
    let gone = false;
    Object.keys(done).forEach(k => { const v = done[k]; if (k[0] !== '_' && v && v.activityId && k >= from && !ids.has(String(v.activityId))) { done[k] = stripDay(v); gone = true; } });
    const streams = store.get('pp.streams', {}), sNext = {};
    Object.entries(streams).forEach(([id, s]) => { if (ids.has(id)) sNext[id] = s; });
    store.set('pp.streams', sNext); Object.keys(streamMem).forEach(id => { if (!ids.has(id)) delete streamMem[id]; });
    const fNext = {}; Object.entries(store.get('pp.polyfix2', {})).forEach(([id, v]) => { if (ids.has(id)) fNext[id] = v; });
    store.set('pp.polyfix2', fNext);
    if (gone) purgeAndSave(false) || saveNow((store.get(userKey('state'), {}) || {}).updated_at);
    store.set(userKey('runs'), runs);
    store.set(userKey('synced'), at);
  }

  /* ---------- Topo e navegação ---------- */
  const VIEW_TITLE = { hoje: 'Início', plano: 'Plano', progresso: 'Progresso', provas: 'Provas', ajustes: 'Ajustes' };
  let view = 'hoje';
  const mondayOf = s => addDays(s, -((D(s).getDay() + 6) % 7));
  function renderHeader() {
    const d = D(selected);
    let title = VIEW_TITLE[view], sub = '';
    if (view === 'hoje' && plan) {
      const first = acct.user ? String(acct.user.name || '').trim().split(/\s+/)[0] : '';
      title = selected === today ? (first ? `Olá, ${first}` : 'Olá!') : selected === addDays(today, 1) ? 'Amanhã' : selected === addDays(today, -1) ? 'Ontem' : WDL[d.getDay()];
      const day = dayAt(selected);
      sub = `${WDL[d.getDay()]}, ${d.getDate()} de ${MON[d.getMonth()]}${day && day.week ? ` · semana ${day.week} de ${plan.weeks.length}` : day && day.recovery ? ` · recuperação, dia ${day.recovery} de 7` : ''}`;
    } else if (view === 'plano' && plan) sub = `${planSource === 'exemplo' ? 'Plano de exemplo · ' : ''}Para ${planRaceLabel()} em ${ddmm(raceISO())} · ${plan.weeks.length} semanas`;
    else if (view === 'progresso' && plan) { const n = Math.max(0, Math.ceil((new Date(raceISO() + 'T05:30:00-03:00') - Date.now()) / 864e5)); sub = n ? `${n} dias para a prova` : 'Dia de prova'; }
    else if (view === 'provas') { const n = allRaces().filter(r => r.date >= today).length; sub = n ? `${n} prova${n > 1 ? 's' : ''} pela frente` : 'Seu calendário de provas'; }
    else if (view === 'ajustes') sub = strava.connected ? 'Strava conectado' : 'Conta, Strava, plano e preferências';
    $('pageTitle').textContent = title;
    $('pageSub').textContent = sub;
    const inRange = today >= minDay() && today <= lastDay();
    $('goToday').hidden = !(view === 'hoje' && plan && selected !== today && inRange);
    $('syncDot').className = 'sdot' + (strava.connected ? ' on' : '');
    $('syncBtn').setAttribute('aria-label', strava.connected ? 'Sincronizar com o Strava' : 'Conectar o Strava');
    renderWeekStrip();
  }
  function renderWeekStrip() {
    const strip = $('weekStrip');
    strip.hidden = !(view === 'hoje' && plan);
    if (strip.hidden) return;
    const mon = mondayOf(selected);
    const LET = ['D', 'S', 'T', 'Q', 'Q', 'S', 'S'];
    let html = '';
    for (let i = 0; i < 7; i++) {
      const dt = addDays(mon, i), x = dayAt(dt), off = dt < minDay() || dt > lastDay();
      const kind = !x ? 'none' : x.type === 'gym' ? 'gym' : x.type === 'event' ? 'race' : isCross(x.type) ? 'swim' : x.type === 'rest' ? (x.gym ? 'gym' : 'rest') : x.type === 'race' ? 'race' : 'run';
      const mark = done[dt] ? '<i class="mk done"></i>' : `<i class="mk ${kind}${x && x.key && kind === 'run' ? ' key' : ''}"></i>`;
      html += `<button type="button" role="tab" class="wd${dt === today ? ' today' : ''}" data-d="${dt}" aria-selected="${dt === selected}"${off ? ' disabled' : ''} aria-label="${WDL[D(dt).getDay()]} ${ddmm(dt)}${x ? ', ' + esc(x.title) : ''}${done[dt] ? ', feito' : ''}"><span class="wl">${LET[D(dt).getDay()]}</span><span class="wn">${D(dt).getDate()}</span>${mark}</button>`;
    }
    $('weekDaysStrip').innerHTML = html;
    $('weekDaysStrip').querySelectorAll('.wd').forEach(b => b.onclick = () => { selected = b.dataset.d; renderAll(); });
    $('prevWeek').disabled = mon <= minDay();
    $('nextWeek').disabled = addDays(mon, 6) >= lastDay();
  }
  function goDay(n) {
    const t = addDays(selected, n);
    selected = t < minDay() ? minDay() : t > lastDay() ? lastDay() : t;
    renderAll();
  }

  function renderSummary() {
    const race = new Date(raceISO() + 'T05:30:00-03:00');
    const ms = race - Date.now();
    const days = Math.max(0, Math.ceil(ms / 864e5));
    $('sDays').textContent = today > raceISO() ? 'Concluído' : ms <= 0 || raceISO() === today ? 'É hoje!' : days === 1 ? '1 dia' : `${days} dias`;
    const day = dayOf(selected);
    const wk = day ? plan.weeks.find(w => w.n === day.week) : null;
    const keyDays = wk ? wk.days.filter(x => hybridPlan() ? isTrainDay(x) : isRunType(x.type)) : [];
    const nDone = keyDays.filter(x => done[x.date]).length;
    $('sWeek').textContent = keyDays.length ? `${nDone}/${keyDays.length}` : '–';
    const est = estimateAt(today);
    const proj = est && runEventPlan() ? A.project(est.sec, today, raceISO()) : null;
    $('sProj').textContent = proj ? A.fmtTime(proj) : '–';

    // Ciclo: uma faixa por semana, com a semana atual preenchida até hoje
    const nW = plan.weeks.length, cur = dayOf(today) ? dayOf(today).week : (today < firstDay() ? 0 : nW);
    $('sCycle').innerHTML = plan.weeks.map((w, i) => {
      const a0 = w.dates[0], a1 = w.dates[w.dates.length - 1];
      const f = today > a1 ? 1 : today < a0 ? 0 : (D(today) - D(a0) + 864e5) / (D(a1) - D(a0) + 864e5);
      return `<span class="${w.n === cur ? 'now' : ''}"><i style="width:${(100 * f).toFixed(0)}%"></i></span>`;
    }).join('');
    $('sCycleSub').textContent = today < firstDay() ? `começa em ${ddmm(firstDay())} · prova em ${ddmm(raceISO())}` : `semana ${Math.min(cur, nW)} de ${nW} · prova em ${ddmm(raceISO())}`;

    // Treinos da semana: uma pílula por corrida
    $('sPills').innerHTML = keyDays.map(x => {
      const st = done[x.date] ? 'done' : x.date < today ? 'miss' : x.date === today ? 'today' : '';
      return `<span class="wp ${st}" title="${esc(x.title)}"><b>${WD[D(x.date).getDay()]}</b>${st === 'done' ? '✓' : st === 'miss' ? '–' : ''}</span>`;
    }).join('') || `<small class="muted">Sem ${hybridPlan() ? 'treinos' : 'corridas'} nesta semana.</small>`;

    // Projeção: régua de tempo, mais rápido à direita, com a meta marcada
    const goal = goalSec();
    const past = estimateAt(addDays(today, -14));
    const pastProj = past ? A.project(past.sec, addDays(today, -14), raceISO()) : null;
    if (proj) {
      const hi = Math.max(proj, pastProj || 0, goal + 300) + 60, lo = goal - 90;
      const X = v => 12 + (hi - Math.min(hi, Math.max(lo, v))) / (hi - lo) * 276;
      let g = `<rect x="12" y="16" width="276" height="8" rx="4" fill="var(--sunk)"/>`;
      g += `<rect x="${Math.min(X(proj), X(goal)).toFixed(1)}" y="16" width="${Math.abs(X(goal) - X(proj)).toFixed(1)}" height="8" fill="var(--tint-blue)"/>`;
      g += `<line x1="${X(goal)}" x2="${X(goal)}" y1="10" y2="30" stroke="var(--c1)" stroke-width="2.5"/><text x="${X(goal)}" y="39" text-anchor="middle" font-size="10" font-weight="700" fill="var(--c1)">meta ${A.fmtTime(goal)}</text>`;
      g += `<circle cx="${X(proj)}" cy="20" r="7" fill="var(--c3)" stroke="var(--card)" stroke-width="2"/><text x="${X(proj)}" y="9" text-anchor="middle" font-size="10" font-weight="700" fill="var(--fg)">você</text>`;
      $('sGauge').innerHTML = g; $('sGauge').hidden = false;
      const gap = proj - goal;
      const trend = pastProj ? pastProj - proj : 0;
      $('sProjSub').textContent = (gap <= 0 ? `dentro da meta (${A.fmtTime(-gap)} de folga)` : `faltam ${A.fmtTime(gap)} para a meta`) +
        (pastProj && Math.abs(trend) >= 5 ? ` · ${trend > 0 ? '−' : '+'}${A.fmtTime(Math.abs(trend))} em 2 semanas` : '');
    } else { $('sGauge').hidden = true; $('sProjSub').textContent = !runEventPlan() ? `prova principal: ${eventLabel()}` : 'aparece com as primeiras corridas'; }

    renderStats(est, proj);
  }
  function renderStats(est, proj) {
    $('tEst').textContent = est ? A.fmtTime(est.sec) : '–';
    $('tEstSub').textContent = est ? `${A.fmtPace(est.sec / distKm())}/km${est.gapDays > 10 ? ' · com pausa' : ''}` : 'sem corridas';
    const lastDone = Object.entries(done).filter(([, v]) => v.analysis).sort((a, b) => b[0].localeCompare(a[0]))[0];
    if (lastDone) { $('tLast').textContent = A.fmtPace(lastDone[1].analysis.metrics.pace) ; $('tLastSub').textContent = `${ddmm(lastDone[0])} · ${lastDone[1].analysis.metrics.distKm.toFixed(1).replace('.', ',')} km`; }
    else { const r = allRuns().slice(-1)[0]; $('tLast').textContent = r ? A.fmtPace(r.sec / r.km) : '–'; $('tLastSub').textContent = r ? `${ddmm(r.date)} · ${r.km.toFixed(1).replace('.', ',')} km` : '–'; }
    renderRaceHero(est, proj);
  }
  // Destaque no topo do Progresso: dias até a prova (com barra do ciclo) e a projeção para o dia da prova.
  function renderRaceHero(est, proj) {
    const box = $('raceHero'); if (!box || !plan) return;
    const race = raceISO(), start = firstDay();
    const left = Math.round((D(race) - D(today)) / 864e5), total = Math.max(1, Math.round((D(race) - D(start)) / 864e5));
    const f = Math.min(1, Math.max(0, (D(today) - D(start)) / (D(race) - D(start) || 1)));
    const big = left > 1 ? String(left) : left === 1 ? '1' : left === 0 ? 'Hoje' : '–';
    const unit = left > 1 ? 'dias para a prova' : left === 1 ? 'dia para a prova' : left === 0 ? 'é dia de prova' : 'prova concluída';
    if (!runEventPlan()) proj = null;
    const goal = goalSec(), ok = proj && proj <= goal, diff = proj ? Math.abs(proj - goal) : 0;
    const gain = est && proj ? est.sec - proj : 0;
    box.innerHTML = `<div class="rh-top"><span class="eyebrow">${esc(planRaceLabel().replace(/^./, c => c.toUpperCase()))} · ${WD[D(race).getDay()]} ${ddmm(race)}</span></div>` +
      `<div class="rh-days"><b>${big}</b><span>${unit}</span></div>` +
      `<div class="rh-bar" role="progressbar" aria-label="Ciclo até a prova" aria-valuemin="0" aria-valuemax="${total}" aria-valuenow="${Math.max(0, total - Math.max(0, left))}"><i style="width:${(100 * f).toFixed(1)}%"></i></div>` +
      `<div class="rh-ends"><span>${today < start ? 'começa' : 'início'} ${ddmm(start)}</span><span>prova ${ddmm(race)}</span></div>` +
      (!runEventPlan() ? `<div class="rh-proj"><div><span class="lbl">Prova principal</span><b>${esc(eventLabel())}</b></div>${eventGoal() ? `<span class="chip good">${esc(eventGoal())}</span>` : ''}</div>` : '') +
      (!runEventPlan() ? '' : `<div class="rh-proj"><div><span class="lbl">Projeção no dia da prova</span><b class="${proj ? (ok ? 'good' : 'warn') : ''}">${proj ? A.fmtTime(proj) : '–'}</b></div>` +
      `<span class="chip ${proj ? (ok ? 'good' : 'warn') : ''}">${proj ? (ok ? (diff >= 5 ? `${A.fmtTime(diff)} abaixo da meta` : 'na meta') : `${A.fmtTime(diff)} acima da meta`) : 'sem corridas'}</span></div>` +
      `<p class="muted small rh-sub">Meta ${A.fmtTime(goal)} (${A.fmtPace(goal / distKm())}/km)${est && proj ? ` · hoje ${A.fmtTime(est.sec)}${gain > 0 ? `, ${A.fmtTime(gain)} a ganhar com o plano` : ''}` : ''}</p>`);
  }

  /* ---------- Treino do dia ---------- */
  let gymOpen = false;
  function gymBlock(key, day, alone) {
    const g = plan.gym[key];
    if (!g) return `<div class="blk gym"><span class="k">Musculação</span><b>Sessão ${esc(key)}</b><p class="note">${esc(day.gymText)}</p></div>`;
    const head = g.head || ['Exercício', 'Volume'];
    const wk = plan.weeks.find(w => w.n === day.week);
    const extra = day.gymText.replace(/^[A-E]\b\s*/, '');
    const open = alone || gymOpen;
    return `<details class="blk gym" id="gymBox"${open ? ' open' : ''}><summary><span class="k">Musculação</span><span class="gsum"><b>${esc(key)} · ${esc(g.name.replace(/\s*\(.*\)$/, ''))}</b><small>${g.rows.length} exercícios</small></span></summary>` +
      (extra && extra !== key ? `<p class="note">${esc(extra)}</p>` : '') +
      (wk && wk.note ? `<p class="note">${esc(wk.note)}</p>` : '') +
      `<div class="tbl"><table><thead><tr>${head.map(h => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${g.rows.map(r => `<tr>${r.map(c => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div></details>`;
  }

  const TYPE_LABEL = { easy: 'Leve', threshold: 'Limiar', interval: 'Intervalado', test: 'Teste', race: 'Prova', swim: 'Natação', bike: 'Bike', mobility: 'Mobilidade', cross: 'Outra atividade', rest: 'Descanso', hyrox: 'Hyrox', crossfit: 'Crossfit', brick: 'Transição bike + corrida', gym: 'Musculação', event: 'Prova principal' };
  const CROSS_TIP = { swim: 'Técnica e respiração, sem séries fortes.', bike: 'Giro solto e leve: soma condicionamento sem o impacto da corrida.', mobility: 'Quadril, tornozelo e posterior de coxa, sem forçar e sem dor.', cross: 'Intensidade leve. O foco do plano é a corrida, então não chegue cansado no próximo treino.',
    hyrox: 'Na prova são 8 × (1 km + estação). Treine a corrida cansada e as transições rápidas; carga que dê para manter a técnica.',
    crossfit: 'Técnica antes de carga. Escale o WOD (carga ou repetições) para terminar com boa execução.',
    brick: 'Troque da bike para a corrida rápido, como na prova. As pernas pesam nos primeiros minutos; isso é o treino.',
    event: 'Dia de prova: aqueça bem, comece abaixo do seu limite e acelere no fim.' };
  // Dica do 2º treino ou de sessões do plano híbrido (ali o foco não é só a corrida).
  const tipFor = t => (hybridPlan() && t === 'swim') ? 'Siga as séries do dia. Nos dias leves, foco em técnica e respiração.' : (hybridPlan() && t === 'bike') ? 'Cadência entre 85 e 95. Nos treinos fortes, siga os tempos do dia; nos leves, giro solto.' : (hybridPlan() && t === 'cross') ? 'Siga a intensidade do dia sem chegar esgotado no próximo treino.' : CROSS_TIP[t] || '';
  const TIP = {
    easy: 'FC até ~145. Passou disso, caminhe até baixar e volte a trotar.',
    threshold: 'FC entre 150 e 165, ritmo constante. Se for quebrar, reduza 10–15 s/km em vez de parar.',
    interval: 'Marque uma volta no relógio a cada tiro. Todos os tiros no mesmo ritmo.',
    test: 'Km 1 levemente mais lento, km 2–4 no alvo, km 5 com tudo.',
    race: 'Km 1 levemente mais lento, depois o ritmo do plano de prova.'
  };
  const CHECK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';

  function renderWorkout() {
    const day = dayAt(selected);
    const el = $('workout');
    el.hidden = false;
    if (!day && selected < firstDay()) {
      // Antes do início do plano: o aviso fica na aba Plano e o Início mostra só o painel.
      el.hidden = true; el.innerHTML = '';
      $('analysis').hidden = true;
      return;
    }
    if (!day && selected > raceISO()) { el.innerHTML = `<div class="wk-top"><div><span class="eyebrow">Plano concluído</span><h3>Ciclo encerrado</h3></div></div><p class="muted">A semana de recuperação acabou. Defina o próximo objetivo logo abaixo e o app monta um plano novo.</p>`; $('analysis').hidden = true; return; }
    if (!day) { el.innerHTML = `<p class="muted">Sem treino planejado para este dia.</p>`; $('analysis').hidden = true; return; }
    const st = done[day.date];
    const isRun = isRunType(day.type);
    const also = (day.gym && day.type !== 'gym' && hybridPlan() ? ' + Musculação' : '') + (day.seconds || []).map(y => ` + ${TYPE_LABEL[y.type] || 'treino'}`).join('');
    let html = `<div class="wk-top"><div><span class="eyebrow">${day.recovery ? `Recuperação · dia ${day.recovery} de 7` : esc(TYPE_LABEL[day.type] + also)}${day.key && isRun ? ' · treino-chave' : ''}</span><h3>${esc(day.title)}</h3></div>` +
      (st ? `<span class="chip good">${CHECK}Feito</span>` : '') + `</div>`;
    if (isRun) {
      const H = hrT();
      const hero = [];
      if (day.targetPace) hero.push(['Ritmo-alvo', A.fmtPace(day.targetPace), '/km'], ['Na esteira', (3600 / day.targetPace).toFixed(1).replace('.', ','), 'km/h']);
      if (day.type === 'easy' || day.type === 'threshold') hero.push(['FC', day.type === 'easy' ? `≤${H.easy}` : `${H.thr[0]}–${H.thr[1]}`, 'bpm']);
      if (hero.length) html += `<div class="hero">${hero.map(([l, v, u]) => `<div><span>${l}</span><b${v.length > 5 && hero.length > 2 ? ' class="sm"' : ''}>${v}</b><small>${u}</small></div>`).join('')}</div>`;
    }
    html += `<div class="blocks">`;
    if (isRun) {
      html += `<div class="blk run"><span class="k">Corrida</span><dl class="kv"><dt>Rua</dt><dd>${esc(hrFix(noEmoji(day.rua)))}</dd>${day.esteira ? `<dt>Esteira</dt><dd>${esc(day.esteira)}${/\d$/.test(day.esteira) ? ' km/h' : ''}${/\d/.test(day.esteira) ? ' · incl. 1%' : ''}</dd>` : ''}</dl>` +
        (day.paceFrom ? `<p class="note"><b>Ritmo atualizado pelo teste</b> (antes ${A.fmtPace(day.paceFrom)}/km).</p>` : day.paceNew ? '<p class="note"><b>Ritmo-alvo calculado pelo seu teste.</b></p>' : '') +
        `<p class="note">${hrFix(TIP[day.type] || '')} Aquecimento 10' leve e desaquecimento 5–10'.</p></div>`;
      if (!st && day.date >= addDays(today, -1)) html += wxBlock(day);
    }
    // Sessão que não é corrida: título, o treino completo (quando é mais que o título) e uma dica.
    const sessBlk = (t, title, rua, k) => {
      const det = noEmoji(rua || '').trim();
      return `<div class="blk ${t === 'event' ? 'race' : 'swim'}"><span class="k">${esc(k)}</span><b>${esc(title)}</b>${det && det !== title ? `<p class="note">${esc(det)}</p>` : ''}${tipFor(t) ? `<p class="note">${esc(tipFor(t))}</p>` : ''}</div>`;
    };
    if (isCross(day.type) && day.type !== 'gym') html += sessBlk(day.type, day.title, day.rua, TYPE_LABEL[day.type]);
    if (day.gym) html += gymBlock(day.gym, day, (!isRun && !isCross(day.type)) || day.type === 'gym');
    const nGym = day.gym && day.type !== 'gym' ? 1 : 0;
    (day.seconds || []).forEach((y, i) => { html += sessBlk(y.type, y.title, y.rua, `${i + 2 + nGym}º treino · ${TYPE_LABEL[y.type] || 'Treino'}`); });
    if (day.type === 'rest' && !day.gym) html += `<p class="muted">${esc(day.rua && !/^descanso$/i.test(day.rua) ? hrFix(noEmoji(day.rua)) : 'Descanso total. Sono, água e boa comida.')}</p>`;
    const adj = day.movedFrom ? `Treino de ${WD[D(day.movedFrom).getDay()]} ${ddmm(day.movedFrom)} remarcado para hoje.` : day.movedTo ? '' : day.skipped ? '' : day.softened ? `Era "${day.softened}". Trocado por leve para recuperar.` : '';
    if (day.movedFrom || day.movedTo || day.skipped || day.softened) html += `<div class="blk adj"><span class="k">Plano ajustado</span>${adj ? `<p class="note">${esc(adj)}</p>` : ''}<button class="linkbtn" id="undoAdj" type="button">Desfazer ajuste</button></div>`;
    if (!st) html += raceDayBlock(day);
    if (day.type === 'race') html += `<a class="blk run golink" href="#plano" data-goto="raceCard"><span class="k">Plano de prova</span><span>Ritmo por km, aquecimento e checklist do dia <b>›</b></span></a>`;
    html += `</div>`;

    if (day.type !== 'rest' || day.gym) {
      if (!st) html += `<button class="btn wide big" id="finish" type="button">${CHECK}${isRun && strava.connected ? 'Concluir e analisar' : 'Concluir treino'}</button>`;
    }
    html += `<div id="finishArea"></div>`;
    if (st && day.type !== 'rest') html += feelHtml(day.date);
    if (st && (day.type !== 'rest' || day.gym)) html += `<div class="row-actions"><button class="btn ghost sm" id="undo" type="button">Desmarcar</button>${isRun && st.analysis ? `<button class="btn ghost sm" id="redo" type="button">Analisar de novo</button>` : ''}</div>`;
    el.innerHTML = html;
    bindFeel(day.date); bindRaceChecks(el);
    const ro = $('rmOpen'); if (ro) ro.onclick = openRaceMode;
    const gb = $('gymBox'); if (gb && isRun) gb.ontoggle = () => { gymOpen = gb.open; };
    const ua = $('undoAdj'); if (ua) ua.onclick = () => {
      if (day.movedFrom) delete extra.moves[day.date];
      if (day.movedTo) delete extra.moves[day.movedTo];
      if (day.skipped) delete extra.skips[day.date];
      if (day.softened) delete extra.soft[day.date];
      refreshAdjust();
    };
    bindGoto(el);

    const f = $('finish'); if (f) f.onclick = () => finish(day);
    const u = $('undo'); if (u) u.onclick = () => { if (st && st.auto) extra.dismiss['a' + day.date] = true; delete done[day.date]; persist(); renderAll(); };
    const r = $('redo'); if (r) r.onclick = () => finish(day, true);
    renderAnalysis(day);
    // Treino feito com análise: o resultado vem primeiro.
    const an = $('analysis');
    if (!an.hidden) el.before(an); else el.after(an);
  }
  // Links que levam a um cartão em outra aba: troca a aba e rola até ele.
  function bindGoto(root) {
    root.querySelectorAll('[data-goto]').forEach(a => a.onclick = () => setTimeout(() => { const t = $(a.dataset.goto); if (t) t.scrollIntoView({ block: 'start', behavior: 'smooth' }); }, 60));
  }

  function say(html, tone) { const a = $('finishArea'); if (a) a.innerHTML = `<p class="msg ${tone || ''}">${html}</p>`; }

  async function finish(day, again) {
    if (busy) return;
    const isRun = isRunType(day.type);
    if (!isRun) { done[day.date] = { at: Date.now() }; persist(); renderAll(); return; }
    if (!strava.connected) {
      $('finishArea').innerHTML = `<p class="msg">Conecte o Strava para puxar os dados desse treino.</p><div class="row-actions"><button class="strava-btn" type="button" data-strava-connect aria-label="Connect with Strava"><img src="/strava/connect-with-strava.svg" alt="Connect with Strava" width="193" height="48"></button><button class="btn ghost" id="noData" type="button">Marcar sem dados</button></div>`;
      $('noData').onclick = () => { done[day.date] = { at: Date.now() }; persist(); renderAll(); };
      bindStravaButtons();
      return;
    }
    busy = true; say('Buscando o treino no Strava…');
    try {
      const after = Math.floor(D(addDays(day.date, -1)).getTime() / 1000);
      const before = Math.floor(D(addDays(day.date, 1)).getTime() / 1000);
      const list = (await api(`/api/strava/activities?after=${after}&before=${before}`)).list.filter(a => a.start.slice(0, 10) === day.date);
      busy = false;
      if (!list.length) {
        $('finishArea').innerHTML = `<p class="msg">Não achei corrida no Strava em ${ddmm(day.date)}. Sincronize o relógio com o Strava e tente de novo.</p><div class="row-actions"><button class="btn" id="retry" type="button">Tentar de novo</button><button class="btn ghost" id="noData" type="button">Marcar sem dados</button></div>`;
        $('retry').onclick = () => finish(day, again);
        $('noData').onclick = () => { done[day.date] = { at: Date.now() }; persist(); renderAll(); };
        return;
      }
      if (list.length > 1) {
        $('finishArea').innerHTML = `<p class="msg">Achei ${list.length} corridas nesse dia. Qual é o treino?</p><div class="picklist">${list.map(a => `<button class="pick" type="button" data-id="${a.id}"><span><b>${esc(a.name)}</b><br><small class="muted">${a.start.slice(11, 16)} · ${(a.distance / 1000).toFixed(2).replace('.', ',')} km</small></span><b>${A.fmtTime(a.moving_time)}</b></button>`).join('')}</div>`;
        document.querySelectorAll('.pick').forEach(b => b.onclick = () => analyzeOne(day, b.dataset.id));
        return;
      }
      await analyzeOne(day, list[0].id);
    } catch (e) {
      busy = false;
      if (e.status === 401) { strava.connected = false; say('A conexão com o Strava expirou. Conecte de novo em Ajustes.', 'bad'); }
      else failBox(day, again, e.message);
    }
  }
  // Erro ao falar com o Strava: mostra o motivo e deixa tentar de novo ou concluir sem os dados.
  function failBox(day, again, msg) {
    const a = $('finishArea'); if (!a) return;
    a.innerHTML = `<p class="msg bad">${esc(msg)}</p><div class="row-actions"><button class="btn" id="retry" type="button">Tentar de novo</button><button class="btn ghost" id="noData" type="button">Marcar sem dados</button></div>`;
    $('retry').onclick = () => finish(day, again);
    $('noData').onclick = () => { done[day.date] = { ...(done[day.date] || {}), at: Date.now() }; persist(); renderAll(); };
  }

  // A análise do Strava sai do aparelho depois de 7 dias. Ao abrir de novo esse dia, analisa outra vez.
  const reTried = new Set();
  async function reanalyze(day) {
    if (!strava.connected || busy || reTried.has(day.date) || !isRunType(day.type)) return;
    const r = runs.filter(x => x.date === day.date).sort((a, b) => b.km - a.km)[0];
    if (!r) return;
    reTried.add(day.date);
    try {
      const act = await api(`/api/strava/activity?id=${encodeURIComponent(r.stravaId)}`);
      const o = { ...(done[day.date] || {}), at: Date.now(), activityId: act.id, name: act.name, analysis: A.analyze(act, day, { goalSec: goalSec(), distanceKm: distKm(), hr: hrOpt() }) };
      delete o.sx; done[day.date] = o;
      persist(); renderAll();
    } catch (e) {}
  }
  // As faixas de FC mudaram desde a análise (chegaram treinos novos): refaz a análise com as faixas atuais.
  const hrTried = new Set();
  async function refreshHr(day, id) {
    if (!strava.connected || busy || hrTried.has(day.date)) return;
    hrTried.add(day.date);
    try {
      const act = await api(`/api/strava/activity?id=${encodeURIComponent(id)}`);
      if (!done[day.date] || String(done[day.date].activityId) !== String(id)) return;
      done[day.date] = { ...done[day.date], at: Date.now(), analysis: A.analyze(act, day, { goalSec: goalSec(), distanceKm: distKm(), hr: hrOpt() }) };
      persist(); renderAll();
    } catch (e) {}
  }
  async function analyzeOne(day, id) {
    busy = true; say('Analisando o treino…');
    try {
      const act = await api(`/api/strava/activity?id=${encodeURIComponent(id)}`);
      const an = A.analyze(act, day, { goalSec: goalSec(), distanceKm: distKm(), hr: hrOpt() });
      done[day.date] = { at: Date.now(), activityId: act.id, name: act.name, analysis: an };
      maybeSetTest(day, an);
      persist();
      try { await syncRuns(true); } catch (e) {}
      busy = false; renderAll(); track('treino-analisado');
    } catch (e) { busy = false; failBox(day, false, e.message); }
  }

  function renderAnalysis(day) {
    const box = $('analysis');
    const st = day && done[day.date];
    if (!st || !st.analysis) { box.hidden = true; if (st && st.sx) reanalyze(day); return; }
    const a = st.analysis, m = a.metrics;
    if (['easy', 'threshold'].includes(a.type) && st.activityId) { const h = hrOpt(); if (!a.hr || a.hr.easy !== h.easy || a.hr.thr[0] !== h.thr[0] || a.hr.thr[1] !== h.thr[1]) refreshHr(day, st.activityId); }
    const tone = a.status === 'ok' ? 'good' : a.status;
    const label = a.status === 'ok' ? 'No alvo' : a.status === 'warn' ? 'Atenção' : 'Abaixo';
    const maxP = Math.max(...a.splits.map(s => s.pace), 1), minP = Math.min(...a.splits.map(s => s.pace), maxP);
    const bars = a.splits.length >= 2 ? `<div class="bars" aria-label="Ritmo por km">${a.splits.map(s => `<i title="${A.fmtPace(s.pace)}/km" style="height:${(30 + 70 * (maxP - s.pace) / Math.max(1, maxP - minP)).toFixed(0)}%"></i>`).join('')}</div><p class="muted small">Ritmo por km (barra mais alta = mais rápido): ${a.splits.map(s => A.fmtPace(s.pace)).join(' · ')}</p>` : '';
    box.innerHTML = `<div class="card-head"><div><span class="eyebrow">Análise do treino</span><h3>${esc(a.headline)}</h3></div><span class="chip ${tone}">${label}</span></div>` +
      `<div class="metrics"><div class="metric"><span>Distância</span><b>${m.distKm.toFixed(2).replace('.', ',')}</b></div><div class="metric"><span>Tempo</span><b>${A.fmtTime(m.time)}</b></div><div class="metric"><span>Ritmo</span><b>${m.pace ? A.fmtPace(m.pace) : '–'}</b></div><div class="metric"><span>FC</span><b>${m.hr || '–'}</b></div></div>` +
      reportHtml(day) + (st.activityId ? '<div id="rmapSlot"></div>' : '') + bars + (() => { const Z = hrZones(); const zb = Z ? zoneBar(zoneTimes(a.splits, Z)) : ''; return zb ? `<div><span class="eyebrow">Tempo por zona de FC</span>${zb}</div>` : ''; })() + `<ul class="points">${a.points.map(p => `<li class="${p.tone}">${esc(p.txt)}</li>`).join('')}</ul>` + compareHtml(day.date) +
      `<div class="row-actions between"><button class="btn ghost sm" id="shareW" type="button">Compartilhar</button>${st.activityId ? `<a class="strava-link" href="https://www.strava.com/activities/${encodeURIComponent(st.activityId)}" target="_blank" rel="noopener">View on Strava</a>` : ''}</div>` + (st.activityId ? PWR : '');
    box.hidden = false;
    $('shareW').onclick = () => shareWorkout(day);
    const rs = $('repSoft'); if (rs) rs.onclick = () => { extra.soft[rs.dataset.d] = true; refreshAdjust(); showToast('Treino trocado por leve.'); };
    if (st.activityId) mountRouteMap('card', $('rmapSlot'), st.activityId, day);
  }

  /* ---------- Mapa da corrida ---------- */
  const RI = window.RouteInsights;
  let leafletP = null;
  function loadLeaflet() {
    if (window.L) return Promise.resolve(window.L);
    if (!leafletP) leafletP = new Promise((ok, no) => {
      const l = document.createElement('link'); l.rel = 'stylesheet'; l.href = '/vendor/leaflet/leaflet.css'; document.head.appendChild(l);
      const sc = document.createElement('script'); sc.src = '/vendor/leaflet/leaflet.js'; sc.onload = () => ok(window.L); sc.onerror = () => { leafletP = null; no(new Error('mapa indisponível')); }; document.head.appendChild(sc);
    });
    return leafletP;
  }
  const streamMem = {};
  async function getStreams(id) {
    id = String(id);
    if (streamMem[id]) return streamMem[id];
    const all = store.get('pp.streams', {});
    if (all[id] && isFresh(all[id]._at)) return (streamMem[id] = all[id]);
    const s = await api(`/api/strava/streams?id=${encodeURIComponent(id)}`);
    s._at = Date.now(); // regra dos 7 dias
    streamMem[id] = s;
    try { const keep = Object.keys(all).filter(k => k !== id && all[k] && isFresh(all[k]._at)).slice(-5); const next = {}; keep.forEach(k => next[k] = all[k]); next[id] = s; store.set('pp.streams', next); } catch (e) {}
    return s;
  }
  // Corrida anterior no mesmo percurso (pelas miniaturas do Strava).
  function ghostCandidate(id) {
    const cur = runs.find(r => String(r.stravaId) === String(id));
    if (!cur || !cur.poly || cur.trainer) return null;
    let A; try { A = decodePoly(cur.poly); } catch (e) { return null; }
    const prev = runs.filter(r => r.poly && !r.trainer && r.stravaId !== cur.stravaId && (r.date < cur.date || (r.date === cur.date && r.stravaId < cur.stravaId))).sort((a, b) => b.date.localeCompare(a.date));
    for (const r of prev.slice(0, 40)) { try { if (RI.sameRoute(A, decodePoly(r.poly))) return r; } catch (e) {} }
    return null;
  }
  // Melhor corrida anterior no mesmo percurso (menor ritmo médio) e quantas vezes ele foi feito.
  function bestOnRoute(id) {
    const cur = runs.find(r => String(r.stravaId) === String(id));
    if (!cur || !cur.poly || cur.trainer) return null;
    let A0; try { A0 = decodePoly(cur.poly); } catch (e) { return null; }
    const same = runs.filter(r => r.poly && !r.trainer && r.stravaId !== cur.stravaId && r.km > 0 && (r.date < cur.date || (r.date === cur.date && r.stravaId < cur.stravaId)))
      .sort((a, b) => b.date.localeCompare(a.date)).slice(0, 60).filter(r => { try { return RI.sameRoute(A0, decodePoly(r.poly)); } catch (e) { return false; } });
    if (!same.length) return null;
    return { run: same.reduce((a, b) => (b.sec / b.km < a.sec / a.km ? b : a)), count: same.length };
  }
  // A imagem do percurso carrega sob demanda (funciona mesmo se o celular guardou uma página antiga).
  let riP = null;
  function loadRouteImage() {
    if (window.RouteImage) return Promise.resolve();
    if (!riP) riP = new Promise((ok, no) => { const sc = document.createElement('script'); sc.src = '/route-image.js?v=' + Date.now(); sc.onload = ok; sc.onerror = () => { riP = null; no(new Error('imagem')); }; document.head.appendChild(sc); });
    return riP;
  }
  const cssVar = n => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
  const RM = {};
  // Monta o mapa no lugar de "slot". key separa o mapa do card de análise do mapa da tela da corrida.
  async function mountRouteMap(key, slot, id, day) {
    if (!slot || !RI) return;
    id = String(id); day = day || {};
    let rm = RM[key] || {};
    if (rm.id === id && rm.node) { if (rm.node !== slot) slot.replaceWith(rm.node); if (rm.map) setTimeout(() => rm.map.invalidateSize(), 0); return; }
    if (rm.map) { try { rm.map.remove(); } catch (e) {} }
    const node = document.createElement('div'); node.className = 'rmap'; if (slot.id) node.id = slot.id;
    node.innerHTML = '<p class="muted small">Carregando o mapa da corrida…</p>';
    slot.replaceWith(node);
    rm = RM[key] = { id, node, map: null };
    track('mapa-percurso');
    const alive = () => RM[key] === rm;
    try {
      const s = await getStreams(id);
      if (!alive()) return;
      if (!s || !s.n) { node.innerHTML = key === 'sheet' ? '<p class="muted small">Esta corrida não tem GPS (esteira ou relógio sem localização), então não há mapa.</p>' : ''; if (key !== 'sheet') node.remove(); rm.node = null; return; }
      const g = ghostCandidate(id);
      let prev = null; if (g) { try { prev = await getStreams(g.stravaId); } catch (e) {} }
      const ins = RI.analyze(s, { type: day.type, rua: day.rua, target: day.targetPace, prev });
      const L = await loadLeaflet();
      if (!alive()) return;
      drawRouteMap(L, node, s, ins, g, rm);
    } catch (e) {
      if (!alive()) return;
      node.innerHTML = `<p class="muted small">Não consegui carregar o mapa agora${e.status === 401 ? ' (conecte o Strava de novo em Ajustes)' : ''}.</p>`;
      rm.node = null;
    }
  }
  /* Tela de uma corrida: abre ao tocar numa corrida em Início ou Progresso. */
  function openRunSheet(sid) {
    const r = runs.find(x => String(x.stravaId) === String(sid)); if (!r) return;
    const sh = $('runSheet'), pd = plan && dayAt(r.date), inPlan = pd && isRunType(pd.type);
    const st = done[r.date], a = st && st.analysis && String(st.activityId) === String(sid) ? st.analysis : null;
    const chip = a ? `<span class="chip ${a.status === 'ok' ? 'good' : a.status}">${a.status === 'ok' ? 'No alvo' : a.status === 'warn' ? 'Atenção' : 'Abaixo'}</span>` : '';
    const dt = D(r.date);
    sh.querySelector('.rs-body').innerHTML = `<div class="card"><div class="card-head"><div><span class="eyebrow">${WDL[dt.getDay()]}, ${dt.getDate()} de ${MON[dt.getMonth()]}${r.trainer ? ' · esteira' : ''}</span><h3>${esc(inPlan ? pd.title : r.name)}</h3>${inPlan && pd.title !== r.name ? `<small class="muted">${esc(r.name)}</small>` : ''}</div>${chip}</div>` +
      `<div class="metrics"><div class="metric"><span>Distância</span><b>${r.km.toFixed(2).replace('.', ',')}</b></div><div class="metric"><span>Tempo</span><b>${A.fmtTime(r.sec)}</b></div><div class="metric"><span>Ritmo</span><b>${A.fmtPace(r.sec / r.km)}</b></div><div class="metric"><span>FC</span><b>${r.hr || '–'}</b></div></div>` +
      `<div id="rsMap"></div>` +
      `<div class="row-actions between">${inPlan && r.date >= minDay() && r.date <= lastDay() ? '<button class="btn ghost sm" id="rsDay" type="button">Ver o treino do dia</button>' : '<span></span>'}<a class="strava-link" href="https://www.strava.com/activities/${encodeURIComponent(sid)}" target="_blank" rel="noopener">View on Strava</a></div>${PWR}</div>`;
    if (sh.hidden) { sh.hidden = false; document.body.classList.add('noscroll'); try { history.pushState({ runSheet: 1 }, ''); } catch (e) {} }
    sh.querySelector('.rs-body').scrollTop = 0;
    const b = $('rsDay'); if (b) b.onclick = () => { closeRunSheet(); selected = r.date; location.hash = 'hoje'; renderAll(); setTimeout(() => { const w = $('analysis').hidden ? $('workout') : $('analysis'); w.scrollIntoView({ block: 'start', behavior: 'smooth' }); }, 80); };
    mountRouteMap('sheet', $('rsMap'), sid, inPlan ? pd : { type: 'easy' });
  }
  function closeRunSheet(fromPop) {
    const sh = $('runSheet'); if (sh.hidden) return;
    sh.hidden = true; document.body.classList.remove('noscroll');
    if (!fromPop && history.state && history.state.runSheet) history.back();
  }
  window.addEventListener('popstate', () => closeRunSheet(true));
  $('rsBack').onclick = () => closeRunSheet();
  function drawRouteMap(L, node, s, ins, g, rm) {
    const Z = hrZones(), hasHr = !!(s.hr && Z);
    const modes = [hasHr && ['effort', 'Esforço'], ['pace', 'Ritmo'], ins.ghost && ['ghost', 'Fantasma']].filter(Boolean);
    let mode = ins.ghost && store.get('pp.rmode', '') === 'ghost' ? 'ghost' : modes[0][0];
    const pts = s.lat.map((la, i) => [la, s.lon[i]]);
    const moments = [];
    const at = i => pts[Math.max(0, Math.min(s.n - 1, i))];
    if (ins.fastestKm) moments.push({ ico: 'K', cls: 'k', i: ins.fastestKm.i0, i1: ins.fastestKm.i1, t: 'Km mais rápido', d: `km ${ins.fastestKm.k} em ${RI.fmtPace(ins.fastestKm.sec)}`, s: `Km mais rápido ${RI.fmtPace(ins.fastestKm.sec)}` });
    if (ins.peak) moments.push({ ico: 'V', cls: 'v', i: ins.peak.i, t: 'Pico de velocidade', s: `Pico ${RI.fmtPace(ins.peak.pace)}/km`, d: `${RI.fmtPace(ins.peak.pace)}/km (${(ins.peak.v * 3.6).toFixed(1).replace('.', ',')} km/h) no km ${RI.kmTxt(s.d[ins.peak.i])}` });
    if (ins.maxHr) moments.push({ ico: 'FC', cls: 'h', i: ins.maxHr.i, t: 'FC mais alta', s: `FC máx. ${ins.maxHr.hr}`, d: `${ins.maxHr.hr} bpm no km ${RI.kmTxt(s.d[ins.maxHr.i])}` });
    if (ins.climb) moments.push({ ico: '▲', cls: 'c', i: ins.climb.i0, i1: ins.climb.i1, t: 'Maior subida', s: `Subida +${Math.round(ins.climb.gain)} m`, d: `+${Math.round(ins.climb.gain)} m em ${Math.round(ins.climb.dist)} m (${Math.round(ins.climb.grade * 100)}%) a partir do km ${RI.kmTxt(s.d[ins.climb.i0])}` });
    if (ins.fatigue) moments.push({ ico: '!', cls: 'f', i: ins.fatigue.i, t: `Aqui você cansou (km ${RI.kmTxt(ins.fatigue.dist)})`, s: 'Aqui você cansou', d: ins.fatigue.tip });
    if (ins.ghost && ins.ghost.bestI != null && ins.ghost.bestLead > 0) moments.push({ ico: 'F', cls: 'g', i: ins.ghost.bestI, t: 'Maior vantagem sobre o fantasma', d: `${ins.ghost.bestLead} s à frente de ${ddmm(g.date)} no km ${RI.kmTxt(s.d[ins.ghost.bestI])}` });
    const repRows = ins.reps.map(r => ({ ico: String(r.n), cls: 'r ' + r.tone, i: r.i0, i1: r.i1, t: `Tiro ${r.n} · ${Math.round(r.dist / 10) * 10} m`, d: `${RI.fmtPace(r.pace)}/km${r.target ? ` (alvo ${RI.fmtPace(r.target)})` : ''}${r.hr ? ` · FC ${Math.round(r.hr)}` : ''}`, tone: r.tone }));
    const gh = ins.ghost;
    const ghostHtml = gh ? `<div class="rt-ghost"><span class="eyebrow">Corredor fantasma</span><p class="muted small rt-gx">O fantasma é você mesmo na última vez que correu este percurso. O app compara, no mesmo tempo de corrida, onde você está hoje e onde estava naquele dia.</p><b>${gh.final < 0 ? `${-gh.final} s mais rápido` : gh.final > 0 ? `${gh.final} s mais lento` : 'Mesmo tempo'}</b> que em ${ddmm(g.date)} no mesmo percurso` +
      (gh.perKm.length ? `<div class="rt-kms">${gh.perKm.map(k => `<span class="${k.diff < 0 ? 'good' : k.diff > 0 ? 'bad' : ''}">km ${k.k} ${k.diff > 0 ? '+' : k.diff < 0 ? '−' : '±'}${Math.abs(k.diff)}s</span>`).join('')}</div>` : '') + '</div>' : '';
    node.innerHTML = `<div class="rt-head"><span class="eyebrow">Mapa da corrida</span>${modes.length > 1 ? `<div class="rt-modes" role="group" aria-label="Cor do percurso">${modes.map(([k, t]) => `<button type="button" data-m="${k}" aria-pressed="${k === mode}">${t}</button>`).join('')}</div>` : ''}</div>` +
      `<div class="rt-map"></div><div class="rt-legend"></div>` + (window.RouteVideo ? '<button type="button" class="btn wide rt-video">Gerar percurso dinâmico</button>' : '') + '<button type="button" class="btn ghost wide rt-image">Gerar imagem do percurso</button>' + ghostHtml +
      `<div class="rt-list">${moments.map((m, k) => `<button type="button" class="rt-row" data-k="${k}"><span class="rt-pin ${m.cls}">${m.ico}</span><span><b>${esc(m.t)}</b><small>${esc(m.d)}</small></span></button>`).join('')}</div>` +
      (repRows.length ? `<div class="rt-reps"><span class="eyebrow">Tiros no mapa</span><div class="rt-rgrid">${repRows.map((m, k) => `<button type="button" class="rt-row rt-rep" data-k="${moments.length + k}" aria-label="${esc(m.t + ': ' + m.d)}"><span class="rt-pin ${m.cls}">${m.ico}</span><b>${RI.fmtPace(ins.reps[k].pace)}</b></button>`).join('')}</div>${ins.reps.some(r => r.target) ? `<small class="muted">Verde no alvo, laranja perto, vermelho abaixo. Alvo ${RI.fmtPace(ins.reps.find(r => r.target).target)}/km.</small>` : ''}</div>` : '');
    const el = node.querySelector('.rt-map');
    const map = L.map(el, { zoomControl: false, attributionControl: true, scrollWheelZoom: false, dragging: !L.Browser.mobile, tap: false, zoomSnap: 0.25 });
    rm.map = map; map.attributionControl.setPrefix(false);
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap' }).addTo(map);
    const bounds = L.latLngBounds(pts); map.fitBounds(bounds, { padding: [18, 18] });
    L.polyline(pts, { color: '#fff', weight: 8, opacity: .55, interactive: false }).addTo(map);
    let colorLayer = null;
    const ZC = ['--z1', '--c3', '--good', '--c2', '--bad'].map(cssVar);
    const sp30 = RI.rolling(s, ins.sp, 30);
    function colors() {
      if (mode === 'effort') return s.hr.map(h => (h ? ZC[zoneOf(h, Z)] : ZC[0]));
      if (mode === 'ghost') return ghostColors(gh.delta);
      const v = sp30.filter(x => x).sort((a, b) => a - b), q = f => v[Math.floor(f * (v.length - 1))];
      const cuts = [q(.2), q(.4), q(.6), q(.8)], pal = [ZC[1], cssVar('--c1'), ZC[2], ZC[3], ZC[4]];
      return sp30.map(x => pal[x == null ? 0 : cuts.filter(c => x > c).length]);
    }
    function ghostColors(dl) {
      const w = Math.max(2, Math.round(s.n / 60));
      return dl.map((x, i) => { const a = dl[Math.max(0, i - w)], b = dl[Math.min(s.n - 1, i + w)]; if (x == null || a == null || b == null) return ZC[0]; const r = (b - a); return r < -1 ? ZC[2] : r > 1 ? ZC[4] : ZC[0]; });
    }
    function paint() {
      if (colorLayer) colorLayer.remove();
      colorLayer = L.layerGroup().addTo(map);
      const col = colors(); let start = 0;
      for (let i = 1; i <= s.n; i++) if (i === s.n || col[i] !== col[start]) { L.polyline(pts.slice(start, Math.min(i + 1, s.n)), { color: col[start], weight: 4.5, opacity: 1, lineCap: 'round', interactive: false }).addTo(colorLayer); start = i; }
      const lg = node.querySelector('.rt-legend');
      lg.innerHTML = mode === 'effort' ? Z.z.map((z, k) => `<span><i style="background:${ZC[k]}"></i>Z${k + 1}</span>`).join('') + '<small>zonas de FC</small>'
        : mode === 'ghost' ? `<span><i style="background:${ZC[2]}"></i>ganhando tempo</span><span><i style="background:${ZC[4]}"></i>perdendo tempo</span><small>contra você mesmo em ${ddmm(g.date)} (o fantasma)</small>`
        : `<small>mais lento</small><span class="grad" style="background:linear-gradient(90deg,${ZC[1]},${cssVar('--c1')},${ZC[2]},${ZC[3]},${ZC[4]})"></span><small>mais rápido</small>`;
      node.querySelectorAll('.rt-modes button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.m === mode)));
    }
    paint();
    const dot = (p, c) => L.circleMarker(p, { radius: 5, color: '#fff', weight: 2, fillColor: c, fillOpacity: 1, interactive: false }).addTo(map);
    dot(pts[0], ZC[2]); dot(pts[s.n - 1], ZC[4]);
    // marcos de cada km do percurso
    for (let k = 1, i = 0; k * 1000 < s.d[s.n - 1] - 50; k++) {
      while (i < s.n - 1 && s.d[i] < k * 1000) i++;
      L.marker(pts[i], { icon: L.divIcon({ className: '', html: `<span class="rt-km">${k} km</span>`, iconSize: [36, 18], iconAnchor: [18, 9] }), keyboard: false, interactive: false, zIndexOffset: -500 }).addTo(map);
    }
    const all = moments.concat(repRows);
    const marks = all.map(m => {
      const p = m.i1 != null ? at(Math.round((m.i + m.i1) / 2)) : at(m.i);
      return L.marker(p, { icon: L.divIcon({ className: '', html: `<span class="rt-pin ${m.cls}">${m.ico}</span>`, iconSize: [26, 26], iconAnchor: [13, 13] }), keyboard: false })
        .bindPopup(`<b>${esc(m.t)}</b><br>${esc(m.d)}`, { closeButton: false, autoPanPadding: [20, 20] }).addTo(map);
    });
    let hl = null;
    node.querySelectorAll('.rt-row').forEach(b => b.onclick = () => {
      const m = all[+b.dataset.k], mk = marks[+b.dataset.k];
      if (hl) hl.remove(); hl = null;
      if (m.i1 != null) { const seg = pts.slice(m.i, m.i1 + 1); hl = L.polyline(seg, { color: '#fff', weight: 9, opacity: .5, interactive: false }).addTo(map); map.fitBounds(L.latLngBounds(seg), { padding: [40, 40], maxZoom: 17 }); }
      else map.setView(mk.getLatLng(), Math.max(map.getZoom(), 16));
      mk.openPopup(); el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    });
    node.querySelectorAll('.rt-modes button').forEach(b => b.onclick = () => { mode = b.dataset.m; store.set('pp.rmode', mode); paint(); });
    const ib = node.querySelector('.rt-image');
    if (ib) ib.onclick = async () => {
      if (ib.disabled) return; track('imagem-percurso'); ib.disabled = true; const t0 = ib.textContent; ib.textContent = 'Preparando…';
      try { await loadRouteImage(); window.RouteImage.open(await imageData()); } catch (e) { showToast('Não consegui preparar a imagem. Confira a internet.', true); }
      ib.disabled = false; ib.textContent = t0;
    };
    async function imageData() {
      const run = runs.find(r => String(r.stravaId) === String(rm.id)) || {};
      const pd = plan && run.date && dayAt(run.date), dt = run.date ? D(run.date) : null;
      const PC = { k: cssVar('--c1'), v: cssVar('--c2'), h: cssVar('--bad'), c: cssVar('--c3'), f: cssVar('--warn') };
      const im = moments.filter(m => m.cls !== 'g').map(m => ({ i: m.i1 != null ? Math.round((m.i + m.i1) / 2) : m.i, ico: m.ico, color: PC[m.cls] || '#888', t: m.t, s: m.s }));
      if (ins.reps.length) { const r0 = ins.reps[0], avgP = ins.reps.reduce((a, r) => a + r.pace, 0) / ins.reps.length; im.push({ i: r0.i0, ico: String(ins.reps.length), color: cssVar('--c2'), s: `${ins.reps.length} tiros · ${RI.fmtPace(avgP)}` }); }
      const km = s.d[s.n - 1] / 1000, sec = s.t[s.n - 1] - s.t[0];
      const legend = mode === 'effort' ? Z.z.map((z, k) => [ZC[k], `Z${k + 1}`]) : mode === 'ghost' ? [[ZC[2], 'ganhando tempo'], [ZC[4], 'perdendo tempo']] : [[ZC[1], 'mais lento'], [ZC[4], 'mais rápido']];
      // Fantasma: a melhor vez no mesmo percurso
      let ghost = null;
      const bg = bestOnRoute(rm.id);
      if (bg) {
        try {
          const p = await getStreams(bg.run.stravaId);
          if (p && p.n > 5) {
            const G = RI.ghost(s, p), T = sec;
            let markDist = null, markLabel = '', gapM = '';
            if (G.final < 0) { const gd = RI.distAt(p, T), m = Math.round(Math.max(0, G.lim - gd)); markDist = Math.min(gd, G.lim); markLabel = m ? `Fantasma ${m} m atrás` : 'Fantasma'; gapM = m ? `ele ficou ${m} m atrás` : ''; }
            else if (G.final > 0) { const yd = RI.distAt(s, p.t[p.n - 1] - p.t[0]), m = Math.round(Math.max(0, G.lim - yd)); markDist = G.lim; markLabel = 'Fantasma chegou'; gapM = m ? `você estava ${m} m atrás` : ''; }
            ghost = { date: ddmm(bg.run.date), short: bg.count > 1 ? 'sua melhor' : 'a última vez', label: bg.count > 1 ? 'sua melhor vez neste percurso' : 'sua última vez neste percurso', final: G.final, perKm: G.perKm, colors: ghostColors(G.delta), legend: [[ZC[2], 'ganhando tempo'], [ZC[4], 'perdendo tempo']], markDist, markLabel, gapM };
          }
        } catch (e) {}
      }
      // Previsão de prova pelo que o app estima no dia deste treino
      let predict = null;
      const est = run.date && estimateAt(run.date);
      if (est) {
        const dk = String(distKm()).replace('.', ','), goal = plan ? goalSec() : 0, diff = Math.round(est.sec - goal);
        const proj = plan && raceISO() > run.date ? A.project(est.sec, run.date, raceISO()) : 0;
        predict = { short: `${dk} km em ${A.fmtTime(est.sec)}`, note: goal ? (diff <= 0 ? `meta de ${A.fmtTime(goal)} batida` : `faltam ${diff >= 60 ? A.fmtTime(diff) : diff + ' s'} para ${A.fmtTime(goal)}`) : (run.date === today ? 'pelo seu treino de hoje' : `em ${ddmm(run.date)}`), big: `${run.date === today ? 'Hoje você faria' : 'Neste dia você faria'} ${dk} km em ${A.fmtTime(est.sec)}`,
          small: goal ? (diff <= 0 ? `Já abaixo da meta de ${A.fmtTime(goal)}` : `Faltam ${diff >= 60 ? A.fmtTime(diff) : diff + ' s'} para a meta de ${A.fmtTime(goal)}`) + (proj ? ` · no dia da prova: ${A.fmtTime(proj)}` : '') : '',
          ok: goal && diff <= 0, pct: goal ? Math.min(1, goal / est.sec) : null };
      }
      return {
        lat: s.lat, lon: s.lon, dist: s.d, time: s.t, colors: colors(), legend, moments: im, ghost, compare: run.date ? compareFor(run) : null, predict,
        meta: { title: (pd && isRunType(pd.type) ? pd.title : run.name) || 'Corrida', date: dt ? `${dt.getDate()} de ${MON[dt.getMonth()]}` : '', fileDate: run.date,
          km: km.toFixed(2).replace('.', ','), time: A.fmtTime(run.sec || sec), pace: A.fmtPace((run.sec || sec) / (run.km || km)), hr: run.hr }
      };
    }
    const vb = node.querySelector('.rt-video');
    if (vb) vb.onclick = () => {
      track('video-percurso');
      const run = runs.find(r => String(r.stravaId) === String(rm.id)) || {};
      const pd = plan && run.date && dayAt(run.date), dt = run.date ? D(run.date) : null;
      const PC = { k: cssVar('--c1'), v: cssVar('--c2'), h: cssVar('--bad'), c: cssVar('--c3'), f: cssVar('--warn'), g: '#7A5AF8' };
      const TC = { good: cssVar('--good'), warn: cssVar('--warn'), bad: cssVar('--bad'), info: cssVar('--z1') };
      const vm = moments.map(m => ({ i: m.i1 != null ? Math.round((m.i + m.i1) / 2) : m.i, ico: m.ico, color: PC[m.cls] || '#888', t: m.t.replace(/ \(km [^)]*\)$/, ''), d: m.d, kmFast: m.cls === 'k' }));
      if (ins.reps.length) { const r0 = ins.reps[0], avgP = ins.reps.reduce((a, r) => a + r.pace, 0) / ins.reps.length; vm.push({ i: r0.i0, ico: String(ins.reps.length), color: TC[r0.tone] || TC.info, t: `${ins.reps.length} tiros`, d: `média ${RI.fmtPace(avgP)}/km${r0.target ? ` · alvo ${RI.fmtPace(r0.target)}` : ''}` }); }
      const km = s.d[s.n - 1] / 1000, sec = s.t[s.n - 1] - s.t[0], kmA = kmAnalysis(s, hasHr ? Z : null, ins.reps.length);
      window.RouteVideo.open({
        lat: s.lat, lon: s.lon, dist: s.d, time: s.t, colors: colors(), moments: vm, kmMoments: kmA, summary: kmA.summary || '',
        meta: { title: (pd && isRunType(pd.type) ? pd.title : run.name) || 'Corrida', date: dt ? `${WDL[dt.getDay()]}, ${dt.getDate()} de ${MON[dt.getMonth()]}` : '', fileDate: run.date,
          km: km.toFixed(2).replace('.', ','), time: A.fmtTime(run.sec || sec), pace: A.fmtPace((run.sec || sec) / (run.km || km)), hr: run.hr,
          ghost: gh && gh.final ? `${gh.final < 0 ? `${-gh.final} s mais rápido` : `${gh.final} s mais lento`} que em ${ddmm(g.date)}` : '', ghostColor: gh && gh.final > 0 ? ZC[4] : ZC[2] }
      });
    };
  }

  /* ---------- Plano ---------- */
  let planWeek = null;
  const ICON = {
    run: '<svg viewBox="0 0 24 24"><circle cx="14" cy="4.5" r="1.8"/><path d="M8 21l3-6 3 2v5M6 12l3-3 4 1 2 3 3 1"/></svg>',
    swim: '<svg viewBox="0 0 24 24"><path d="M2 18c2 0 2-1.5 4-1.5S8 18 10 18s2-1.5 4-1.5 2 1.5 4 1.5 2-1.5 4-1.5M7 13l4-4 3 3M14 6.5a1.5 1.5 0 1 0 0-.1"/></svg>',
    rest: '<svg viewBox="0 0 24 24"><path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"/></svg>',
    bike: '<svg viewBox="0 0 24 24"><circle cx="6" cy="16" r="3.5"/><circle cx="18" cy="16" r="3.5"/><path d="M6 16l4-7h5l3 7M10 9l2 7h-2M14 5h2"/></svg>',
    mobility: '<svg viewBox="0 0 24 24"><circle cx="12" cy="4.5" r="1.8"/><path d="M4 9h16M12 9v5l-4 6M12 14l4 6"/></svg>',
    cross: '<svg viewBox="0 0 24 24"><path d="M12 3l2.5 5.5L20 9.5l-4 4 1 5.5-5-2.8L7 19l1-5.5-4-4 5.5-1z"/></svg>',
    gym: '<svg viewBox="0 0 24 24"><path d="M6.5 7v10M3.5 9.5v5M17.5 7v10M20.5 9.5v5M6.5 12h11"/></svg>',
    hyrox: '<svg viewBox="0 0 24 24"><path d="M3 18h13l4-4M5 18v-6h8l3 6M8 12V8.5h3"/></svg>',
    crossfit: '<svg viewBox="0 0 24 24"><circle cx="12" cy="15" r="5"/><path d="M9 10.7V8a3 3 0 0 1 6 0v2.7"/></svg>',
    brick: '<svg viewBox="0 0 24 24"><path d="M3 12h12M11 8l4 4-4 4M20 5v14"/></svg>',
    event: '<svg viewBox="0 0 24 24"><circle cx="12" cy="15" r="5"/><path d="M8.6 11.3 6 3h4l2 5 2-5h4l-2.6 8.3"/></svg>'
  };
  ICON.tri = ICON.event; ICON.other = ICON.cross;
  function renderPrePlan() {
    const box = $('prePlan');
    if (!plan || today >= firstDay()) { box.hidden = true; return; }
    const n = Math.round((D(firstDay()) - D(today)) / 864e5);
    box.hidden = false;
    box.innerHTML = `<div class="wk-top"><div><span class="eyebrow">Antes do plano</span><h3>O plano começa ${n === 1 ? 'amanhã' : `em ${n} dias`}</h3></div></div>` +
      `<div class="blocks"><div class="blk rest"><span class="k">Até lá</span><p class="note">Primeiro treino: ${WDL[D(firstDay()).getDay()].toLowerCase()}, ${ddmm(firstDay())}. Até lá, caminhadas ou trotes leves de 20 a 30 minutos, se estiver se sentindo bem.</p></div></div>` +
      `<button class="btn wide" id="goStart" type="button">Ver o primeiro treino</button>`;
    $('goStart').onclick = () => { selected = firstDay(); location.hash = 'hoje'; renderAll(); window.scrollTo(0, 0); };
  }
  function renderPlan() {
    renderPrePlan();
    renderActs();
    renderSports();
    const d = dayOf(selected), cur = dayOf(today);
    if (planWeek == null) planWeek = d ? d.week : plan.weeks[0].n;
    const counted = x => hybridPlan() ? isTrainDay(x) : isRunType(x.type);
    $('weekPills').innerHTML = plan.weeks.map(w => {
      const k = w.days.filter(counted), all = k.length && k.every(x => done[x.date]);
      return `<button type="button" role="tab" data-w="${w.n}" aria-selected="${w.n === planWeek}" class="${cur && cur.week === w.n ? 'now' : ''}">SEM ${w.n}${all ? ' ✓' : ''}</button>`;
    }).join('');
    document.querySelectorAll('#weekPills button').forEach(b => b.onclick = () => { planWeek = +b.dataset.w; renderPlan(); });
    const sel = document.querySelector('#weekPills [aria-selected="true"]'); if (sel && sel.scrollIntoView) sel.scrollIntoView({ block: 'nearest', inline: 'center' });
    const w = plan.weeks.find(x => x.n === planWeek);
    const k = w.days.filter(counted), nDone = k.filter(x => done[x.date]).length;
    $('weekNote').innerHTML = `<div class="card-head"><div><span class="eyebrow">Semana ${w.n} · ${esc(w.range)}</span><h3>${esc(w.title)}</h3></div>${k.length ? `<span class="chip ${nDone === k.length ? 'good' : ''}">${nDone}/${k.length}</span>` : ''}</div>` +
      (k.length ? `<div class="pbar"><i style="width:${Math.round(100 * nDone / k.length)}%"></i></div>` : '') +
      (w.note ? `<p class="muted small">${esc(w.note)}</p>` : '');
    $('weekDays').innerHTML = w.days.map(x => {
      const dt = D(x.date); const kind = x.type === 'gym' ? 'gym' : isCross(x.type) ? 'swim' : x.type === 'rest' ? (x.gym ? 'gym' : 'rest') : 'run';
      const right = done[x.date] ? `<span class="done">${CHECK}</span>` : x.gym && x.type !== 'gym' ? `<span class="chip">${esc(x.gym)}</span>` : '';
      const plus = (x.gym && x.type !== 'gym' && hybridPlan() ? ` · + musculação ${esc(x.gym)}` : '') + (x.seconds || []).map(y => ` · + ${esc(y.title)}`).join('');
      return `<button type="button" class="lrow ${x.date === today ? 'today' : ''}" data-d="${x.date}"><span class="ico ${x.key && kind === 'run' ? 'key' : kind}">${ICON[x.type] || ICON[kind]}</span><span style="min-width:0"><span class="t">${esc(x.title)}</span><span class="s">${x.date === today ? 'hoje' : WD[dt.getDay()] + ' ' + ddmm(x.date)} · ${esc(TYPE_LABEL[x.type])}${x.key && kind === 'run' ? ' · chave' : ''}${plus}</span></span>${right}<span class="chev" aria-hidden="true">›</span></button>`;
    }).join('');
    document.querySelectorAll('#weekDays .lrow').forEach(b => b.onclick = () => { selected = b.dataset.d; location.hash = 'hoje'; renderAll(); window.scrollTo(0, 0); });
  }
  $('openFull').onclick = () => {
    const fp = $('fullPlan');
    if (fp.hidden) { fp.innerHTML = window.marked ? window.marked.parse(hrFix(noEmoji(plan.raw))) : `<pre style="white-space:pre-wrap">${esc(plan.raw)}</pre>`; fp.hidden = false; $('openFull').textContent = 'Esconder o plano completo'; }
    else { fp.hidden = true; $('openFull').textContent = 'Ver o plano completo'; }
  };

  /* ---------- Progresso ---------- */
  let showAllRuns = false;
  $('moreRuns').onclick = () => { showAllRuns = !showAllRuns; renderProgress(); };
  function renderProgress() {
    const rs = allRuns();
    $('runsSrc').textContent = strava.connected ? 'do Strava' : 'conecte o Strava para ver todas';
    const list = rs.slice().reverse(), shown = showAllRuns ? list : list.slice(0, 6);
    $('moreRuns').hidden = list.length <= 6;
    $('moreRuns').textContent = showAllRuns ? 'Mostrar menos' : `Ver todas (${list.length})`;
    $('chartTitle').textContent = `Tempo estimado nos ${String(distKm()).replace('.', ',')} km`;
    $('runs').innerHTML = shown.map(r => `<${r.stravaId ? `button type="button" data-sid="${esc(r.stravaId)}"` : 'div style="cursor:default"'} class="lrow">${r.trainer ? treadSvg() : routeSvg(r.poly, 64)}<span style="min-width:0"><span class="t">${esc(r.name)}</span><span class="s">${ddmm(r.date)} · ${r.km.toFixed(2).replace('.', ',')} km · ${A.fmtTime(r.sec)}${r.hr ? ` · FC ${r.hr}` : ''}</span></span><span class="v">${A.fmtPace(r.sec / r.km)}<small>/km</small></span></${r.stravaId ? 'button' : 'div'}>`).join('') || '<p class="muted">Nenhuma corrida ainda.</p>';
    $('runs').querySelectorAll('[data-sid]').forEach(b => b.onclick = () => openRunSheet(b.dataset.sid));
    fillMissingPolys(shown);

    const dates = [...new Set(rs.map(r => r.date).concat(analyses().map(a => a.date)))].sort().filter(x => x <= today);
    const pts = dates.map(d => ({ d, v: (estimateAt(d) || {}).sec })).filter(p => p.v);
    const cur = estimateAt(today); if (cur && (!pts.length || pts[pts.length - 1].d !== today)) pts.push({ d: today, v: cur.sec });
    const W = 400, H = 240, l = 44, r = 14, t = 18, b = 26;
    const t0 = D(pts.length ? pts[0].d : firstDay()).getTime(), t1 = D(raceISO()).getTime();
    const goal = goalSec();
    const vmax = Math.ceil(Math.max(goal + 600, ...pts.map(p => p.v)) / 240) * 240, vmin = Math.floor((goal - 120) / 240) * 240;
    const X = d => l + (D(d).getTime() - t0) / Math.max(1, t1 - t0) * (W - l - r);
    const Y = v => t + (vmax - v) / (vmax - vmin) * (H - t - b);
    let s = '';
    for (let v = vmin; v <= vmax; v += 240) s += `<line x1="${l}" x2="${W - r}" y1="${Y(v)}" y2="${Y(v)}" stroke="var(--line)"/><text x="${l - 8}" y="${Y(v) + 4}" text-anchor="end" font-size="11" fill="var(--muted)">${A.fmtTime(v)}</text>`;
    s += `<line x1="${l}" x2="${W - r}" y1="${Y(goal)}" y2="${Y(goal)}" stroke="var(--c1)" stroke-dasharray="4 4"/><text x="${W - r}" y="${Y(goal) - 6}" text-anchor="end" font-size="11" font-weight="700" fill="var(--c1)">meta ${A.fmtTime(goal)}</text>`;
    const ticks = [[pts.length ? pts[0].d : firstDay(), null], [today, 'hoje'], [raceISO(), 'prova']];
    ticks.forEach(([d, lab]) => { s += `<text x="${X(d)}" y="${H - 8}" text-anchor="middle" font-size="11" fill="var(--muted)">${lab || ddmm(d)}</text>`; });
    if (pts.length) {
      const area = `M${X(pts[0].d)},${H - b} ` + pts.map(p => `L${X(p.d).toFixed(1)},${Y(p.v).toFixed(1)}`).join(' ') + ` L${X(pts[pts.length - 1].d)},${H - b} Z`;
      s += `<path d="${area}" fill="var(--c3)" opacity=".10"/>`;
      s += `<path d="${pts.map((p, i) => `${i ? 'L' : 'M'}${X(p.d).toFixed(1)},${Y(p.v).toFixed(1)}`).join(' ')}" fill="none" stroke="var(--c3)" stroke-width="2.5" stroke-linejoin="round"/>`;
      const last = pts[pts.length - 1], pr = A.project(last.v, today, raceISO());
      s += `<path d="M${X(last.d)},${Y(last.v)} L${X(raceISO())},${Y(pr)}" stroke="var(--c2)" stroke-width="2.5" stroke-dasharray="6 5" fill="none"/>`;
      pts.forEach(p => { s += `<circle cx="${X(p.d)}" cy="${Y(p.v)}" r="3.5" fill="var(--card)" stroke="var(--c3)" stroke-width="2"/>`; });
      s += `<circle cx="${X(raceISO())}" cy="${Y(pr)}" r="5.5" fill="var(--c2)"/><text x="${X(raceISO()) - 10}" y="${Y(pr) - 10}" text-anchor="end" font-size="13" font-weight="800" fill="var(--fg)">${A.fmtTime(pr)}</text>`;
    }
    $('chart').innerHTML = s;
    $('chartHint').textContent = 'A estimativa vem das suas corridas e treinos analisados. A projeção mostra onde você chega se cumprir o plano.';
  }

  /* ---------- Ajustes ---------- */
  function renderSettings() {
    const chip = $('stravaChip');
    if (!strava.checked) { chip.textContent = 'verificando'; chip.className = 'chip'; }
    else if (strava.connected) { chip.textContent = 'conectado'; chip.className = 'chip good'; }
    else { chip.textContent = 'desconectado'; chip.className = 'chip'; }
    const synced = store.get(userKey('synced'), null);
    $('stravaText').textContent = strava.connected
      ? `${strava.athlete && strava.athlete.name ? strava.athlete.name + ' · ' : ''}${synced ? 'última sincronização ' + new Date(synced).toLocaleString('pt-BR', { timeZone: TZ, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : 'ainda não sincronizado'}. Os treinos do plano são analisados sozinhos quando você abre o app.`
      : strava.configured === false ? 'O Strava ainda não foi configurado neste site (faltam as chaves da API no Vercel).' : 'Conecte para puxar seus treinos e atualizar a estimativa.';
    $('stravaConnect').hidden = strava.connected;
    $('stravaSync').hidden = !strava.connected;
    $('stravaOut').hidden = !strava.connected;
    $('planInfo').textContent = plan ? `${plan.title} · ${plan.weeks.length} semanas · para ${planRaceLabel()} em ${ddmm(raceISO())}.` : 'Nenhum plano ainda. Gere um novo, importe um arquivo .md ou use o plano de exemplo.';
    $('planChip').textContent = plan ? planSource : 'sem plano';
    $('planDelRow').hidden = !plan || !$('planDelAsk').hidden;
    if (!plan) $('planDelAsk').hidden = true;
    $('genBox').hidden = !genOpen;
    $('genToggle').setAttribute('aria-expanded', String(genOpen));
    let t = 'dark'; try { t = localStorage.getItem('sub30.theme') || 'dark'; } catch (e) {}
    if (t !== 'light' && t !== 'system') t = 'dark';
    document.querySelectorAll('#themePills button').forEach(b => b.setAttribute('aria-checked', String(b.dataset.t === t)));
  }
  let genOpen = false;
  function openGen(open) {
    genOpen = open; renderSettings();
    if (open) setTimeout(() => { $('genBox').scrollIntoView({ block: 'start', behavior: 'smooth' }); }, 60);
  }
  $('genToggle').onclick = () => openGen(!genOpen);
  document.querySelectorAll('[data-open-gen]').forEach(a => a.addEventListener('click', () => openGen(true)));
  document.querySelectorAll('#themePills button').forEach(b => b.onclick = () => {
    const t = b.dataset.t; // gravado como texto puro: é assim que o index.html lê ao abrir
    try { localStorage.setItem('sub30.theme', t); } catch (e) {}
    if (t === 'dark') document.documentElement.removeAttribute('data-theme'); else document.documentElement.setAttribute('data-theme', t);
    syncThemeColor();
    renderSettings();
  });
  $('stravaSync').onclick = async () => { $('stravaSync').disabled = true; await syncAndAnalyze(false, true); $('stravaSync').disabled = false; renderAll(); };
  // Desconectar: revoga o acesso no Strava e apaga deste aparelho tudo que veio de lá.
  $('stravaOut').onclick = async () => { try { await api('/api/strava/logout', { method: 'POST' }); } catch (e) {} strava.connected = false; purgeAndSave(true); renderAll(); pushSync(true).catch(() => {}); showToast('Strava desconectado. Os dados do Strava foram apagados deste aparelho.'); };
  $('mdFile').onchange = async e => {
    const file = e.target.files[0]; if (!file) return;
    const msg = $('planMsg'); msg.hidden = false;
    try {
      const text = await file.text();
      const p = P.parse(text);
      if (!p.days.length) throw new Error('Não encontrei nenhum dia de treino. Confira se as tabelas têm a coluna Data com "Seg 09/11", "Ter 10/11"...');
      if (!p.race) throw new Error('Não encontrei a data da prova. Inclua uma linha como "Prova: domingo, 13/12/2026".');
      resetPlanExtras();
      setPlanMd(text, 'importado');
      genOpen = false; renderSettings();
      msg.className = 'msg good'; msg.textContent = `Plano importado: ${p.weeks.length} semanas, ${p.days.length} dias, prova em ${ddmm(p.race)}.`;
      clampSelected(); renderAll();
    } catch (err) { msg.className = 'msg bad'; msg.textContent = err.message; }
    e.target.value = '';
  };
  // Apagar o plano: pede confirmação antes.
  $('planDel').onclick = () => { $('planDelRow').hidden = true; $('planDelAsk').hidden = false; };
  $('planDelNo').onclick = () => { $('planDelAsk').hidden = true; $('planDelRow').hidden = !plan; };
  $('planDelYes').onclick = () => {
    $('planDelAsk').hidden = true;
    extra = { ...extra, moves: {}, skips: {}, soft: {}, dismiss: {}, acts: null, test: null, fresh: true };
    setPlanMd(null, ''); saveNow(); track('plano-apagado');
    const msg = $('planMsg'); msg.hidden = false; msg.className = 'msg'; msg.textContent = 'Plano apagado.';
  };
  $('planReset').onclick = async () => { try { resetPlanExtras(); setPlanMd(await examplePlanMd(), 'exemplo'); const msg = $('planMsg'); msg.hidden = false; msg.className = 'msg'; msg.textContent = 'Plano de exemplo carregado.'; } catch (e) { showToast('Não consegui carregar o exemplo.', true); } };
  let clearArmed = false;
  $('clearDone').onclick = () => {
    const msg = $('clearMsg');
    if (!clearArmed) { clearArmed = true; $('clearDone').textContent = 'Toque de novo para apagar'; msg.hidden = false; msg.className = 'msg'; msg.textContent = 'Isso apaga as marcações e análises deste aparelho.'; setTimeout(() => { clearArmed = false; $('clearDone').textContent = 'Apagar treinos marcados'; msg.hidden = true; }, 5000); return; }
    done = {}; persist(); clearArmed = false; $('clearDone').textContent = 'Apagar treinos marcados'; msg.className = 'msg good'; msg.textContent = 'Marcações apagadas.'; renderAll();
  };


  /* ---------- Gerar plano ---------- */
  let prevPlan = null;
  // Remarcações, treinos pulados, atividades trocadas e teste valem só para o plano em que foram feitos.
  const resetPlanExtras = () => { extra = { ...extra, moves: {}, skips: {}, soft: {}, acts: null, test: null }; };
  const genDays = () => [...document.querySelectorAll('#gDays [data-wd]:checked')].map(b => +b.dataset.wd);
  // Aceita 30:00, 1:59:00, 30.00 ou só 30 (minutos).
  const toSec = s => { const t = String(s || '').trim().replace(/[.,h]/g, ':'); if (/^\d{1,3}$/.test(t)) return +t * 60 || null; const p = t.split(':').map(Number); if (p.some(isNaN) || p.length < 2 || p.length > 3) return null; return p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + p[1]; };
  /* ---------- Modalidades no gerador ---------- */
  const GOAL_HINT = { run: 'ex.: 15 km em 1 mês', swim: 'ex.: nadar 1,5 km sem parar', bike: 'ex.: pedal de 100 km', gym: 'ex.: agachar 100 kg', hyrox: 'ex.: sub 2h na prova', crossfit: 'ex.: primeiro muscle-up', tri: 'ex.: primeiro triatlo sprint', mobility: 'ex.: tocar o chão', other: 'ex.: 2 aulas por semana' };
  const EVENT_OK = ['run', 'tri', 'hyrox', 'swim', 'bike', 'crossfit'];
  // Estado do formulário: { on: [chaves], focus: {k: true}, goal: {k: texto}, event }. Fica salvo neste aparelho.
  let genSp = store.get('pacepro.genSports', null) || { on: ['run'], focus: { run: true }, goal: {}, event: 'run' };
  genSp.days = genSp.days || {};
  const saveGenSp = () => store.set('pacepro.genSports', genSp);
  const genOn = () => [...document.querySelectorAll('#gSports [data-sport]:checked')].map(b => b.dataset.sport).concat($('gOther').value.trim() ? ['other'] : []);
  // Foco = modalidade com meta (a corrida, quando é a prova principal, tem o tempo-objetivo como meta).
  const isFocusK = k => !!(genSp.goal[k] || '').trim() || (k === 'run' && genSp.event === 'run');
  const genLabel = k => k === 'other' ? ($('gOther').value.trim() || 'Outra') : SPORT_LABEL[k];
  function renderGenSports() {
    const on = genOn();
    genSp.on = on.filter(k => k !== 'other');
    const box = $('gGoals');
    box.innerHTML = on.map(k => `<div class="sg-row"><span class="ico ${k === 'run' ? 'run' : k === 'gym' ? 'gym' : 'swim'}" aria-hidden="true">${ICON[k] || ICON.cross}</span><b>${esc(genLabel(k))}</b>` +
      `<span class="focus-tg" data-focus="${k}" aria-pressed="${isFocusK(k)}">${isFocusK(k) ? 'Foco' : 'Complementar'}</span>` +
      `<input type="text" maxlength="80" data-goal="${k}" placeholder="${esc(GOAL_HINT[k] || 'Meta')}" value="${esc(genSp.goal[k] || '')}" aria-label="Meta de ${esc(genLabel(k))}">` +
      (k === 'tri' ? '' : `<div class="sg-days" role="group" aria-label="Dias de ${esc(genLabel(k))}">${['S', 'T', 'Q', 'Q', 'S', 'S', 'D'].map((l, d) => `<button type="button" data-sday="${k}" data-d="${d}" aria-pressed="${(genSp.days[k] || []).includes(d)}" aria-label="${WDL[(d + 1) % 7]}">${l}</button>`).join('')}<small class="muted">${(genSp.days[k] || []).length ? 'dias fixos' : 'dias automáticos'}</small></div>`) +
      `</div>`).join('') ||
      '<small class="muted">Escolha pelo menos uma modalidade.</small>';
    // Meta escrita = foco; meta apagada = complementar (o botão Foco continua podendo mudar isso).
    box.querySelectorAll('[data-goal]').forEach(i => i.oninput = () => {
      const k = i.dataset.goal, had = !!(genSp.goal[k] || '').trim(), has = !!i.value.trim();
      genSp.goal[k] = i.value;
      if (has !== had) { const b = box.querySelector(`[data-focus="${k}"]`); if (b) { b.setAttribute('aria-pressed', String(isFocusK(k))); b.textContent = isFocusK(k) ? 'Foco' : 'Complementar'; } }
      saveGenSp();
    });
    // Dias de cada modalidade: marcar um dia aqui também o marca em "Dias de treino".
    box.querySelectorAll('[data-sday]').forEach(b => b.onclick = () => {
      const k = b.dataset.sday, d = +b.dataset.d, cur = genSp.days[k] || [];
      genSp.days[k] = cur.includes(d) ? cur.filter(x => x !== d) : cur.concat(d).sort((a, c) => a - c);
      if (!cur.includes(d)) { const g = document.querySelector(`#gDays [data-wd="${d}"]`); if (g && !g.checked) { g.checked = true; g.dispatchEvent(new Event('change')); } }
      saveGenSp(); renderGenSports();
    });
    // Prova principal: só modalidades com prova; a escolhida antes continua se ainda estiver marcada.
    const evs = on.filter(k => EVENT_OK.includes(k));
    if (!evs.includes(genSp.event)) genSp.event = evs.find(k => (genSp.goal[k] || '').trim()) || evs[0] || 'goal';
    $('gEvent').innerHTML = evs.map(k => `<option value="${k}"${genSp.event === k ? ' selected' : ''}>${esc(EVENT_LABEL[k])}</option>`).join('') + `<option value="goal"${genSp.event === 'goal' ? ' selected' : ''}>Sem prova: só as metas, até a data</option>`;
    const runEv = genSp.event === 'run';
    document.querySelectorAll('#genForm [data-run-event]').forEach(el => { el.hidden = !runEv; });
    document.querySelectorAll('#genForm [data-run]').forEach(el => { el.hidden = !on.some(k => ['run', 'tri', 'hyrox'].includes(k)); });
    $('gRace').parentElement.firstChild.textContent = genSp.event === 'goal' ? 'Data da meta' : 'Data da prova';
    saveGenSp();
  }
  // Plano de corrida (prova cadastrada, próximo objetivo): garante corrida marcada e como prova principal.
  function genForRun() {
    const c = document.querySelector('#gSports [data-sport="run"]'); if (c) c.checked = true;
    genSp.event = 'run'; renderGenSports();
  }
  // "Mudar modalidades": o formulário volta com o que está no plano atual.
  function fillGenFromPlan() {
    if (!hybridPlan()) return;
    const ks = plan.sports.map(x => x.k);
    document.querySelectorAll('#gSports [data-sport]').forEach(b => { b.checked = ks.includes(b.dataset.sport); });
    const o = plan.sports.find(x => x.k === 'other'); $('gOther').value = o ? o.label : '';
    genSp.focus = {}; genSp.goal = {}; genSp.days = {};
    plan.sports.forEach(x => { if (x.focus) genSp.focus[x.k] = true; if (x.goal) genSp.goal[x.k] = x.goal; if (x.days && x.days.length) genSp.days[x.k] = x.days; });
    genSp.event = plan.event || 'run';
    $('gRace').value = raceISO();
    if (plan.event === 'run' && plan.goalSec) { $('gDist').value = nearDist(distKm()); $('gGoal').value = A.fmtTime(goalSec()); }
    renderGenSports();
  }
  (function initGen() {
    const f = $('genForm'); if (!f) return;
    document.querySelectorAll('#gSports [data-sport]').forEach(b => { b.checked = genSp.on.includes(b.dataset.sport); b.onchange = renderGenSports; });
    $('gOther').oninput = renderGenSports;
    $('gEvent').onchange = () => { genSp.event = $('gEvent').value; renderGenSports(); };
    renderGenSports();
    $('gStart').value = addDays(today, 1);
    // Dias de corrida: lembrados neste aparelho para o próximo plano.
    const saved = store.get('pacepro.genDays', null);
    if (Array.isArray(saved) && saved.length) document.querySelectorAll('#gDays [data-wd]').forEach(b => { b.checked = saved.includes(+b.dataset.wd); });
    const dayHint = () => {
      const n = genDays().length;
      $('gDaysHint').textContent = n < 2 ? 'Escolha pelo menos 2 dias.' : n > 6 ? 'Deixe pelo menos 1 dia de descanso.' : genOn().length > 1 ? `${n} dias de treino. O app distribui as modalidades nesses dias, com até 2 treinos por dia e os fortes separados.` : `${n} corridas por semana. O longão fica no fim de semana quando der; os treinos fortes ficam separados.`;
    };
    document.querySelectorAll('#gDays [data-wd]').forEach(b => b.onchange = () => { store.set('pacepro.genDays', genDays()); dayHint(); });
    dayHint();
    $('gSports').addEventListener('change', dayHint); $('gOther').addEventListener('input', dayHint);
    // Retorno visual: o botão mostra "Gerando…" e depois a mensagem (erro ou sucesso) é trazida para a tela.
    const btn = $('gBtn'), btnTxt = btn.textContent;
    let btnTimer = null;
    const showMsg = () => { const m = $('genMsg'); m.classList.remove('flash'); void m.offsetWidth; m.classList.add('flash'); setTimeout(() => m.scrollIntoView({ block: 'center', behavior: 'smooth' }), 30); };
    const btnState = (st) => {
      clearTimeout(btnTimer);
      btn.disabled = st === 'busy'; btn.classList.toggle('busy', st === 'busy');
      btn.innerHTML = st === 'busy' ? '<span class="btn-spin" aria-hidden="true"></span>Gerando plano…' : st === 'ok' ? '✓ Plano gerado' : esc(btnTxt);
      if (st === 'ok') btnTimer = setTimeout(() => btnState(''), 2500);
    };
    f.onsubmit = e => {
      e.preventDefault();
      if (btn.disabled) return;
      btnState('busy');
      // pequena pausa para o "Gerando…" aparecer; montar o plano é quase instantâneo
      setTimeout(() => { const ok = genSubmit(); btnState(ok ? 'ok' : ''); showMsg(); }, 450);
    };
    const genSubmit = () => {
      const fail = t => { msg.className = 'msg bad'; msg.textContent = t; return false; };
      const msg = $('genMsg'); msg.hidden = false; $('genActions').hidden = true;
      const on = genOn(), hybrid = on.length > 1 || (on.length === 1 && on[0] !== 'run'), runEv = !hybrid || genSp.event === 'run';
      if (!on.length) return fail('Escolha pelo menos uma modalidade.');
      let goalSec = toSec($('gGoal').value); const race = $('gRace').value, start = $('gStart').value;
      // "2:27" numa meia maratona é 2h27, não 2 min 27 s: se o ritmo ficar impossível (abaixo de 2'30"/km), lê como horas e minutos.
      if (goalSec && goalSec / +$('gDist').value < 150 && $('gGoal').value.trim().split(/[:.,h]/).length === 2) goalSec *= 60;
      const what = genSp.event === 'goal' ? 'meta' : 'prova';
      if (!race || !start) return fail(`Preencha a data da ${what} e o início do plano.`);
      if (race <= start) return fail(`A ${what} precisa ser depois do início do plano.`);
      if ((D(race) - D(start)) / 864e5 > 168) return fail('Escolha um período de até 24 semanas.');
      if (runEv && !goalSec) return fail('Escreva o tempo-objetivo como 30:00 ou 1:55:00.');
      if (hybrid && !runEv && !on.some(k => (genSp.goal[k] || '').trim())) return fail('Escreva a meta de pelo menos uma modalidade (ex.: sub 2h no Hyrox). As modalidades sem meta se encaixam em volta dela.');
      const wd = genDays();
      const fixedOf = k => hybrid && k !== 'tri' ? (genSp.days[k] || []) : [];
      const allDays = [...new Set(wd.concat(...on.map(fixedOf)))];
      if (allDays.length < 2 || wd.length > 6) return fail(`Escolha de 2 a 6 dias de ${hybrid ? 'treino' : 'corrida'} na semana.`);
      // No máximo 3 atividades no mesmo dia.
      for (let d = 0; d < 7; d++) {
        const n = on.filter(k => fixedOf(k).includes(d));
        if (n.length > 3) return fail(`${WDL[(d + 1) % 7]} ficou com ${n.length} atividades (${n.map(genLabel).join(', ')}). O máximo é 3 por dia.`);
      }
      let cur = toSec($('gCur').value);
      if ($('gCur').value.trim() && !cur) return fail('Escreva o tempo atual nos 5 km como 42:30.');
      if (!cur) { const est = estimateAt(today); cur = est ? est.sec * (5 / distKm()) : null; }
      try {
        // Só corrida: plano de corrida como antes. Com outras modalidades: plano híbrido com a semana inteira.
        const sports = on.map(k => ({ k, focus: isFocusK(k), goal: (genSp.goal[k] || '').trim(), name: k === 'other' ? $('gOther').value.trim() : '', days: fixedOf(k) }));
        const md = window.PlanGenerator.generate(hybrid
          ? { start, race, distanceKm: runEv ? +$('gDist').value : 5, goalSec: runEv ? goalSec : null, currentSec5k: cur, trainWeekdays: wd, sports, event: genSp.event, level: $('gLevel').value }
          : { start, race, distanceKm: +$('gDist').value, goalSec, currentSec5k: cur, runWeekdays: wd, level: $('gLevel').value });
        const p = P.parse(md);
        if (!p.days.length) throw new Error('Não consegui montar o plano com esses dados.');
        // O plano novo entra em uso na hora (antes ficava esperando o botão "Usar este plano" e o plano antigo seguia na tela).
        prevPlan = { md: planMd, source: planSource, extra: JSON.parse(JSON.stringify(extra)), base: done._base };
        const curTyped = toSec($('gCur').value);
        if (curTyped) done._base = { date: today, sec: curTyped };
        resetPlanExtras();
        extra.level = $('gLevel').value; extra.levelAt = start;
        setPlanMd(md, 'gerado no app'); track('plano-gerado');
        msg.className = 'msg good';
        msg.textContent = `Plano novo em uso: ${p.weeks.length} semanas até ${ddmm(p.race)}.${cur || !on.some(k => ['run', 'tri', 'hyrox'].includes(k)) ? '' : ' Sem corridas registradas, usei uma estimativa a partir da meta; informe seu tempo atual para ajustar.'}`;
        const a = $('gDownload'); if (a.dataset.url) URL.revokeObjectURL(a.dataset.url);
        a.dataset.url = URL.createObjectURL(new Blob([md], { type: 'text/markdown' })); a.href = a.dataset.url;
        $('gUndo').hidden = !prevPlan.md;
        $('genActions').hidden = false;
        showToast('Plano novo em uso.');
        return true;
      } catch (err) { return fail(err.message || 'Não consegui montar o plano com esses dados.'); }
    };
    $('gSee').onclick = () => { genOpen = false; $('genMsg').hidden = true; $('genActions').hidden = true; location.hash = 'plano'; };
    $('gUndo').onclick = () => {
      if (!prevPlan) return;
      extra = prevPlan.extra; if (prevPlan.base) done._base = prevPlan.base; else delete done._base;
      setPlanMd(prevPlan.md, prevPlan.source); prevPlan = null;
      $('genActions').hidden = true; const msg = $('genMsg'); msg.className = 'msg'; msg.textContent = 'Voltei para o plano anterior.';
    };
  })();

  /* ---------- Como foi o treino ---------- */
  let feelEditing = null, feelDraft = {};
  function feelHtml(date) {
    const f = extra.feel[date];
    if (f && feelEditing !== date) {
      return `<div class="feel-sum"><span>Esforço <b>${f.rpe}/10</b> · Dor <b>${esc(f.pain)}</b>${f.sleep ? ` · Sono <b>${f.sleep >= 9 ? '9h+' : f.sleep <= 5 ? '5h ou menos' : f.sleep + 'h'}</b>` : ''}</span><button class="linkbtn" id="feelEdit" type="button">editar</button></div>`;
    }
    feelDraft = { ...(f || {}) };
    const btns = (id, opts) => `<div class="seg" id="${id}">${opts.map(([v, l]) => `<button type="button" data-v="${v}" aria-pressed="false">${l}</button>`).join('')}</div>`;
    return `<div class="feel" id="feel"><span class="eyebrow">Como foi?</span>` +
      `<div class="flbl">Esforço <small class="muted">1 = muito fácil · 10 = máximo</small></div>` + btns('fRpe', [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(n => [n, n])) +
      `<div class="flbl">Dor</div>` + btns('fPain', [['nenhuma', 'Nenhuma'], ['leve', 'Leve'], ['forte', 'Forte']]) +
      `<div class="flbl">Sono na última noite</div>` + btns('fSleep', [[5, '≤5h'], [6, '6h'], [7, '7h'], [8, '8h'], [9, '9h+']]) +
      `<div class="row-actions"><button class="btn" id="fSave" type="button">Salvar</button>${f ? '<button class="btn ghost" id="fCancel" type="button">Cancelar</button>' : ''}</div></div>`;
  }
  function bindFeel(date) {
    const e = $('feelEdit'); if (e) e.onclick = () => { feelEditing = date; renderWorkout(); };
    if (!$('feel')) return;
    const sync = () => {
      [['fRpe', 'rpe'], ['fPain', 'pain'], ['fSleep', 'sleep']].forEach(([id, k]) => $(id).querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', String(String(feelDraft[k]) === b.dataset.v))));
      $('fSave').disabled = !(feelDraft.rpe && feelDraft.pain);
    };
    [['fRpe', 'rpe', Number], ['fPain', 'pain', String], ['fSleep', 'sleep', Number]].forEach(([id, k, cast]) => $(id).querySelectorAll('button').forEach(b => b.onclick = () => { feelDraft[k] = cast(b.dataset.v); sync(); }));
    $('fSave').onclick = () => { extra.feel[date] = { rpe: feelDraft.rpe, pain: feelDraft.pain, sleep: feelDraft.sleep || null }; feelEditing = null; persist(); renderAll(); };
    const c = $('fCancel'); if (c) c.onclick = () => { feelEditing = null; renderWorkout(); };
    sync();
  }
  // Sinais de cansaço a partir do que foi registrado nos últimos dias.
  function fatigue() {
    const recent = Object.entries(extra.feel).filter(([d]) => d <= today && d >= addDays(today, -4)).sort((a, b) => a[0].localeCompare(b[0]));
    const why = [];
    const last = recent.slice(-3);
    if (last.length >= 2 && last.reduce((s, [, f]) => s + f.rpe, 0) / last.length >= 8) why.push('esforço muito alto nos últimos treinos');
    const strong = recent.some(([d, f]) => f.pain === 'forte' && d >= addDays(today, -2));
    if (strong) why.push('dor forte');
    else if (recent.filter(([, f]) => f.pain === 'leve').length >= 2) why.push('dor leve repetida');
    if (recent.filter(([, f]) => f.sleep && f.sleep <= 5).length >= 2) why.push('poucas horas de sono');
    // Pelos treinos analisados nos últimos 3 dias: volta de pausa ou treino forte abaixo do alvo com esforço máximo.
    Object.entries(done).filter(([d, v]) => d[0] !== '_' && d <= today && d >= addDays(today, -3) && v && v.analysis).forEach(([d, v]) => {
      const g = gapBefore(d), fe = extra.feel[d];
      if (g != null && g >= 10 && !why.some(w => /sem correr/.test(w))) why.push(`volta depois de ${g} dias sem correr`);
      if (v.analysis.status === 'bad' && ['interval', 'threshold'].includes(v.analysis.type) && fe && fe.rpe >= 8 && !why.some(w => /abaixo do alvo/.test(w))) why.push('treino forte abaixo do alvo mesmo com esforço alto');
    });
    return { why, strong };
  }

  /* ---------- Sugestão de ajuste na tela Hoje ---------- */
  function suggestion() {
    if (!plan) return null;
    // 1) treino-chave dos últimos 3 dias que ficou sem fazer
    for (let i = 1; i <= 3; i++) {
      const dt = addDays(today, -i), d = dayOf(dt);
      if (!d || dt < firstDay() || !isHard(d) || done[dt] || extra.dismiss[dt]) continue;
      const w = plan.weeks.find(x => x.n === d.week);
      const hardAt = x => isHard(dayOf(x));
      const free = w.days.filter(x => x.date >= today && x.date < addDays(raceISO(), -2) && isRunType(x.type) && !isHard(x) && x.type !== 'race' && !done[x.date] && !extra.moves[x.date]);
      const target = d.movedFrom ? null : free.find(x => !hardAt(addDays(x.date, -1)) && !hardAt(addDays(x.date, 1)) && !(done[addDays(x.date, -1)] && isHard(dayOf(addDays(x.date, -1)))));
      return { kind: 'missed', date: dt, day: d, target };
    }
    // 2) cansaço acumulado: aliviar o próximo treino forte
    const f = fatigue();
    if (f.why.length) {
      for (let i = 0; i <= 2; i++) {
        const dt = addDays(today, i), d = dayOf(dt);
        if (d && isHard(d) && !done[dt] && !extra.dismiss['f' + dt]) return { kind: 'fatigue', date: dt, day: d, why: f.why, strong: f.strong };
      }
    }
    return null;
  }
  function renderAdjust() {
    const box = $('adjust');
    const sg = selected === today ? suggestion() : null;
    if (!sg) { box.hidden = true; return; }
    const fmtD = dt => `${WDL[D(dt).getDay()].toLowerCase()}, ${ddmm(dt)}`;
    let html;
    if (sg.kind === 'missed') {
      html = `<span class="eyebrow">Ajuste do plano</span><h3>Ficou faltando: ${esc(sg.day.title)}</h3>` +
        (sg.target ? `<p class="muted">Era um treino-chave de ${fmtD(sg.date)}. Dá para encaixar na ${fmtD(sg.target.date)}, no lugar do treino leve, sem colar em outro treino forte.</p>`
          : `<p class="muted">Era um treino-chave de ${fmtD(sg.date)}. Não há um dia bom nesta semana para encaixar sem colar em outro treino forte. O melhor é pular e seguir a semana.</p>`) +
        `<div class="row-actions">${sg.target ? `<button class="btn" id="adjMove" type="button">Passar para ${WD[D(sg.target.date).getDay()]} ${ddmm(sg.target.date)}</button>` : ''}<button class="btn ${sg.target ? 'ghost' : ''}" id="adjSkip" type="button">Pular este treino</button><button class="btn ghost" id="adjLater" type="button">Agora não</button></div>`;
    } else {
      html = `<span class="eyebrow">Ajuste do plano</span><h3>Sinais de cansaço</h3><p class="muted">Você registrou ${esc(sg.why.join(', '))}. Sugestão: trocar "${esc(sg.day.title)}" de ${fmtD(sg.date)} por um treino leve.${sg.strong ? ' Se a dor continuar, procure uma avaliação antes de voltar aos treinos fortes.' : ''}</p>` +
        `<div class="row-actions"><button class="btn" id="adjSoft" type="button">Trocar por leve</button><button class="btn ghost" id="adjLater" type="button">Manter o treino</button></div>`;
    }
    box.innerHTML = html; box.hidden = false;
    const mv = $('adjMove'); if (mv) mv.onclick = () => { extra.moves[sg.target.date] = sg.day.movedFrom || sg.date; refreshAdjust(); showToast('Treino remarcado.'); };
    const sk = $('adjSkip'); if (sk) sk.onclick = () => { if (sg.day.movedFrom) { delete extra.moves[sg.date]; extra.skips[sg.day.movedFrom] = true; } else extra.skips[sg.date] = true; refreshAdjust(); };
    const so = $('adjSoft'); if (so) so.onclick = () => { extra.soft[sg.date] = true; refreshAdjust(); showToast('Treino trocado por leve.'); };
    $('adjLater').onclick = () => { extra.dismiss[(sg.kind === 'fatigue' ? 'f' : '') + sg.date] = true; persist(); renderAll(); };
  }

  /* ---------- Análise automática pelo Strava ---------- */
  async function autoAnalyze() {
    if (!strava.connected || !plan) return 0;
    const from = addDays(today, -7) > firstDay() ? addDays(today, -7) : firstDay();
    let n = 0;
    for (const d of plan.days) {
      if (d.date < from || d.date > today || done[d.date] || !isRunType(d.type) || extra.dismiss['a' + d.date]) continue;
      const r = runs.filter(x => x.date === d.date).sort((a, b) => b.km - a.km)[0];
      if (!r) continue;
      try {
        const act = await api(`/api/strava/activity?id=${encodeURIComponent(r.stravaId)}`);
        done[d.date] = { at: Date.now(), activityId: act.id, name: act.name, analysis: A.analyze(act, d, { goalSec: goalSec(), distanceKm: distKm(), hr: hrOpt() }), auto: true };
        maybeSetTest(d, done[d.date].analysis);
        n++;
      } catch (e) { if (e.status === 401 || e.status === 429) break; }
      if (n >= 4) break;
    }
    if (n) persist();
    return n;
  }
  let lastAuto = 0;
  async function syncAndAnalyze(quiet, force) {
    if (!strava.connected) return;
    // Ao voltar para o app, confere de novo a conexão e se o webhook avisou de atividade nova.
    if (lastAuto) { await checkStrava(); if (!strava.connected) { renderAll(); return; } }
    lastAuto = Date.now();
    try { await syncRuns(force); } catch (e) { return; }
    const n = await autoAnalyze();
    renderAll();
    if (n) showToast(n === 1 ? '1 treino analisado automaticamente pelo Strava.' : `${n} treinos analisados automaticamente pelo Strava.`);
    else if (!quiet) showToast('Strava sincronizado.');
  }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && Date.now() - lastAuto > 10 * 60 * 1000) syncAndAnalyze(true); });

  /* ---------- FC pessoal: teto do leve e faixa de limiar pelos seus treinos ---------- */
  // Calculado na hora com as corridas guardadas no aparelho (nada é salvo, segue a regra dos 7 dias do Strava).
  let hrCache = null;
  function hrT() {
    if (hrCache) return hrCache;
    Promise.resolve().then(() => { hrCache = null; }); // vale só durante esta renderização
    return (hrCache = hrCalc());
  }
  function hrCalc() {
    const rs = allRuns();
    const peaks = Object.values(done).map(v => v && v.analysis && v.analysis.metrics && v.analysis.metrics.maxHr).filter(Boolean);
    const easyRuns = plan ? rs.filter(r => r.hr && r.km >= 2 && r.sec > 0 && !r.trainer && (dayOf(r.date) || {}).type === 'easy').map(r => ({ hr: r.hr, pace: r.sec / r.km })) : [];
    return A.hrTargets({ hrMax: extra.hrMax, peaks, avgs: rs.filter(r => r.hr && r.km >= 3).map(r => r.hr), easyRuns });
  }
  const hrOpt = () => { const h = hrT(); return { easy: h.easy, thr: h.thr }; };
  // Troca os 145 e 150–165 escritos no plano pelos valores da pessoa.
  function hrFix(txt) {
    if (!txt) return txt;
    const h = hrT(); if (h.easy === 145 && h.thr[0] === 150 && h.thr[1] === 165) return txt;
    return String(txt).replace(/((?:FC|passar de|até ~?)[^\d\n|]{0,14}|≤\s?)145\b/g, `$1${h.easy}`).replace(/150\s?[–-]\s?165/g, `${h.thr[0]}–${h.thr[1]}`).replace(/150 e 165/g, `${h.thr[0]} e ${h.thr[1]}`);
  }

  /* ---------- Zonas de frequência cardíaca ---------- */
  const ZCOL = ['var(--z1)', 'var(--c3)', 'var(--good)', 'var(--c2)', 'var(--bad)'];
  function observedMaxHr() {
    let m = 0;
    Object.values(done).forEach(v => { if (v && v.analysis && v.analysis.metrics && v.analysis.metrics.maxHr) m = Math.max(m, v.analysis.metrics.maxHr); });
    return m >= 150 ? m : null;
  }
  function hrZones() {
    const fromMax = (max, src) => ({ src, max, z: [[.5, .6], [.6, .7], [.7, .8], [.8, .9], [.9, 1]].map(([a, b]) => [Math.round(max * a), Math.round(max * b)]) });
    if (extra.hrMax) return fromMax(extra.hrMax, 'pela FC máxima informada');
    const m = plan && /Z1\s*(\d{2,3})\s*[–-]\s*(\d{2,3})[^\n]*?Z2\s*(\d{2,3})\s*[–-]\s*(\d{2,3})[^\n]*?Z3\s*(\d{2,3})\s*[–-]\s*(\d{2,3})[^\n]*?Z4\s*(\d{2,3})\s*[–-]\s*(\d{2,3})[^\n]*?Z5\s*(\d{2,3})\s*[–-]\s*(\d{2,3})/.exec(plan.raw);
    if (m) { const v = m.slice(1).map(Number); return { src: 'do plano', max: v[9], z: [0, 1, 2, 3, 4].map(i => [v[2 * i], v[2 * i + 1]]) }; }
    const h = hrT();
    if (h.max) return fromMax(h.max, 'pela FC máxima estimada nos seus treinos');
    const o = observedMaxHr();
    return o ? fromMax(o, 'pela maior FC dos seus treinos') : null;
  }
  const zoneOf = (hr, Z) => { for (let i = 0; i < 4; i++) if (hr < Z.z[i][1]) return i; return 4; };
  function zoneTimes(splits, Z) {
    const t = [0, 0, 0, 0, 0];
    (splits || []).forEach(s => { if (s.hr && s.pace) t[zoneOf(s.hr, Z)] += s.pace; });
    return t;
  }
  function zoneBar(t) {
    const tot = t.reduce((a, b) => a + b, 0); if (!tot) return '';
    return `<div class="zbar">${t.map((v, i) => v ? `<i style="width:${(100 * v / tot).toFixed(1)}%;background:${ZCOL[i]}"></i>` : '').join('')}</div>` +
      `<div class="zleg">${t.map((v, i) => !v ? '' : `<span><i style="background:${ZCOL[i]}"></i>Z${i + 1} ${Math.round(100 * v / tot)}%</span>`).join('')}</div>`;
  }
  function renderZones() {
    const box = $('zonesCard'); const Z = hrZones();
    if (!Z) { box.innerHTML = `<div class="card-head"><h2>Zonas de FC</h2></div><p class="muted small">As zonas aparecem quando houver treinos analisados com frequência cardíaca, ou quando você informar sua FC máxima em Ajustes.</p>`; return; }
    const from = addDays(today, -28), t = [0, 0, 0, 0, 0]; let n = 0;
    Object.entries(done).forEach(([d, v]) => { if (d >= from && v && v.analysis && v.analysis.splits) { const z = zoneTimes(v.analysis.splits, Z); if (z.some(Boolean)) { n++; z.forEach((x, i) => { t[i] += x; }); } } });
    const tot = t.reduce((a, b) => a + b, 0), easy = tot ? Math.round(100 * (t[0] + t[1]) / tot) : 0;
    box.innerHTML = `<div class="card-head"><h2>Zonas de FC</h2><span class="muted small">últimos 28 dias</span></div>` +
      (tot ? zoneBar(t) + `<p class="muted small">${n} treino${n > 1 ? 's' : ''} com FC. ${easy}% do tempo em Z1–Z2. Para 5 km, o ideal é 70–80% fácil e o resto forte.${easy < 60 ? ' Seus leves podem estar fortes demais.' : ''}</p>` : '<p class="muted small">Ainda não há treinos analisados com FC nesse período.</p>') +
      `<div class="ztable">${Z.z.map(([a, b], i) => `<span><i style="background:${ZCOL[i]}"></i>Z${i + 1}</span><b>${a}–${b}</b>`).join('')}</div><p class="muted small">Zonas ${esc(Z.src)}.</p>`;
  }
  function renderHr() {
    const Z = hrZones();
    $('hrChip').textContent = Z ? (extra.hrMax ? 'informada' : Z.src === 'do plano' ? 'do plano' : 'estimada') : 'sem dados';
    const h = hrT();
    $('hrText').textContent = (Z ? `Zonas ${Z.src}: ${Z.z.map(([a, b], i) => `Z${i + 1} ${a}–${b}`).join(' · ')}. ` : 'Informe sua FC máxima (de um teste ou do relógio) para calcular as zonas. ') +
      `Nos treinos: leve até ${h.easy} e limiar entre ${h.thr[0]} e ${h.thr[1]} (${h.why}). ${h.custom ? 'Esses valores se ajustam sozinhos conforme chegam treinos novos.' : 'Os valores sobem sozinhos se os seus leves mostrarem que o teto está baixo.'}${extra.hrMax ? '' : ' Para baixar, informe sua FC máxima.'}`;
    if (document.activeElement !== $('hrMax')) $('hrMax').value = extra.hrMax || '';
  }
  $('hrForm').onsubmit = e => {
    e.preventDefault();
    const v = parseInt($('hrMax').value, 10);
    if ($('hrMax').value.trim() && !(v >= 140 && v <= 220)) { showToast('Informe uma FC máxima entre 140 e 220.', true); return; }
    extra.hrMax = v || null; persist(); renderAll(); showToast(v ? 'FC máxima salva.' : 'FC máxima removida.');
  };

  /* ---------- Plano de prova ---------- */
  function racePlan() {
    const dist = distKm(), goal = goalSec();
    const est = estimateAt(today), proj = est ? A.project(est.sec, today, raceISO()) : null;
    let target = goal, note;
    if (!proj) note = 'Sem corridas recentes, o plano usa a sua meta. Ele se ajusta sozinho conforme os treinos forem analisados.';
    else if (proj <= goal) { target = goal - Math.round(dist); note = `Sua projeção (${A.fmtTime(proj)}) está dentro da meta. Mire ${A.fmtTime(target)} para ter uma pequena folga.`; }
    else if (proj - goal <= 60) note = `Sua projeção (${A.fmtTime(proj)}) está perto da meta. Dá para buscar ${A.fmtTime(goal)} se o teste confirmar.`;
    else { target = Math.round(proj / 5) * 5; note = `Hoje a projeção é ${A.fmtTime(proj)}. Largar no ritmo da meta pode te fazer quebrar no meio. Mire ${A.fmtTime(target)} e ajuste depois do teste.`; }
    const n = Math.ceil(dist - 1e-9), segs = [];
    for (let k = 1; k <= n; k++) segs.push(Math.min(1, dist - (k - 1)));
    const off = segs.map((_, i) => i === 0 ? 3 : i === n - 1 ? -3 : i === n - 2 && n > 3 ? -1 : 0);
    const base = (target - off.reduce((s, o, i) => s + o * segs[i], 0)) / dist;
    let acc = 0;
    const rows = segs.map((len, i) => { const pace = base + off[i]; acc += pace * len; return { km: i + 1, len, pace, acc }; });
    return { target, note, rows, proj };
  }
  function planSection(re) {
    if (!plan || !plan.raw) return '';
    const lines = plan.raw.split('\n'); const i = lines.findIndex(l => /^#{2,3}\s/.test(l) && re.test(l));
    if (i < 0) return '';
    const lvl = lines[i].match(/^#+/)[0].length; const out = [];
    for (let j = i + 1; j < lines.length; j++) { const m = lines[j].match(/^(#+)\s/); if (m && m[1].length <= lvl) break; if (/^---\s*$/.test(lines[j])) break; out.push(lines[j]); }
    return out.join('\n').trim();
  }
  const raceDays = () => Math.ceil((D(raceISO()) - D(today)) / 864e5);
  function renderRace() {
    const box = $('raceCard'); if (!plan) { box.innerHTML = ''; return; }
    box.hidden = !runEventPlan(); if (box.hidden) return;
    const r = racePlan(), dist = distKm();
    const show = dist > 10 ? r.rows.filter(x => x.km % 5 === 0 || x.km === r.rows.length) : r.rows;
    const sec = planSection(/estrat[ée]gia de prova/i);
    box.innerHTML = `<div class="card-head"><div><span class="eyebrow">Plano de prova · ${ddmm(raceISO())}</span><h3>Alvo: ${A.fmtTime(r.target)}</h3></div><span class="chip key">${A.fmtPace(r.target / dist)}/km</span></div>` +
      `<p class="muted small">${esc(r.note)}</p>` +
      `<div class="tbl"><table><thead><tr><th>Km</th><th>Ritmo</th><th>Acumulado</th></tr></thead><tbody>${show.map(x => `<tr><td>${x.len < 1 ? `${x.km - 1 + +x.len.toFixed(1)}`.replace('.', ',') : x.km}</td><td>${A.fmtPace(x.pace)}/km</td><td>${A.fmtTime(Math.round(x.acc))}</td></tr>`).join('')}</tbody></table></div>` +
      `<p class="muted small">O relógio costuma marcar um pouco mais que a distância oficial. Mire 3–5 s/km mais rápido do que a tabela no relógio.</p>` +
      `<div class="race-sched"><label for="rStart">Horário da largada<input id="rStart" type="time" value="${raceCfg().start}"></label><button class="btn ghost" id="rmOpen2" type="button">Tela da prova</button></div>` +
      `<details class="race"${raceDays() <= 3 ? ' open' : ''}><summary>Horários do dia</summary>${timelineHtml()}</details>` +
      `<details class="race"${raceDays() <= 3 ? ' open' : ''}><summary>Checklist da véspera e do dia</summary>${raceChecksHtml()}</details>` +
      (sec && window.marked ? `<details class="prose"><summary>Estratégia do seu plano</summary>${window.marked.parse(hrFix(noEmoji(sec)))}</details>` : '');
    bindRaceChecks(box);
    $('rmOpen2').onclick = openRaceMode;
    $('rStart').onchange = () => { const v = $('rStart').value; if (!/^\d{2}:\d{2}$/.test(v)) return; extra.race = { ...raceCfg(), start: v }; persist(); renderAll(); };
  }

  /* ---------- Alimentação e peso ---------- */
  const DIET = ['Proteína em todas as refeições', '2 a 3 litros de água', 'Frutas e verduras no almoço e no jantar', 'Carboidrato antes e depois do treino forte', 'Sem álcool e sem ultraprocessados'];
  function renderDiet() {
    const box = $('dietCard');
    if (!plan) { box.hidden = true; return; }
    const got = extra.diet[today] || [];
    let week = 0; for (let i = 0; i < 7; i++) { const g = extra.diet[addDays(today, -i)] || []; if (g.length >= 4) week++; }
    const lw = extra.weights.slice(-1)[0];
    const weigh = !lw || lw.date <= addDays(today, -7);
    box.innerHTML = `<div class="card-head"><h2>Alimentação de hoje</h2><span class="chip ${got.length >= 4 ? 'good' : ''}">${got.length}/${DIET.length}</span></div>` +
      `<div class="checklist">${DIET.map((t, i) => `<button type="button" class="ck" data-i="${i}" aria-pressed="${got.includes(i)}"><span class="box"></span>${esc(t)}</button>`).join('')}</div>` +
      `<p class="muted small">Últimos 7 dias: ${week} dia${week === 1 ? '' : 's'} com 4 ou mais itens.</p>` +
      (weigh ? `<div class="wdue"><span class="flbl">${lw ? 'Hora da pesagem semanal' : 'Registre seu peso'} <small class="muted">em jejum</small></span><form class="wform" id="wQuick" novalidate><input id="wQuickKg" type="text" inputmode="decimal" placeholder="kg, ex.: 82,4" aria-label="Peso de hoje em kg"><button class="btn" type="submit">Salvar</button></form></div>` : '');
    box.hidden = false;
    box.querySelectorAll('.ck').forEach(b => b.onclick = () => {
      const i = +b.dataset.i, cur = new Set(extra.diet[today] || []);
      cur.has(i) ? cur.delete(i) : cur.add(i);
      extra.diet[today] = [...cur].sort(); persist(); renderDiet();
    });
    const wq = $('wQuick'); if (wq) wq.onsubmit = e => { e.preventDefault(); saveWeight($('wQuickKg').value); };
  }
  function saveWeight(txt) {
    const v = parseFloat(String(txt).replace(',', '.'));
    if (!(v >= 30 && v <= 250)) { showToast('Informe o peso em kg, como 82,4.', true); return; }
    extra.weights = extra.weights.filter(w => w.date !== today).concat({ date: today, kg: Math.round(v * 10) / 10 }).sort((a, b) => a.date.localeCompare(b.date));
    persist(); renderWeight(); renderDiet(); showToast('Peso registrado.');
  }
  const fmtKg = v => v.toFixed(1).replace('.', ',');
  function renderWeight() {
    const box = $('weightCard'); const W = extra.weights;
    const last = W[W.length - 1], first = W[0];
    let chart = '';
    if (W.length >= 2) {
      const pts = W.slice(-12), lo = Math.min(...pts.map(p => p.kg)) - 0.5, hi = Math.max(...pts.map(p => p.kg)) + 0.5;
      const X = i => 10 + i * (280 / Math.max(1, pts.length - 1)), Y = v => 8 + (hi - v) / (hi - lo) * 64;
      chart = `<svg class="spark" viewBox="0 0 300 80" aria-hidden="true"><path d="${pts.map((p, i) => `${i ? 'L' : 'M'}${X(i).toFixed(1)},${Y(p.kg).toFixed(1)}`).join(' ')}" fill="none" stroke="var(--c1)" stroke-width="2.5" stroke-linejoin="round"/>${pts.map((p, i) => `<circle cx="${X(i).toFixed(1)}" cy="${Y(p.kg).toFixed(1)}" r="3.5" fill="var(--card)" stroke="var(--c1)" stroke-width="2"/>`).join('')}</svg>`;
    }
    const diff = last && first && last !== first ? last.kg - first.kg : null;
    box.innerHTML = `<div class="card-head"><h2>Peso</h2>${last ? `<span class="chip">${fmtKg(last.kg)} kg</span>` : ''}</div>` +
      (diff != null ? `<p class="muted small">${diff <= 0 ? 'Menos' : 'Mais'} ${fmtKg(Math.abs(diff))} kg desde ${ddmm(first.date)}. Cada kg a menos vale ~4–6 s/km na corrida.</p>` : '<p class="muted small">Pese-se 1× por semana, em jejum, no mesmo dia e horário.</p>') +
      chart +
      `<form class="wform" id="wForm" novalidate><input id="wKg" type="text" inputmode="decimal" placeholder="Peso de hoje (kg)" aria-label="Peso de hoje em kg"><button class="btn" type="submit">Salvar</button></form>` +
      (W.length ? `<div class="wlist">${W.slice(-5).reverse().map(w => `<span>${ddmm(w.date)}</span><b>${fmtKg(w.kg)} kg</b><button type="button" class="linkbtn" data-del="${w.date}" aria-label="Apagar">apagar</button>`).join('')}</div>` : '');
    $('wForm').onsubmit = e => { e.preventDefault(); saveWeight($('wKg').value); };
    box.querySelectorAll('[data-del]').forEach(b => b.onclick = () => { extra.weights = extra.weights.filter(w => w.date !== b.dataset.del); persist(); renderWeight(); });
  }

  /* ---------- Instalar como app ---------- */
  let installEvt = null;
  window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); installEvt = e; renderInstall(); renderWelcome(); });
  window.addEventListener('appinstalled', () => { installEvt = null; renderInstall(); renderWelcome(); });
  function renderInstall() {
    const standalone = (window.matchMedia && matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true;
    const ios = /iphone|ipad|ipod/i.test(navigator.userAgent);
    $('installChip').textContent = standalone ? 'instalado' : 'no navegador';
    $('installChip').className = standalone ? 'chip good' : 'chip';
    $('installText').textContent = standalone ? 'Você está usando o app instalado. Ele funciona sem internet; o Strava sincroniza quando a conexão voltar.'
      : ios ? 'No iPhone: abra este site no Safari, toque em Compartilhar (quadrado com seta para cima) e depois em "Adicionar à Tela de Início". No app instalado, conecte o Strava de novo e use o backup para levar seus dados.'
      : installEvt ? 'Instale o PacePro na tela inicial: ele abre em tela cheia e funciona sem internet.'
      : 'No Android, use o menu do Chrome (⋮) e toque em "Instalar app" ou "Adicionar à tela inicial".';
    $('installBtn').hidden = !installEvt || standalone;
    $('installCard').hidden = standalone;
  }
  $('installBtn').onclick = async () => { if (!installEvt) return; installEvt.prompt(); try { await installEvt.userChoice; } catch (e) {} installEvt = null; renderInstall(); };
  if ('serviceWorker' in navigator && location.protocol === 'https:') window.addEventListener('load', () => navigator.serviceWorker.register('/sw.js').then(reg => {
    swReg = reg;
    if (reg.waiting && navigator.serviceWorker.controller) showUpdate();
    reg.addEventListener('updatefound', () => { const w = reg.installing; if (w) w.addEventListener('statechange', () => { if (w.state === 'installed' && navigator.serviceWorker.controller) showUpdate(); }); });
  }).catch(() => {}));

  // Sem zoom de pinça: o Safari do iPhone ignora user-scalable=no, então o gesto é bloqueado aqui.
  ['gesturestart', 'gesturechange'].forEach(t => document.addEventListener(t, e => e.preventDefault(), { passive: false }));

  /* ---------- Notificações ---------- */
  // Os avisos saem do servidor, mesmo com o app fechado. Para isso o aparelho manda os próximos dias do plano
  // (data, título e tipo), a próxima prova e os dias marcados como feitos. Nada do Strava vai junto.
  // pp.push (só neste aparelho) = { on, prefs, key: chave do servidor usada na inscrição, sent: último envio, at }
  const PUSH_DEF = { treino: true, prova: true, kit: true, perdido: true, strava: true };
  let push = { key: null, configured: null, busy: false };
  const pushMeta = () => store.get('pp.push', {}) || {};
  const pushPrefs = () => ({ ...PUSH_DEF, ...(pushMeta().prefs || {}) });
  const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window && location.protocol === 'https:';
  const isIOS = () => /iphone|ipad|ipod/i.test(navigator.userAgent);
  const isStandalone = () => (window.matchMedia && matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true;
  const swReady = () => Promise.race([navigator.serviceWorker.ready, new Promise((_, no) => setTimeout(() => no(new Error('O app ainda está carregando. Tente de novo em alguns segundos.')), 8000))]);
  const u8 = b => { const s = atob(b.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - b.length % 4) % 4)); return Uint8Array.from(s, c => c.charCodeAt(0)); };
  const plain = s => String(s || '').replace(/[*_`#>|]/g, '').replace(/\s+/g, ' ').trim();
  const hashStr = s => { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return String(h); };
  const jsonPost = (path, body) => api(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  function pushPayload(sub) {
    const days = plan ? plan.days.filter(d => d.date >= addDays(today, -2) && d.date <= addDays(today, 21)).map(d => {
      const gymOnly = d.type === 'rest' && d.gym && !d.movedTo && !d.skipped;
      return { d: d.date, t: gymOnly ? `Musculação ${d.gym}` : d.title + (d.seconds || []).map(y => ` + ${TYPE_LABEL[y.type] || 'treino'}`).join(''), x: gymOnly ? 'Sessão de musculação do plano. Toque para ver os exercícios.' : hrFix(plain(d.rua)), ty: gymOnly ? 'gym' : d.type, k: isHard(d) };
    }) : [];
    const r = allRaces().find(x => x.date >= today);
    const race = r ? { d: r.date, n: r.id === 'plan' ? '' : r.name } : null;
    const doneDays = Object.keys(done).filter(k => k[0] !== '_' && done[k] && k >= addDays(today, -3)).sort();
    const kits = (extra.races || []).filter(x => x.kitDate && x.kitDate >= today).map(x => ({ d: x.kitDate, n: x.name, p: x.kitPlace || '' }));
    return { sub: sub.toJSON(), prefs: pushPrefs(), days, race, done: doneDays, kits };
  }
  // Roda uma etapa e, se falhar, diz qual foi. Falha de rede (ex.: "Load failed" no iPhone) é tentada mais uma vez.
  async function step(name, fn) {
    const net = e => e && e.name === 'TypeError' && !e.status;
    try { return await fn(); }
    catch (e) {
      if (net(e)) { await new Promise(r => setTimeout(r, 1200)); try { return await fn(); } catch (e2) { e = e2; } }
      const msg = net(e) ? 'a conexão caiu' : (e && e.message) || 'erro desconhecido';
      throw Object.assign(new Error(`Não consegui ${name}: ${msg}.`), { status: e && e.status, net: net(e) });
    }
  }
  // Inscreve este aparelho (se preciso) e manda os dados dos lembretes. force: manda mesmo sem mudança.
  async function pushSync(force) {
    if (!pushSupported() || Notification.permission !== 'granted' || !pushMeta().on) return;
    const reg = await swReady();
    if (!push.key) { const j = await step('buscar a chave no servidor', () => api('/api/push')); push.configured = !!j.configured; push.key = j.publicKey || null; }
    if (!push.key) throw new Error('As notificações ainda não foram configuradas neste site.');
    let sub = await reg.pushManager.getSubscription();
    const m = pushMeta();
    // A chave do servidor mudou: refaz a inscrição com a nova.
    if (sub && m.key && m.key !== push.key) { await sub.unsubscribe().catch(() => {}); sub = null; }
    if (!sub) sub = await step('inscrever o aparelho', () => reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: u8(push.key) }));
    const body = pushPayload(sub), h = hashStr(JSON.stringify(body) + (strava.connected ? (strava.athlete && strava.athlete.id) || 's' : ''));
    if (!force && m.key === push.key && m.sent === h && Date.now() - (m.at || 0) < 864e5) return;
    await step('salvar a inscrição no servidor', () => jsonPost('/api/push', body));
    store.set('pp.push', { ...pushMeta(), key: push.key, sent: h, at: Date.now() });
  }
  // Manda as mudanças do plano alguns segundos depois de salvar (var e function: pode ser chamada antes desta linha).
  var pushTimer = null;
  function pushLater() { clearTimeout(pushTimer); pushTimer = setTimeout(() => pushSync(false).catch(() => {}), 4000); }
  function renderPush() {
    const card = $('pushCard'); if (!card) return;
    const sup = pushSupported(), perm = sup ? Notification.permission : 'unsupported', m = pushMeta();
    const on = sup && !!m.on && perm === 'granted', p = pushPrefs();
    const chip = $('pushChip');
    chip.textContent = on ? 'ligadas' : perm === 'denied' ? 'bloqueadas' : 'desligadas';
    chip.className = on ? 'chip good' : perm === 'denied' ? 'chip warn' : 'chip';
    const iosWeb = isIOS() && !isStandalone();
    $('pushText').textContent = !sup && iosWeb ? 'No iPhone, as notificações só funcionam com o PacePro instalado na tela de início (veja "App no celular"). Depois, abra o app pela tela de início e ative aqui.'
      : !sup ? 'Este navegador não recebe notificações. Use o Chrome no Android ou o app instalado no iPhone.'
      : push.configured === false ? 'As notificações ainda não foram configuradas neste site (falta o banco de dados no Vercel).'
      : perm === 'denied' ? 'As notificações estão bloqueadas para o PacePro. Libere nas configurações do navegador ou do celular e toque em Ativar de novo.'
      : m.on && perm !== 'granted' ? 'O aparelho tirou a permissão de notificações do PacePro. Toque em Ativar notificações para ligar de novo.'
      : on ? 'Os avisos chegam neste aparelho mesmo com o app fechado. Escolha quais quer receber:'
      : 'Receba o treino do dia, a contagem para a prova e o aviso quando um treino novo chegar do Strava.';
    $('pushOpts').hidden = !on;
    card.querySelectorAll('[data-push]').forEach(c => { c.checked = !!p[c.dataset.push]; });
    const sc = $('pStrava');
    sc.disabled = !strava.connected;
    sc.parentElement.lastChild.textContent = strava.connected ? ' Treino novo no Strava' : ' Treino novo no Strava (conecte o Strava)';
    $('pushOn').hidden = on || !sup || push.configured === false;
    $('pushOn').disabled = push.busy;
    $('pushTest').hidden = !on; $('pushTest').disabled = push.busy;
    $('pushOff').hidden = !on;
  }
  $('pushOn').onclick = async () => {
    if (!pushSupported()) { renderPush(); return; }
    track('notificacoes-clique-ativar');
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') { renderPush(); showToast('Sem permissão para notificações. Libere nas configurações do navegador.', true); return; }
    store.set('pp.push', { ...pushMeta(), on: true });
    push.busy = true; renderPush();
    try { await pushSync(true); showToast('Notificações ativadas.'); track('notificacoes-ativadas'); }
    catch (e) { store.set('pp.push', { ...pushMeta(), on: false }); showToast(e.message || 'Não consegui ativar as notificações.', true); }
    push.busy = false; renderPush();
  };
  $('pushOff').onclick = async () => {
    store.set('pp.push', { ...pushMeta(), on: false, sent: null });
    renderPush();
    try {
      const reg = await swReady(), sub = await reg.pushManager.getSubscription();
      if (sub) { await jsonPost('/api/push?a=off', { endpoint: sub.endpoint }).catch(() => {}); await sub.unsubscribe(); }
    } catch (e) {}
    showToast('Notificações desativadas neste aparelho.');
  };
  $('pushTest').onclick = async () => {
    push.busy = true; renderPush();
    try {
      await pushSync(false);
      const sub = await (await swReady()).pushManager.getSubscription();
      if (!sub) throw new Error('Este aparelho perdeu a inscrição. Toque em Desativar e depois em Ativar notificações.');
      const test = () => jsonPost('/api/push?a=test', { sub: { endpoint: sub.endpoint } });
      // O servidor não tem mais esta inscrição: manda de novo e repete o teste.
      try { await test(); } catch (e) { if (e.status !== 404) throw e; await pushSync(true); await test(); }
      showToast('Teste enviado. Deve chegar em alguns segundos.');
    } catch (e) {
      // Falha de rede no teste: o envio pode ter dado certo mesmo assim.
      showToast(e && e.name === 'TypeError' ? 'A conexão caiu durante o teste. Veja se a notificação chegou; se não, tente de novo.' : e.message, true);
    }
    push.busy = false; renderPush();
  };
  document.querySelectorAll('[data-push]').forEach(c => c.onchange = () => {
    store.set('pp.push', { ...pushMeta(), prefs: { ...pushPrefs(), [c.dataset.push]: c.checked } });
    pushSync(true).catch(e => showToast(e.message, true));
  });

  /* ---------- Caixa de notificações (sininho no topo) ---------- */
  // O service worker guarda cada notificação recebida no IndexedDB deste aparelho. Aqui dá para ler, apagar e limpar.
  let inbox = [];
  function inboxDb() {
    return new Promise((ok, no) => {
      if (!window.indexedDB) return no(new Error('sem IndexedDB'));
      const r = indexedDB.open('pacepro', 1);
      r.onupgradeneeded = () => { if (!r.result.objectStoreNames.contains('inbox')) r.result.createObjectStore('inbox', { keyPath: 'id' }); };
      r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error);
    });
  }
  // fn recebe o objectStore. Devolve o resultado do pedido (se houver) quando a transação termina.
  async function inboxTx(mode, fn) {
    const db = await inboxDb();
    try {
      return await new Promise((ok, no) => {
        const tx = db.transaction('inbox', mode), req = fn(tx.objectStore('inbox'));
        tx.oncomplete = () => ok(req && req.result); tx.onerror = () => no(tx.error);
      });
    } finally { db.close(); }
  }
  const INBOX_DAYS = 30;
  async function loadInbox() {
    try {
      const all = (await inboxTx('readonly', s => s.getAll())) || [];
      const old = all.filter(n => Date.now() - n.at > INBOX_DAYS * 864e5);
      if (old.length) await inboxTx('readwrite', s => { old.forEach(n => s.delete(n.id)); });
      inbox = all.filter(n => !old.includes(n)).sort((a, b) => b.at - a.at).slice(0, 100);
    } catch (e) { inbox = []; }
    renderBell();
    if (!$('inbox').hidden) renderInbox();
  }
  function renderBell() {
    const n = inbox.filter(x => !x.read).length, c = $('bellCount');
    c.hidden = !n; c.textContent = n > 9 ? '9+' : String(n);
    $('bellBtn').setAttribute('aria-label', n ? `Notificações, ${n} não lida${n > 1 ? 's' : ''}` : 'Notificações');
  }
  function whenTxt(at) {
    const min = Math.round((Date.now() - at) / 60000);
    if (min < 1) return 'agora';
    if (min < 60) return `há ${min} min`;
    const d = isoLocal(new Date(at)), hm = new Date(at).toLocaleTimeString('pt-BR', { timeZone: TZ, hour: '2-digit', minute: '2-digit' });
    return d === today ? `hoje, ${hm}` : d === addDays(today, -1) ? `ontem, ${hm}` : `${ddmm(d)}, ${hm}`;
  }
  function renderInbox() {
    const box = $('inboxList');
    $('inboxActs').hidden = !inbox.length;
    $('inboxReadAll').hidden = !inbox.some(x => !x.read);
    if (!inbox.length) {
      const on = pushSupported() && pushMeta().on && Notification.permission === 'granted';
      box.innerHTML = `<div class="inbox-empty"><p class="muted">Nenhuma notificação por aqui.</p>${on ? '' : '<a class="btn ghost sm" href="#ajustes" data-inbox-go>Ativar notificações</a>'}</div>`;
    } else {
      box.innerHTML = inbox.map(n => `<div class="nitem${n.read ? ' read' : ''}"><i class="ndot" aria-hidden="true"></i><button class="nopen" type="button" data-nopen="${esc(n.id)}"><span class="nt">${esc(n.title)}</span>${n.body ? `<span class="nb">${esc(n.body)}</span>` : ''}<span class="nw">${whenTxt(n.at)}${n.read ? '' : ' · não lida'}</span></button><button class="round sm ndel" type="button" data-ndel="${esc(n.id)}" aria-label="Apagar notificação">×</button></div>`).join('');
    }
    box.querySelectorAll('[data-inbox-go]').forEach(a => a.onclick = () => { closeInbox(); setTimeout(() => { const c = $('pushCard'); if (c) c.scrollIntoView({ block: 'start' }); }, 80); });
    box.querySelectorAll('[data-nopen]').forEach(b => b.onclick = async () => {
      const n = inbox.find(x => x.id === b.dataset.nopen); if (!n) return;
      if (!n.read) { n.read = true; try { await inboxTx('readwrite', s => s.put(n)); } catch (e) {} }
      closeInbox(); renderBell();
      const h = /#(\w+)/.exec(n.url || ''); if (h && VIEWS.includes(h[1])) { location.hash = h[1]; if (h[1] === 'hoje') { selected = today; renderAll(); } }
    });
    box.querySelectorAll('[data-ndel]').forEach(b => b.onclick = async () => {
      inbox = inbox.filter(x => x.id !== b.dataset.ndel);
      try { await inboxTx('readwrite', s => s.delete(b.dataset.ndel)); } catch (e) {}
      renderInbox(); renderBell();
    });
  }
  function openInbox() {
    $('inbox').hidden = false; $('bellBtn').setAttribute('aria-expanded', 'true');
    renderInbox(); loadInbox(); track('notificacoes-caixa');
    setTimeout(() => $('inboxClose').focus(), 30);
  }
  function closeInbox() { if ($('inbox').hidden) return; $('inbox').hidden = true; $('bellBtn').setAttribute('aria-expanded', 'false'); $('bellBtn').focus(); }
  $('bellBtn').onclick = () => $('inbox').hidden ? openInbox() : closeInbox();
  $('inboxClose').onclick = closeInbox;
  $('inbox').addEventListener('click', e => { if (e.target === $('inbox')) closeInbox(); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') closeInbox(); });
  $('inboxReadAll').onclick = async () => {
    inbox.forEach(n => { n.read = true; });
    try { await inboxTx('readwrite', s => { inbox.forEach(n => s.put(n)); }); } catch (e) {}
    renderInbox(); renderBell();
  };
  $('inboxClear').onclick = async () => {
    const b = $('inboxClear');
    if (!b.dataset.armed) { b.dataset.armed = '1'; b.textContent = 'Toque de novo para limpar'; setTimeout(() => { delete b.dataset.armed; b.textContent = 'Limpar tudo'; }, 4000); return; }
    delete b.dataset.armed; b.textContent = 'Limpar tudo';
    inbox = [];
    try { await inboxTx('readwrite', s => s.clear()); } catch (e) {}
    renderInbox(); renderBell(); showToast('Notificações apagadas.');
  };
  if ('serviceWorker' in navigator) navigator.serviceWorker.addEventListener('message', e => { if (e.data && e.data.type === 'inbox') loadInbox(); });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') loadInbox(); });
  loadInbox();

  /* ---------- Ritmos recalculados pelo teste ---------- */
  const PG = window.PlanGenerator;
  const fmtP5 = s => { s = Math.round(s / 5) * 5; return `${Math.floor(s / 60)}'${pad(s % 60)}"`; };
  function testPaces() {
    const t = extra.test; if (!t || !t.sec5k || !PG) return null;
    const vdot = PG.vdotFrom(5000, t.sec5k);
    return { vdot, p: PG.paces(vdot) };
  }
  // Ajusta os treinos fortes depois do teste: troca os ritmos do texto pelos novos.
  function applyTestPaces(d, d0) {
    const tp = testPaces();
    if (!tp || d.date <= extra.test.date || !['threshold', 'interval'].includes(d.type) || d.softened) return d;
    const want = Math.round((d.type === 'threshold' ? tp.p.threshold : tp.p.interval) / 5) * 5;
    const first = /(\d{1,2})'(\d{2})"/.exec(d.rua || '');
    const base = d.targetPace || (first ? +first[1] * 60 + +first[2] : null);
    if (!base) return { ...d, targetPace: Math.round(want / 5) * 5, paceNew: true };
    const f = Math.min(1.15, Math.max(0.88, want / base));
    if (Math.abs(f - 1) < 0.01) return d;
    // Com ritmo-alvo: troca só os ritmos "/km". Sem ritmo-alvo (ex.: "no ritmo da tabela"): troca também os tempos de cada tiro.
    const re = d.targetPace ? /(\d{1,2})'(\d{2})"\/km/g : /(\d{1,2})'(\d{2})"(\/km)?/g;
    const sp = s => s.replace(re, (m, a, b, k) => `${d.targetPace || k ? fmtP5((+a * 60 + +b) * f) : A.fmtPace(Math.round((+a * 60 + +b) * f))}${d.targetPace || k ? '/km' : ''}`);
    const kmh = s => s.replace(/\b(\d{1,2}),(\d)\b/g, (m, a, b) => { const v = parseFloat(`${a}.${b}`); return v >= 6 ? (v / f).toFixed(1).replace('.', ',') : m; });
    return { ...d, rua: sp(d.rua), title: sp(d.title), esteira: kmh(d.targetPace ? (d.esteira || '') : sp(d.esteira || '')), targetPace: Math.round(base * f / 5) * 5, paceFrom: d0.targetPace || null, paceNew: !d0.targetPace };
  }
  const riegel5k = (sec, km) => sec * Math.pow(5 / km, 1.06);
  function maybeSetTest(day, an) {
    if (!day || day.type !== 'test' || !an || !an.metrics || an.metrics.distKm < 2.5) return;
    extra.test = { date: day.date, sec5k: Math.round(riegel5k(an.metrics.time, an.metrics.distKm)), auto: true };
    applyAdjust();
    showToast('Teste registrado: os ritmos das próximas semanas foram atualizados.');
  }
  function renderTest() {
    const box = $('testCard'); if (!plan) { box.innerHTML = ''; return; }
    const tp = testPaces(), t = extra.test;
    const testDay = plan.days.find(d => d.type === 'test');
    box.innerHTML = `<div class="card-head"><h2>Teste de 5 km</h2>${t ? `<span class="chip good">${A.fmtTime(t.sec5k)}</span>` : testDay ? `<span class="chip">${ddmm(testDay.date)}</span>` : ''}</div>` +
      (tp ? `<p class="muted small">Ritmos atualizados a partir do teste de ${ddmm(t.date)}. Os treinos de limiar e intervalado depois dessa data já usam os novos ritmos.</p>` +
        `<div class="ztable"><span>Leve</span><b>${fmtP5(tp.p.easySlow)}–${fmtP5(tp.p.easyFast)}</b><span>Limiar</span><b>${fmtP5(tp.p.threshold)}</b><span>Intervalado</span><b>${fmtP5(tp.p.interval)}</b><span>Tiros curtos</span><b>${fmtP5(tp.p.rep)}</b></div>` +
        `<p class="muted small">Previsão: 5 km em ${A.fmtTime(PG.raceTime(tp.vdot, 5000))} · 10 km em ${A.fmtTime(PG.raceTime(tp.vdot, 10000))}.</p>`
        : `<p class="muted small">${testDay ? `Quando você fizer o teste (${WDL[D(testDay.date).getDay()].toLowerCase()}, ${ddmm(testDay.date)}), o app atualiza sozinho os ritmos das semanas seguintes.` : 'Registre o tempo de um teste de 5 km para atualizar os ritmos dos treinos.'} Também dá para digitar o tempo aqui.</p>`) +
      `<form class="wform" id="testForm" novalidate><input id="testTime" type="text" inputmode="numeric" placeholder="Tempo nos 5 km (ex.: 32:40)" aria-label="Tempo do teste"><button class="btn ghost" type="submit">Salvar</button></form>` +
      (t ? '<button class="linkbtn" id="testClear" type="button">Voltar aos ritmos do plano</button>' : '');
    $('testForm').onsubmit = e => {
      e.preventDefault();
      const s = toSec($('testTime').value);
      if (!s || s < 900 || s > 3600) { showToast('Escreva o tempo como 32:40.', true); return; }
      extra.test = { date: testDay && testDay.date <= today ? testDay.date : today, sec5k: s };
      refreshAdjust(); showToast('Ritmos atualizados.');
    };
    const c = $('testClear'); if (c) c.onclick = () => { extra.test = null; refreshAdjust(); };
  }

  /* ---------- Clima ---------- */
  const WX_DEF = { lat: -3.7319, lon: -38.5267, name: 'Fortaleza', hour: 6 };
  const wxCfg = () => ({ ...WX_DEF, ...(extra.wx || {}) });
  let wxData = null, wxLoading = false;
  async function loadWx(force) {
    const c = wxCfg(), key = `${c.lat.toFixed(2)},${c.lon.toFixed(2)}`;
    const cached = store.get(userKey('wx'), null);
    if (!force && cached && cached.key === key && Date.now() - cached.at < 3 * 3600e3) { wxData = cached; return; }
    if (wxLoading) return; wxLoading = true;
    try {
      const u = `https://api.open-meteo.com/v1/forecast?latitude=${c.lat}&longitude=${c.lon}&hourly=temperature_2m,relative_humidity_2m,dew_point_2m,apparent_temperature,precipitation_probability&timezone=America%2FFortaleza&past_days=2&forecast_days=16`;
      const r = await fetch(u); if (!r.ok) throw new Error();
      const j = await r.json();
      wxData = { key, at: Date.now(), h: j.hourly };
      store.set(userKey('wx'), wxData);
    } catch (e) { wxData = cached || null; }
    wxLoading = false;
  }
  function wxAt(date) {
    if (!wxData || !wxData.h) return null;
    const c = wxCfg(), i = wxData.h.time.indexOf(`${date}T${pad(c.hour)}:00`);
    if (i < 0) return null;
    const g = k => wxData.h[k] ? wxData.h[k][i] : null;
    return { t: g('temperature_2m'), rh: g('relative_humidity_2m'), dp: g('dew_point_2m'), feel: g('apparent_temperature'), rain: g('precipitation_probability') };
  }
  // Ajuste de ritmo pelo calor: soma de temperatura e ponto de orvalho em °F.
  function heatPct(w) {
    if (!w || w.t == null || w.dp == null) return 0;
    const s = (w.t * 9 / 5 + 32) + (w.dp * 9 / 5 + 32);
    const tbl = [[100, 0], [110, 0.25], [120, 0.75], [130, 1.5], [140, 2.5], [150, 3.75], [160, 5.25], [170, 7], [180, 9]];
    let pct = 0; for (const [lim, v] of tbl) if (s > lim) pct = v;
    return s > 180 ? 10 : pct;
  }
  function wxBlock(day) {
    const w = wxAt(day.date); if (!w) return '';
    const pct = heatPct(w), c = wxCfg();
    const add = day.targetPace ? Math.round(day.targetPace * pct / 100) : 0;
    const note = pct === 0 ? 'Clima bom para correr.' : add ? `Calor: corra uns ${add} s/km mais devagar que o alvo (${A.fmtPace(day.targetPace + add)}/km) e beba água.` : pct >= 3 ? 'Calor forte: vá pela FC e não pelo ritmo, e leve água.' : 'Um pouco de calor: vá pela FC e hidrate bem.';
    return `<div class="blk wx"><span class="k">Clima às ${c.hour}h${c.name ? ' · ' + esc(c.name) : ''}</span><span class="wxl"><b>${Math.round(w.t)}°</b> sensação ${Math.round(w.feel)}° · umidade ${Math.round(w.rh)}%${w.rain >= 30 ? ` · chuva ${w.rain}%` : ''}</span><p class="note">${note}</p></div>`;
  }
  function renderWxSettings() {
    const c = wxCfg(), sel = $('wxHour');
    if (!sel.options.length) for (let h = 4; h <= 21; h++) sel.add(new Option(`Treino às ${h}h`, h));
    sel.value = c.hour;
    $('wxChip').textContent = c.name || 'local';
    $('wxText').textContent = `Previsão de ${c.name || 'sua localização'} no horário do treino, com ajuste do ritmo pelo calor.`;
  }
  // Nome da cidade a partir das coordenadas (serviços gratuitos, sem chave).
  async function placeName(lat, lon) {
    const get = async (u, pick) => { try { const r = await fetch(u, { headers: { Accept: 'application/json' } }); return r.ok ? pick(await r.json()) : null; } catch { return null; } };
    const join = (a, b) => [a, b].filter(Boolean).filter((v, i, x) => x.indexOf(v) === i).join(', ') || null;
    return await get(`https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${lat}&longitude=${lon}&localityLanguage=pt`,
        j => join(j.city || j.locality, (j.principalSubdivisionCode || '').split('-')[1] || j.principalSubdivision))
      || await get(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat}&lon=${lon}&zoom=10&accept-language=pt-BR`,
        j => { const a = j.address || {}; return join(a.city || a.town || a.village || a.municipality, (a['ISO3166-2-lvl4'] || '').split('-')[1] || a.state); });
  }
  $('wxHour').onchange = () => { extra.wx = { ...wxCfg(), hour: +$('wxHour').value }; persist(); renderAll(); };
  $('wxLoc').onclick = () => {
    if (!navigator.geolocation) { showToast('Seu navegador não informa a localização.', true); return; }
    $('wxLoc').disabled = true;
    navigator.geolocation.getCurrentPosition(async p => {
      const lat = +p.coords.latitude.toFixed(3), lon = +p.coords.longitude.toFixed(3);
      const name = await placeName(lat, lon);
      extra.wx = { ...wxCfg(), lat, lon, name: name || 'sua localização' };
      persist(); await loadWx(true); $('wxLoc').disabled = false; renderAll(); showToast(name ? `Localização salva: ${name}.` : 'Localização salva.');
    }, () => { $('wxLoc').disabled = false; showToast('Não consegui pegar a localização.', true); }, { timeout: 10000 });
  };

  /* ---------- Volume semanal e risco de lesão ---------- */
  const monday = s => addDays(s, -((D(s).getDay() + 6) % 7));
  function kmBetween(a, b) { return allRuns().filter(r => r.date >= a && r.date <= b).reduce((s, r) => s + r.km, 0); }
  function renderVolume() {
    const box = $('volCard'), rs = allRuns();
    if (!rs.length) { box.innerHTML = `<div class="card-head"><h2>Volume semanal</h2></div><p class="muted small">Aparece quando houver corridas do Strava.</p>`; return; }
    const m0 = monday(today), weeks = [];
    for (let i = 7; i >= 0; i--) { const a = addDays(m0, -7 * i); weeks.push({ a, km: kmBetween(a, addDays(a, 6)), cur: i === 0 }); }
    const acute = kmBetween(addDays(today, -6), today), chronic = kmBetween(addDays(today, -27), today) / 4;
    const ratio = chronic > 0.5 ? acute / chronic : null;
    const max = Math.max(5, ...weeks.map(w => w.km));
    const bw = 300 / weeks.length;
    let svg = weeks.map((w, i) => { const h = 70 * w.km / max; return `<rect x="${(i * bw + 6).toFixed(1)}" y="${(84 - h).toFixed(1)}" width="${(bw - 12).toFixed(1)}" height="${Math.max(2, h).toFixed(1)}" rx="5" fill="${w.cur ? 'var(--c2)' : 'var(--c1)'}" opacity="${w.cur ? 1 : .85}"/><text x="${(i * bw + bw / 2).toFixed(1)}" y="${(80 - h).toFixed(1)}" text-anchor="middle" font-size="10" font-weight="700" fill="var(--fg)">${w.km ? w.km.toFixed(0) : ''}</text><text x="${(i * bw + bw / 2).toFixed(1)}" y="98" text-anchor="middle" font-size="9.5" fill="var(--muted)">${w.cur ? 'esta' : ddmm(w.a)}</text>`; }).join('');
    let tone = '', msg;
    if (ratio == null) msg = 'Ainda há pouco histórico para comparar.';
    else if (ratio > 1.5) { tone = 'bad'; msg = `Os últimos 7 dias tiveram ${acute.toFixed(1).replace('.', ',')} km, ${Math.round((ratio - 1) * 100)}% acima da sua média do mês. Risco maior de lesão: segure o volume nesta semana.`; }
    else if (ratio > 1.3) { tone = 'warn'; msg = `Volume subindo rápido (${Math.round((ratio - 1) * 100)}% acima da média do mês). Mantenha os leves bem leves e durma bem.`; }
    else if (ratio < 0.8) msg = 'Volume abaixo da sua média do mês. Normal em semana leve ou de prova.';
    else { tone = 'good'; msg = 'Volume na zona segura: perto da sua média do mês.'; }
    box.innerHTML = `<div class="card-head"><h2>Volume semanal</h2><span class="chip ${tone}">${ratio ? 'carga ' + ratio.toFixed(2).replace('.', ',') : 'km'}</span></div>` +
      `<svg class="vol" viewBox="0 0 300 102" role="img" aria-label="Quilômetros por semana">${svg}</svg>` +
      `<p class="msg ${tone}">${msg}</p><p class="muted small">Carga = km dos últimos 7 dias ÷ média semanal dos últimos 28. Entre 0,8 e 1,3 é a faixa mais segura.</p>`;
  }

  /* ---------- Resumo da semana ---------- */
  let sumWeek = null;
  function weekSummary(w) {
    const a = w.dates[0], b = w.dates[w.dates.length - 1];
    const runsW = allRuns().filter(r => r.date >= a && r.date <= b);
    const km = runsW.reduce((s, r) => s + r.km, 0), sec = runsW.reduce((s, r) => s + r.sec, 0);
    const planned = w.days.filter(x => isRunType(x.type) && x.type !== 'race'), runDone = planned.filter(x => done[x.date]).length;
    const gym = w.days.filter(x => x.gym), gymDone = gym.filter(x => done[x.date]).length;
    const feels = w.dates.map(d => extra.feel[d]).filter(Boolean), rpe = feels.length ? feels.reduce((s, f) => s + f.rpe, 0) / feels.length : null;
    const best = w.dates.map(d => done[d] && done[d].analysis ? { d, a: done[d].analysis } : null).filter(Boolean).sort((x, y) => (x.a.status === 'ok' ? 0 : 1) - (y.a.status === 'ok' ? 0 : 1) || (x.a.estimateSec || 9e9) - (y.a.estimateSec || 9e9))[0];
    const e0 = estimateAt(addDays(a, -1)), e1 = estimateAt(b < today ? b : today);
    const diet = w.dates.filter(d => (extra.diet[d] || []).length >= 4).length;
    const wts = extra.weights.filter(x => x.date <= b), w1 = wts[wts.length - 1], w0 = extra.weights.filter(x => x.date < a).slice(-1)[0];
    return { a, b, km, sec, runDone, runN: planned.length, gymDone, gymN: gym.length, rpe, best, e0, e1, diet, dw: w1 && w0 && w1.date >= a ? w1.kg - w0.kg : null };
  }
  function weekSumHtml(w, compact) {
    const s = weekSummary(w);
    const de0 = s.e0 && s.e1 ? s.e1.sec - s.e0.sec : null, de = de0 != null && Math.abs(de0) >= 5 ? de0 : null;
    const tiles = [
      ['Corridas', `${s.runDone}/${s.runN}`, 'treinos'], ['Distância', s.km.toFixed(1).replace('.', ','), 'km'],
      ['Tempo', s.sec ? A.fmtTime(s.sec) : '–', 'correndo'], ['Estimativa', de == null ? '–' : `${de <= 0 ? '−' : '+'}${A.fmtTime(Math.abs(de))}`, de == null ? (de0 != null ? 'estável' : 'sem dados') : de <= 0 ? 'mais rápido' : 'mais lento']
    ];
    const lines = [];
    if (s.gymN) lines.push(`Musculação: ${s.gymDone} de ${s.gymN} sessões.`);
    if (s.rpe) lines.push(`Esforço médio ${s.rpe.toFixed(1).replace('.', ',')}/10.`);
    if (s.diet) lines.push(`Alimentação: ${s.diet} dia${s.diet > 1 ? 's' : ''} com 4 ou mais itens.`);
    if (s.dw != null) lines.push(`Peso: ${s.dw <= 0 ? '−' : '+'}${Math.abs(s.dw).toFixed(1).replace('.', ',')} kg.`);
    const verdict = s.runN && s.runDone === s.runN ? 'Semana completa. Ótimo trabalho!' : s.runDone >= s.runN - 1 && s.runN ? 'Boa semana, quase tudo cumprido.' : s.b < today ? 'Semana abaixo do planejado. Siga o plano da próxima sem tentar compensar.' : 'Semana em andamento.';
    return `<div class="card-head"><div><span class="eyebrow">Semana ${w.n} · ${ddmm(s.a)} a ${ddmm(s.b)}</span><h3>${esc(verdict)}</h3></div></div>` +
      `<div class="metrics">${tiles.map(([l, v, u]) => `<div class="metric"><span>${l}</span><b>${v}</b><small class="muted">${u}</small></div>`).join('')}</div>` +
      (s.best ? `<p class="small"><b>Destaque:</b> ${esc(dayOf(s.best.d) ? dayOf(s.best.d).title : '')} (${WD[D(s.best.d).getDay()]}) · ${esc(s.best.a.headline)}</p>` : '') +
      (lines.length ? `<p class="muted small">${lines.join(' ')}</p>` : '') +
      (compact ? '<a class="linkbtn" href="#progresso" data-goto="weekSum">Ver detalhes no Progresso ›</a>' : '');
  }
  function renderWeekSum() {
    const box = $('weekSum'); if (!plan) { box.innerHTML = ''; return; }
    const cur = dayOf(today) ? dayOf(today).week : (today < firstDay() ? plan.weeks[0].n : plan.weeks[plan.weeks.length - 1].n);
    if (sumWeek == null || !plan.weeks.find(w => w.n === sumWeek)) sumWeek = cur;
    const w = plan.weeks.find(x => x.n === sumWeek);
    box.innerHTML = `<div class="card-head"><h2>Resumo da semana</h2><div class="hgroup"><button class="round sm" id="wsPrev" type="button" aria-label="Semana anterior"${sumWeek <= plan.weeks[0].n ? ' disabled' : ''}>‹</button><button class="round sm" id="wsNext" type="button" aria-label="Próxima semana"${sumWeek >= cur ? ' disabled' : ''}>›</button></div></div>` + weekSumHtml(w, false);
    $('wsPrev').onclick = () => { sumWeek--; renderWeekSum(); };
    $('wsNext').onclick = () => { sumWeek++; renderWeekSum(); };
    // Na tela Hoje: domingo mostra a semana atual; segunda, a que terminou.
    const home = $('weekSumHome'), dow = D(today).getDay();
    let hw = null;
    if (selected === today && dow === 0 && dayOf(today)) hw = plan.weeks.find(x => x.n === dayOf(today).week);
    if (selected === today && dow === 1) { const y = dayOf(addDays(today, -1)); if (y) hw = plan.weeks.find(x => x.n === y.week); }
    if (hw) { home.innerHTML = weekSumHtml(hw, true); home.hidden = false; bindGoto(home); } else home.hidden = true;
  }

  /* ---------- Calculadora de ritmo ---------- */
  (function calc() {
    const pace = () => toSec($('cPace').value);
    const upd = () => {
      const p = pace(), d = +$('cDist').value;
      $('cTime').textContent = p ? A.fmtTime(Math.round(p * d)) : '–';
      const g = toSec($('cGoal').value);
      $('cNeed').textContent = g ? `${A.fmtPace(g / d)}/km · ${(3600 * d / g).toFixed(1).replace('.', ',')} km/h` : '–';
    };
    $('cPace').oninput = () => { const p = pace(); $('cKmh').value = p ? (3600 / p).toFixed(1).replace('.', ',') : ''; upd(); };
    $('cKmh').oninput = () => { const v = parseFloat($('cKmh').value.replace(',', '.')); if (v > 2 && v < 30) { const p = Math.round(3600 / v); $('cPace').value = `${Math.floor(p / 60)}:${pad(p % 60)}`; } upd(); };
    $('cDist').onchange = upd; $('cGoal').oninput = upd;
  })();

  /* ---------- Cadência e metrônomo ---------- */
  let metro = null;
  function cadenceData() {
    return Object.entries(done).filter(([d, v]) => d[0] !== '_' && v && v.analysis && v.analysis.metrics && v.analysis.metrics.cadence)
      .map(([d, v]) => ({ d, c: v.analysis.metrics.cadence })).sort((a, b) => a.d.localeCompare(b.d));
  }
  function renderCadence() {
    const box = $('cadCard'), pts = cadenceData();
    const avg = pts.length ? Math.round(pts.slice(-5).reduce((s, p) => s + p.c, 0) / Math.min(5, pts.length)) : null;
    const target = avg ? Math.min(180, Math.max(160, Math.round(avg * 1.05 / 2) * 2)) : 166;
    const bpm = extra.metroBpm || target;
    let spark = '';
    if (pts.length >= 2) {
      const ps = pts.slice(-12), lo = Math.min(150, ...ps.map(p => p.c)) - 2, hi = Math.max(182, ...ps.map(p => p.c)) + 2;
      const X = i => 10 + i * 280 / Math.max(1, ps.length - 1), Y = v => 6 + (hi - v) / (hi - lo) * 60;
      spark = `<svg class="spark" viewBox="0 0 300 72" aria-hidden="true"><rect x="0" y="${Y(180)}" width="300" height="${Y(165) - Y(180)}" fill="var(--tint-teal)"/><text x="296" y="${Y(180) + 10}" text-anchor="end" font-size="9" fill="var(--c1)">165–180</text><path d="${ps.map((p, i) => `${i ? 'L' : 'M'}${X(i).toFixed(1)},${Y(p.c).toFixed(1)}`).join(' ')}" fill="none" stroke="var(--c3)" stroke-width="2.5"/>${ps.map((p, i) => `<circle cx="${X(i).toFixed(1)}" cy="${Y(p.c).toFixed(1)}" r="3" fill="var(--card)" stroke="var(--c3)" stroke-width="2"/>`).join('')}</svg>`;
    }
    box.innerHTML = `<div class="card-head"><h2>Cadência</h2>${avg ? `<span class="chip ${avg >= 165 ? 'good' : ''}">${avg} passos/min</span>` : ''}</div>` +
      (avg ? `<p class="muted small">Média dos últimos treinos: ${avg}. ${avg >= 170 ? 'Cadência ótima.' : `Subir aos poucos para ~${target} ajuda a gastar menos energia e reduz o impacto. Passos mais curtos, não mais fortes.`}</p>` : '<p class="muted small">Aparece quando os treinos analisados tiverem cadência (relógio com sensor de passos).</p>') + spark +
      `<div class="metro"><button class="round" id="mMinus" type="button" aria-label="Menos">−</button><div><b id="mBpm">${bpm}</b><small class="muted">passos/min</small></div><button class="round" id="mPlus" type="button" aria-label="Mais">+</button><button class="btn ${metro ? 'ghost' : ''}" id="mToggle" type="button">${metro ? 'Parar' : 'Metrônomo'}</button></div>` +
      `<p class="muted small">Ligue o metrônomo e encaixe um passo em cada batida durante 1 a 2 minutos dos treinos leves.</p>`;
    const setB = v => { extra.metroBpm = Math.min(200, Math.max(140, v)); persist(); $('mBpm').textContent = extra.metroBpm; if (metro) metro.bpm = extra.metroBpm; };
    $('mMinus').onclick = () => setB((extra.metroBpm || bpm) - 2);
    $('mPlus').onclick = () => setB((extra.metroBpm || bpm) + 2);
    $('mToggle').onclick = () => { metro ? stopMetro() : startMetro(extra.metroBpm || bpm); renderCadence(); };
  }
  function startMetro(bpm) {
    const Ctx = window.AudioContext || window.webkitAudioContext; if (!Ctx) { showToast('Seu navegador não toca o metrônomo.', true); return; }
    track('metronomo');
    const ctx = new Ctx(); metro = { ctx, bpm, next: ctx.currentTime + 0.1, n: 0 };
    const tick = () => {
      while (metro && metro.next < ctx.currentTime + 0.2) {
        const o = ctx.createOscillator(), g = ctx.createGain();
        o.frequency.value = metro.n % 2 ? 880 : 1320; g.gain.setValueAtTime(0.4, metro.next); g.gain.exponentialRampToValueAtTime(0.001, metro.next + 0.05);
        o.connect(g).connect(ctx.destination); o.start(metro.next); o.stop(metro.next + 0.06);
        metro.next += 60 / metro.bpm; metro.n++;
      }
    };
    metro.timer = setInterval(tick, 50); tick();
    if (navigator.wakeLock) navigator.wakeLock.request('screen').then(l => { if (metro) metro.lock = l; }).catch(() => {});
  }
  function stopMetro() { if (!metro) return; clearInterval(metro.timer); try { metro.ctx.close(); } catch (e) {} if (metro.lock) metro.lock.release().catch(() => {}); metro = null; }

  /* ---------- Cartão para compartilhar ---------- */
  let iconImg = null;
  function loadIcon() { return new Promise(res => { if (iconImg) return res(iconImg); const i = new Image(); i.onload = () => { iconImg = i; res(i); }; i.onerror = () => res(null); i.src = '/icon-512.png'; }); }
  function rr(ctx, x, y, w, h, r) { ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r); ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath(); }
  async function makeCard(draw) {
    try { await document.fonts.load('800 40px Geist'); } catch (e) {}
    const cv = document.createElement('canvas'); cv.width = 1080; cv.height = 1350;
    const ctx = cv.getContext('2d'), F = (w, s) => `${w} ${s}px Geist, -apple-system, sans-serif`;
    const g = ctx.createLinearGradient(0, 0, 0, 1350); g.addColorStop(0, '#1F2A06'); g.addColorStop(1, '#0A0B0D');
    ctx.fillStyle = g; ctx.fillRect(0, 0, 1080, 1350);
    const ic = await loadIcon(); if (ic) ctx.drawImage(ic, 72, 72, 96, 96);
    ctx.fillStyle = '#fff'; ctx.font = F(800, 44); ctx.fillText('PacePro', 188, 136);
    draw(ctx, F);
    ctx.fillStyle = 'rgba(255,255,255,.55)'; ctx.font = F(600, 30);
    ctx.fillText(`Rumo aos ${A.fmtTime(goalSec())} · prova em ${ddmm(raceISO())}`, 72, 1278);
    return new Promise(res => cv.toBlob(res, 'image/png'));
  }
  async function shareBlob(blob, name, text) {
    const file = new File([blob], name, { type: 'image/png' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) { try { await navigator.share({ files: [file], text }); return; } catch (e) { if (e.name === 'AbortError') return; } }
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    showToast('Imagem salva.');
  }
  async function shareWorkout(day) {
    const st = done[day.date]; if (!st || !st.analysis) return;
    track('compartilhar-treino');
    const a = st.analysis, m = a.metrics;
    const blob = await makeCard((ctx, F) => {
      ctx.fillStyle = '#C6F135'; ctx.font = F(700, 30); ctx.fillText(`${WDL[D(day.date).getDay()].toUpperCase()}, ${ddmm(day.date)} · ${TYPE_LABEL[day.type].toUpperCase()}`, 72, 290);
      ctx.fillStyle = '#fff'; ctx.font = F(800, 64);
      const words = day.title.split(' '); let line = '', y = 370;
      words.forEach(w => { if (ctx.measureText(line + w).width > 930) { ctx.fillText(line.trim(), 72, y); y += 76; line = ''; } line += w + ' '; }); ctx.fillText(line.trim(), 72, y);
      const stats = [['Distância', m.distKm.toFixed(2).replace('.', ','), 'km'], ['Tempo', A.fmtTime(m.time), ''], ['Ritmo', m.pace ? A.fmtPace(m.pace) : '–', '/km'], ['FC média', m.hr ? String(m.hr) : '–', 'bpm']];
      stats.forEach(([l, v, u], i) => {
        const x = 72 + (i % 2) * 476, yy = y + 70 + Math.floor(i / 2) * 200;
        rr(ctx, x, yy, 452, 176, 28); ctx.fillStyle = 'rgba(255,255,255,.07)'; ctx.fill();
        ctx.fillStyle = 'rgba(255,255,255,.6)'; ctx.font = F(700, 26); ctx.fillText(l.toUpperCase(), x + 32, yy + 52);
        ctx.fillStyle = '#fff'; ctx.font = F(800, 72); ctx.fillText(v, x + 32, yy + 136);
        if (u) { const w = ctx.measureText(v).width; ctx.fillStyle = 'rgba(255,255,255,.6)'; ctx.font = F(600, 28); ctx.fillText(u, x + 40 + w, yy + 136); }
      });
      const by = y + 500;
      if (a.splits && a.splits.length >= 2) {
        const ps = a.splits.slice(0, 12), mx = Math.max(...ps.map(s => s.pace)), mn = Math.min(...ps.map(s => s.pace)), bw = 936 / ps.length;
        ps.forEach((s, i) => { const h = 50 + 130 * (mx - s.pace) / Math.max(1, mx - mn); rr(ctx, 72 + i * bw + 6, by + 190 - h, bw - 12, h, 10); ctx.fillStyle = '#F08A24'; ctx.fill(); });
        ctx.fillStyle = 'rgba(255,255,255,.6)'; ctx.font = F(600, 24); ctx.fillText('Ritmo por km', 72, by + 230);
      }
      ctx.fillStyle = '#fff'; ctx.font = F(700, 34); ctx.fillText(a.headline.slice(0, 48), 72, by + 300);
    });
    shareBlob(blob, `pacepro-${day.date}.png`, `${day.title} · ${m.distKm.toFixed(1).replace('.', ',')} km`);
  }
  async function shareProgress() {
    track('compartilhar-progresso');
    const est = estimateAt(today), proj = est ? A.project(est.sec, today, raceISO()) : null;
    const days = Math.max(0, Math.ceil((D(raceISO()) - D(today)) / 864e5));
    const blob = await makeCard((ctx, F) => {
      ctx.fillStyle = '#C6F135'; ctx.font = F(700, 30); ctx.fillText(`MINHA EVOLUÇÃO · ${ddmm(today)}`, 72, 290);
      ctx.fillStyle = '#fff'; ctx.font = F(800, 200); ctx.fillText(proj ? A.fmtTime(proj) : '–', 64, 520);
      ctx.fillStyle = 'rgba(255,255,255,.7)'; ctx.font = F(600, 36); ctx.fillText(`projeção para os ${String(distKm()).replace('.', ',')} km`, 72, 580);
      const items = [['Hoje', est ? A.fmtTime(est.sec) : '–'], ['Meta', A.fmtTime(goalSec())], ['Faltam', `${days} dias`]];
      items.forEach(([l, v], i) => { const x = 72 + i * 316; rr(ctx, x, 660, 292, 170, 28); ctx.fillStyle = 'rgba(255,255,255,.07)'; ctx.fill(); ctx.fillStyle = 'rgba(255,255,255,.6)'; ctx.font = F(700, 26); ctx.fillText(l.toUpperCase(), x + 28, 712); ctx.fillStyle = '#fff'; ctx.font = F(800, 64); ctx.fillText(v, x + 28, 795); });
      const tot = plan.days.filter(x => isRunType(x.type) && x.date <= today).length, ok = plan.days.filter(x => isRunType(x.type) && x.date <= today && done[x.date]).length;
      ctx.fillStyle = '#fff'; ctx.font = F(700, 40); ctx.fillText(`${ok} de ${tot} treinos de corrida feitos`, 72, 940);
      rr(ctx, 72, 970, 936, 24, 12); ctx.fillStyle = 'rgba(255,255,255,.12)'; ctx.fill();
      if (tot) { rr(ctx, 72, 970, Math.max(24, 936 * ok / tot), 24, 12); ctx.fillStyle = '#F08A24'; ctx.fill(); }
    });
    shareBlob(blob, `pacepro-evolucao-${today}.png`, 'Minha evolução no PacePro');
  }
  $('shareProg').onclick = () => shareProgress();

  /* ---------- Análise completa em texto ---------- */
  // Datas com corrida (Strava ou treino de corrida marcado como feito).
  function runDates() {
    const s = new Set(allRuns().map(r => r.date));
    Object.entries(done).forEach(([d, v]) => { if (d[0] !== '_' && v) { const pd = plan && dayOf(d); if (v.analysis || (pd && isRunType(pd.type))) s.add(d); } });
    return [...s].sort();
  }
  // Dias sem correr antes de "date" (null se não há registro anterior).
  function gapBefore(date) {
    const prev = runDates().filter(d => d < date).pop();
    return prev ? Math.round((D(date) - D(prev)) / 864e5) - 1 : null;
  }
  function reportCtx(day) {
    const date = day.date, a = done[date].analysis;
    const fmtD = dt => `${WD[D(dt).getDay()]}, ${ddmm(dt)}`;
    // Histórico das 4 semanas anteriores
    const from = addDays(date, -28), rs = allRuns().filter(r => r.date >= from && r.date < date);
    const nDates = runDates().filter(d => d >= from && d < date).length;
    const runs28 = { n: Math.max(nDates, rs.length), km: rs.reduce((x, r) => x + r.km, 0) };
    const acute = kmBetween(addDays(date, -7), addDays(date, -1)), chronic = kmBetween(addDays(date, -28), addDays(date, -1)) / 4;
    const load = chronic > 0.5 && acute > 0 ? acute / chronic : null;
    // Peso: último registro até o dia contra o de 4 a 8 semanas antes
    let weight = null;
    const W = (extra.weights || []).filter(w => w.date <= date), lw = W[W.length - 1];
    if (lw && lw.date >= addDays(date, -30)) { const w0 = W.find(w => w.date >= addDays(date, -56) && w.date <= addDays(lw.date, -14)); if (w0 && Math.abs(lw.kg - w0.kg) >= 1) weight = { diff: lw.kg - w0.kg, since: ddmm(w0.date) }; }
    // Comparação com treinos iguais
    let cmp = null; const prev = similarPast(date);
    if (prev.length && a.metrics.pace) {
      const c = workOf(a), p = workOf(prev[0].a);
      cmp = cmpVerdict(Math.round(c.pace - p.pace), c.hr && p.hr ? c.hr - p.hr : null);
      if (prev.length >= 2) { const o = prev[prev.length - 1], po = workOf(o.a); if (po.pace) { const d = Math.round(c.pace - po.pace); cmp.trend = `Desde ${ddmm(o.date)}, nas últimas ${prev.length + 1} vezes deste treino, o ritmo ${d <= -3 ? `melhorou ${-d} s/km` : d >= 3 ? `piorou ${d} s/km` : 'ficou estável'} (${A.fmtPace(po.pace)} → ${A.fmtPace(c.pace)}/km).`; } }
    }
    // O que o app muda
    const auto = [];
    let tip = '', hd = null;
    if (extra.test && extra.test.date === date) { const tp = testPaces(); auto.push(`Os ritmos das próximas semanas foram recalculados com este teste${tp ? `: limiar ${fmtP5(tp.p.threshold)}/km e intervalado ${fmtP5(tp.p.interval)}/km` : ''}.`); }
    if (a.estimateSec) auto.push(`A projeção de prova foi atualizada: este treino indica ${A.fmtTime(a.estimateSec)} nos ${distKm()} km (${a.estimateBasis}).`);
    const softened = plan.days.find(d => d.date > date && d.date <= addDays(date, 3) && d.softened);
    if (softened) auto.push(`O treino "${softened.softened}" de ${fmtD(softened.date)} foi trocado por um leve para você recuperar.`);
    else if (date >= addDays(today, -3)) {
      const fa = fatigue();
      hd = fa.why.length ? [0, 1, 2].map(i => addDays(today, i)).find(dt => { const d = dayOf(dt); return d && isHard(d) && !done[dt] && !extra.dismiss['f' + dt]; }) : null;
      if (hd) auto.push(`Por causa de ${fa.why.join(', ')}, o app sugere trocar "${dayOf(hd).title}" de ${fmtD(hd)} por um treino leve. Toque no botão abaixo para aplicar (dá para desfazer).`);
    }
    if (a.status === 'bad' && ['interval', 'threshold'].includes(a.type)) tip = `O app não muda os ritmos por causa de um treino só. No próximo ${a.type === 'interval' ? 'intervalado' : 'limiar'}, mire de novo o mesmo alvo${day.targetPace ? ` de ${A.fmtPace(day.targetPace)}/km` : ''} antes de pensar em subir.`;
    else if (a.type === 'easy' && a.status !== 'ok') tip = `No próximo leve, use a FC como guia: passou de ${hrT().easy}, diminua ou caminhe até baixar.`;
    else if (a.status === 'ok' && ['interval', 'threshold'].includes(a.type)) tip = 'O plano segue a progressão normal: o próximo treino forte já vem com um pouco mais de carga.';
    const nx = plan.days.find(d => d.date > date && isHard(d) && !done[d.date]);
    const next = nx ? { title: nx.title, when: fmtD(nx.date) } : null;
    const level = extra.level === 'pausa' && extra.levelAt && date <= addDays(extra.levelAt, 20);
    return { softDate: hd || null, a, day, feel: extra.feel[date] || null, cmp, gapDays: gapBefore(date), runs28, hasHistory: strava.connected, returning: level, load, weight, auto, tip, next };
  }
  function reportHtml(day) {
    let c, r; try { c = reportCtx(day); r = A.report(c); } catch (e) { return ''; }
    const btn = c.softDate ? `<div class="row-actions"><button class="btn sm" id="repSoft" data-d="${c.softDate}" type="button">Trocar ${WD[D(c.softDate).getDay()]} ${ddmm(c.softDate)} por leve</button></div>` : '';
    return `<div class="report"><span class="eyebrow">Análise completa</span>${r.parts.map(p => `<div><h4>${esc(p.h)}</h4><p>${esc(p.p)}</p>${/^O que muda/.test(p.h) ? btn : ''}</div>`).join('')}</div>`;
  }

  /* ---------- Comparar com treinos iguais ---------- */
  function similarPast(date, o) {
    o = o || {}; const until = o.gap ? addDays(date, -o.gap) : null;
    const a = done[date] && done[date].analysis; if (!a) return [];
    const lab = x => x.metrics.work ? x.metrics.work.label : '';
    const same = b => {
      if (['test', 'race'].includes(a.type)) return ['test', 'race'].includes(b.type) && b.metrics.distKm >= 4.5;
      if (b.type !== a.type) return false;
      if (a.type === 'interval') return lab(b) === lab(a);
      if (a.type === 'easy') return Math.abs(b.metrics.distKm - a.metrics.distKm) <= Math.max(0.8, a.metrics.distKm * 0.25);
      return true;
    };
    return Object.entries(done).filter(([d, v]) => d < date && (!until || d <= until) && v && v.analysis && v.analysis.metrics && same(v.analysis))
      .sort((x, y) => y[0].localeCompare(x[0])).slice(0, o.n || 3).map(([d, v]) => ({ date: d, a: v.analysis }));
  }
  const workOf = a => a.metrics.work && a.metrics.work.pace ? { pace: a.metrics.work.pace, hr: a.metrics.work.hr || a.metrics.hr } : { pace: a.metrics.pace, hr: a.metrics.hr };
  function compareHtml(date) {
    const a = done[date].analysis, prev = similarPast(date);
    if (!prev.length || !a.metrics.pace) return '';
    const c = workOf(a), p = workOf(prev[0].a);
    const dp = Math.round(c.pace - p.pace), dh = c.hr && p.hr ? c.hr - p.hr : null;
    const { msg, tone } = cmpVerdict(dp, dh);
    const what = ['test', 'race'].includes(a.type) ? 'teste ou prova' : a.metrics.work ? a.metrics.work.label : a.type === 'easy' ? `leve de ~${Math.round(a.metrics.distKm)} km` : 'treino igual';
    const sign = n => n > 0 ? `+${n}` : n < 0 ? `−${-n}` : '0';
    const row = (d, x, cur) => { const w = workOf(x); return `<tr${cur ? ' class="cur"' : ''}><td>${cur ? 'Hoje' : ddmm(d)}</td><td>${w.pace ? A.fmtPace(w.pace) : '–'}${cur || !w.pace ? '' : ` <small class="${c.pace - w.pace <= -3 ? 'good' : c.pace - w.pace >= 3 ? 'bad' : 'muted'}">${sign(Math.round(c.pace - w.pace))}s</small>`}</td><td>${w.hr || '–'}</td><td>${x.metrics.distKm.toFixed(1).replace('.', ',')} km</td></tr>`; };
    return `<div class="cmp"><span class="eyebrow">Comparado com ${prev.length > 1 ? 'treinos iguais' : 'o último treino igual'} · ${esc(what)}</span>` +
      `<p class="msg ${tone}">${esc(msg)}</p><div class="tbl"><table><thead><tr><th>Dia</th><th>Ritmo</th><th>FC</th><th>Dist.</th></tr></thead><tbody>${row(date, a, true)}${prev.map(x => row(x.date, x.a)).join('')}</tbody></table></div>` +
      `<p class="muted small">${a.metrics.work ? 'Ritmo e FC da parte principal do treino.' : 'Ritmo e FC médios.'} Hoje vs. cada dia (negativo = hoje mais rápido).</p></div>`;
  }
  function cmpVerdict(dp, dh) {
    let msg, tone = 'info';
    if (dp <= -3 && (dh == null || dh <= 2)) { msg = `${-dp} s/km mais rápido${dh != null ? (dh < -1 ? ` com FC ${-dh} mais baixa` : ' com a mesma FC') : ''}. Evolução clara.`; tone = 'good'; }
    else if (Math.abs(dp) < 3 && dh != null && dh <= -3) { msg = `Mesmo ritmo com FC ${-dh} mais baixa. O corpo está se adaptando.`; tone = 'good'; }
    else if (dp <= -3) msg = `${-dp} s/km mais rápido, mas com FC ${dh} mais alta. Foi um esforço maior.`;
    else if (dp >= 3 && (dh == null || dh >= -2)) { msg = `${dp} s/km mais lento que da última vez. Calor, sono e cansaço pesam; um dia ruim não apaga a evolução.`; tone = 'warn'; }
    else if (dp >= 3) msg = `${dp} s/km mais lento, com FC ${-dh} mais baixa. Pegou mais leve.`;
    else msg = 'Bem parecido com da última vez.';
    return { msg, tone };
  }
  // Para a imagem: o mesmo treino feito pelo menos 10 dias antes (pela análise do plano ou, fora dele, pela distância).
  function compareFor(run) {
    const date = run.date, st = done[date], a = st && st.analysis && String(st.activityId) === String(run.stravaId) ? st.analysis : null;
    let cur, old, oldDate, oldKm;
    if (a && a.metrics.pace) {
      const p = similarPast(date, { gap: 10, n: 1 })[0];
      if (p) { cur = workOf(a); old = workOf(p.a); oldDate = p.date; oldKm = p.a.metrics.distKm; }
    }
    if (!old && run.km && !run.trainer) {
      const r = runs.filter(x => !x.trainer && x.km && x.stravaId !== run.stravaId && x.date <= addDays(date, -10) && Math.abs(x.km - run.km) <= Math.max(0.8, run.km * 0.2)).sort((x, y) => y.date.localeCompare(x.date))[0];
      if (r) { cur = { pace: run.sec / run.km, hr: run.hr }; old = { pace: r.sec / r.km, hr: r.hr }; oldDate = r.date; oldKm = r.km; }
    }
    if (!old || !cur.pace || !old.pace) return null;
    const days = Math.round((D(date) - D(oldDate)) / 864e5), wk = Math.round(days / 7);
    const dp = Math.round(cur.pace - old.pace), dh = cur.hr && old.hr ? cur.hr - old.hr : null;
    const sg = (v, u) => (v > 0 ? `+${v}${u}` : v < 0 ? `−${-v}${u}` : '');
    const curKm = a ? a.metrics.distKm : run.km;
    const v = cmpVerdict(dp, dh);
    return { when: wk >= 2 ? `há ${wk} semanas` : `há ${days} dias`, date: ddmm(oldDate), msg: v.msg, tone: v.tone,
      rows: [{ l: 'Ritmo', now: A.fmtPace(cur.pace), then: A.fmtPace(old.pace), diff: sg(dp, 's'), good: dp <= -3 ? true : dp >= 3 ? false : null },
        { l: 'FC média', now: cur.hr ? String(cur.hr) : '–', then: old.hr ? String(old.hr) : '–', diff: dh != null ? sg(dh, '') : '', good: dh != null && dh <= -3 ? true : null },
        { l: 'Distância', now: curKm.toFixed(1).replace('.', ',') + ' km', then: oldKm.toFixed(1).replace('.', ',') + ' km', diff: '', good: null }] };
  }

  /* ---------- Dia da prova ---------- */
  const raceCfg = () => ({ start: '06:00', checks: {}, ...(extra.race || {}) });
  const hm = m => `${pad(Math.floor(((m % 1440) + 1440) % 1440 / 60))}:${pad(((m % 60) + 60) % 60)}`;
  function raceTimeline() {
    const [h, m] = raceCfg().start.split(':').map(Number), t = h * 60 + m;
    return [[-180, 'Acordar e beber um copo de água'], [-165, 'Café da manhã já testado em treino'], [-90, 'Sair de casa (ajuste à distância)'], [-45, 'Chegar, retirar kit e ir ao banheiro'],
      [-25, 'Aquecer: 10 min de trote leve'], [-12, '3 acelerações curtas e ir para a largada'], [0, 'Largada: km 1 um pouco mais lento que o alvo']].map(([o, txt]) => ({ at: hm(t + o), txt }));
  }
  const RACE_CHECKS = {
    'Véspera': ['Jantar com carboidrato que você já conhece', 'Separar roupa, tênis, número e chip', 'Carregar relógio e celular', 'Conferir horário e local da largada', 'Dormir cedo, sem treino'],
    'Manhã da prova': ['Café da manhã 2 a 3 h antes', 'Água aos poucos, sem exagero', 'Vaselina onde costuma assar', 'Número preso na camisa'],
    'Durante': ['Largar no meio do pelotão, sem ziguezague', 'Olhar o ritmo médio a cada km', 'Km 3: só manter, é o mais duro de cabeça', 'Último km com tudo o que sobrar']
  };
  function raceChecksHtml(only) {
    const ck = raceCfg().checks; let i = 0;
    return `<div class="checks2 rc">${Object.entries(RACE_CHECKS).map(([g, items]) => { const html = `<div><b>${g}</b><div class="checklist">${items.map(t => { const k = 'c' + (i++); return `<label class="ck"><input type="checkbox" data-rck="${k}"${ck[k] ? ' checked' : ''}><span>${esc(t)}</span></label>`; }).join('')}</div></div>`; return !only || only === g ? html : ''; }).join('')}</div>`;
  }
  function bindRaceChecks(root) {
    root.querySelectorAll('[data-rck]').forEach(b => b.onchange = () => { const c = raceCfg(); c.checks = { ...c.checks, [b.dataset.rck]: b.checked }; extra.race = c; persist(); });
  }
  function timelineHtml() {
    return `<ol class="tline">${raceTimeline().map(x => `<li><b>${x.at}</b><span>${esc(x.txt)}</span></li>`).join('')}</ol>`;
  }
  // Tela da prova: cronômetro, alvo de cada km e quanto está na frente ou atrás.
  let rmTimer = null, rmLock = null;
  function openRaceMode() {
    track('modo-prova');
    const r = racePlan(); let box = $('raceMode');
    if (!box) { box = document.createElement('div'); box.id = 'raceMode'; box.className = 'racemode'; document.body.appendChild(box); }
    const live = () => (extra.race && extra.race.live) || null;
    const setLive = v => { const c = raceCfg(); c.live = v; extra.race = c; persist(); };
    const draw = () => {
      const L = live(), laps = L ? L.laps : [], k = laps.length, row = r.rows[Math.min(k, r.rows.length - 1)];
      const el = L ? (Date.now() - L.t0) / 1000 : 0, finished = L && k >= r.rows.length;
      const last = k ? laps[k - 1] - r.rows[k - 1].acc : null;
      box.innerHTML = `<div class="rm-top"><span>Alvo ${A.fmtTime(r.target)}</span><button class="rm-x" id="rmClose" type="button" aria-label="Fechar">✕</button></div>` +
        `<div class="rm-time">${A.fmtTime(finished ? laps[k - 1] : el)}</div>` +
        (finished ? `<div class="rm-km">Chegada!</div><p class="rm-sub">${laps[k - 1] <= goalSec() ? 'Meta batida.' : `${A.fmtTime(laps[k - 1] - goalSec())} acima da meta.`} Conclua o treino na tela Hoje para analisar com o Strava.</p>`
          : `<div class="rm-km">Km ${k + 1}${row.len < 1 ? ' (final)' : ''} de ${r.rows.length}</div><div class="rm-pace">${A.fmtPace(row.pace)}<small>/km</small></div><p class="rm-sub">Passe na placa em <b>${A.fmtTime(Math.round(row.acc))}</b></p>`) +
        (last != null ? `<p class="rm-delta ${last <= 2 ? 'good' : 'bad'}">${Math.abs(last) < 2 ? 'No ritmo' : last < 0 ? `${A.fmtTime(-last)} na frente` : `${A.fmtTime(last)} atrás`}</p>` : '<p class="rm-delta">&nbsp;</p>') +
        `<div class="rm-actions">${!L ? `<button class="btn big wide" id="rmGo" type="button">Iniciar na largada</button>` : finished ? `<button class="btn ghost wide" id="rmReset" type="button">Zerar</button>` : `<button class="btn big wide" id="rmLap" type="button">Passei no km ${row.len < 1 ? 'final' : k + 1}</button>`}` +
        `${L && k && !finished ? `<button class="btn ghost sm" id="rmUndo" type="button">Desfazer última placa</button>` : ''}${L && !finished ? `<button class="btn ghost sm" id="rmReset" type="button">Zerar</button>` : ''}</div>`;
      const on = (id, f) => { const b = $(id); if (b) b.onclick = f; };
      on('rmClose', closeRaceMode);
      on('rmGo', () => { setLive({ t0: Date.now(), laps: [] }); draw(); });
      on('rmLap', () => { const L2 = live(); L2.laps.push(Math.round((Date.now() - L2.t0) / 1000)); setLive(L2); if (navigator.vibrate) navigator.vibrate(120); draw(); });
      on('rmUndo', () => { const L2 = live(); L2.laps.pop(); setLive(L2); draw(); });
      let armed = false;
      on('rmReset', () => { const b = $('rmReset'); if (!armed) { armed = true; b.textContent = 'Toque de novo para zerar'; return; } setLive(null); draw(); });
    };
    draw(); box.hidden = false; document.body.classList.add('noscroll');
    clearInterval(rmTimer); rmTimer = setInterval(() => { const t = box.querySelector('.rm-time'); const L = live(); if (t && L && L.laps.length < r.rows.length) t.textContent = A.fmtTime((Date.now() - L.t0) / 1000); }, 500);
    if (navigator.wakeLock) navigator.wakeLock.request('screen').then(l => { rmLock = l; }).catch(() => {});
  }
  function closeRaceMode() {
    clearInterval(rmTimer); rmTimer = null; const b = $('raceMode'); if (b) b.hidden = true; document.body.classList.remove('noscroll');
    if (rmLock) { rmLock.release().catch(() => {}); rmLock = null; }
  }
  function raceDayBlock(day) {
    if (!runEventPlan()) return '';
    const dist = day.date === raceISO();
    if (dist) return `<div class="blk race"><span class="k">Horários de hoje · largada ${raceCfg().start}</span>${timelineHtml()}<button class="btn wide big" id="rmOpen" type="button">Abrir tela da prova</button><p class="note">Mostra o ritmo de cada km e se você está na frente ou atrás. Toque a cada placa de km.</p></div>`;
    if (day.date === addDays(raceISO(), -1)) return `<div class="blk race"><span class="k">Véspera da prova</span>${raceChecksHtml('Véspera')}<p class="note">Largada amanhã às ${raceCfg().start}. Ajuste o horário no cartão Plano de prova.</p></div>`;
    return '';
  }

  /* ---------- Depois da prova ---------- */
  const REC = [
    ['rest', 'Descanso ou caminhada', 'Descanso, ou caminhada leve de 20 a 30 min.'],
    ['rest', 'Descanso ativo', 'Natação leve ou mobilidade por 20 a 30 min, se quiser.'],
    ['easy', "Trote leve 20'", "20' L, FC ≤145. Se doer algo, caminhe."],
    ['rest', 'Descanso', 'Mobilidade e alongamento leve.'],
    ['easy', "Leve 25'", "25' L, FC ≤145."],
    ['rest', 'Descanso', 'Sono, água e boa comida.'],
    ['easy', "Leve 30' + 4 acelerações", "30' L + 4 × 15\" soltos, com 1' de caminhada entre eles."]
  ];
  const recEnd = () => addDays(raceISO(), REC.length);
  function recoveryDay(date) {
    if (!plan || date <= raceISO() || date > recEnd()) return null;
    if (plan.days.some(d => d.date > raceISO())) return null;
    const n = Math.round((D(date) - D(raceISO())) / 864e5), [type, title, rua] = REC[n - 1];
    return { date, type, title, rua, recovery: n };
  }
  const dayAt = date => (plan && dayOf(date)) || recoveryDay(date);
  function raceResult() {
    const st = done[raceISO()];
    return st && st.analysis && st.analysis.metrics ? st.analysis.metrics.time : null;
  }
  function renderNext() {
    const box = $('nextCard'); if (!box) return;
    const show = plan && (today > raceISO() || (today === raceISO() && done[today])) && !plan.days.some(d => d.date > today);
    box.hidden = !show; if (!show) return;
    const res = raceResult(), nx = extra.next || {};
    const dist = distKm();
    const head = res ? `<p class="msg ${res <= goalSec() ? 'good' : ''}">Você fez ${A.fmtTime(res)} nos ${String(dist).replace('.', ',')} km${res <= goalSec() ? `: meta de ${A.fmtTime(goalSec())} batida!` : ` (meta ${A.fmtTime(goalSec())}).`}</p>` : '';
    const opt = v => `<option value="${v}"${String(nx.dist || '') === v ? ' selected' : ''}>${v.replace('.', ',')} km</option>`;
    box.innerHTML = `<div class="card-head"><div><span class="eyebrow">Depois da prova</span><h3>Qual é o próximo objetivo?</h3></div></div>` + head +
      `<p class="muted small">Primeiro, uma semana de recuperação (já está no calendário). Depois, você escolhe a próxima prova e o app monta o plano.</p>` +
      (() => { const up = (extra.races || []).filter(r => r.date > addDays(today, 21)).sort((a, b) => a.date.localeCompare(b.date)).slice(0, 3); return up.length ? `<div class="picklist">${up.map(r => `<button class="pick" type="button" data-npick="${esc(r.id)}"><span><b>${esc(r.name)}</b><br><small class="muted">${ddmm(r.date)} · ${kmTxt(r.dist)}${r.goal ? ' · meta ' + esc(r.goal) : ''}</small></span><b>›</b></button>`).join('')}</div><p class="muted small">Ou escolha outra:</p>` : ''; })() +
      `<form class="form" id="nextForm" novalidate>` +
      `<label for="nDist">Distância<select id="nDist">${['5', '10', '21.1', '42.2'].map(opt).join('')}</select></label>` +
      `<label for="nGoal">Tempo-objetivo<input id="nGoal" type="text" inputmode="numeric" placeholder="ex.: 55:00" value="${esc(nx.goal || '')}"></label>` +
      `<label for="nDate" class="full">Data da prova<input id="nDate" type="date" value="${esc(nx.date || '')}" min="${addDays(today, 21)}"></label>` +
      `<button class="btn full" type="submit">Montar o plano</button></form><p class="msg" id="nextMsg" hidden></p>`;
    box.querySelectorAll('[data-npick]').forEach(b => b.onclick = () => { const r = extra.races.find(x => x.id === b.dataset.npick); $('nDist').value = nearDist(+r.dist); $('nGoal').value = r.goal || ''; $('nDate').value = r.date; if (r.goal) $('nextForm').requestSubmit(); else $('nGoal').focus(); });
    $('nextForm').onsubmit = e => {
      e.preventDefault();
      const d = $('nDist').value, g = $('nGoal').value.trim(), dt = $('nDate').value, m = $('nextMsg');
      extra.next = { dist: d, goal: g, date: dt }; persist();
      if (!dt || !toSec(g)) { m.hidden = false; m.className = 'msg bad'; m.textContent = 'Escolha a data da prova e escreva o tempo-objetivo, como 55:00 ou 1:59:00.'; return; }
      const start = recEnd() >= today ? addDays(recEnd(), 1) : addDays(today, 1);
      if ((D(dt) - D(start)) / 864e5 < 21) { m.hidden = false; m.className = 'msg bad'; m.textContent = `Escolha uma prova a partir de ${ddmm(addDays(start, 21))}, para ter pelo menos 3 semanas de plano depois da recuperação.`; return; }
      genForRun();
      $('gDist').value = d; $('gGoal').value = g; $('gRace').value = dt; $('gStart').value = start;
      if (res && dist === 5 && !$('gCur').value) $('gCur').value = A.fmtTime(res);
      location.hash = 'ajustes'; openGen(true);
      setTimeout(() => $('genForm').requestSubmit(), 80);
    };
  }

  /* ---------- Atualizar o app ---------- */
  let appVer = null, newVer = false, swReg = null;
  // Versão = impressão digital dos arquivos do site. Muda a cada publicação, sem depender de configuração na Vercel.
  async function fetchVer() {
    try {
      const txt = await Promise.all(['/index.html', '/app.js', '/styles.css', '/analysis.js', '/plan-generator.js', '/plan-parser.js', '/route-map.js', '/route-video.js', '/route-image.js'].map(u => fetch(u, { cache: 'no-store' }).then(r => { if (!r.ok) throw new Error(); return r.text(); })));
      let h = 5381; const s = txt.join('\n');
      for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
      return (h >>> 0).toString(36).padStart(7, '0').slice(-7);
    } catch (e) { return null; }
  }
  function showUpdate() {
    newVer = true; renderUpdate();
    let bar = $('updBar');
    if (!bar) { bar = document.createElement('div'); bar.id = 'updBar'; bar.className = 'updbar'; bar.innerHTML = `<span>Nova versão do PacePro disponível</span><button class="btn sm" type="button">Atualizar</button>`; document.body.appendChild(bar); bar.querySelector('button').onclick = doUpdate; }
    bar.hidden = false;
  }
  let lastCheck = 0;
  async function checkUpdate(manual) {
    if (!manual && Date.now() - lastCheck < 20000) return;
    lastCheck = Date.now();
    if (swReg) swReg.update().catch(() => {});
    const v = await fetchVer();
    if (!appVer) appVer = v;
    if (v && appVer && v !== appVer) showUpdate();
    else if (manual) showToast(v ? 'Você já está na versão mais nova.' : 'Não consegui verificar agora. Tente de novo com internet.', !v);
    renderUpdate();
  }
  async function doUpdate() {
    saveNow();
    try { if (swReg && swReg.waiting) swReg.waiting.postMessage({ type: 'skip' }); } catch (e) {}
    try { if (window.caches) { const ks = await caches.keys(); await Promise.all(ks.map(k => caches.delete(k))); } } catch (e) {}
    location.reload();
  }
  function renderUpdate() {
    const c = $('updChip'); if (!c) return;
    c.textContent = newVer ? 'nova versão' : appVer ? `versão ${appVer}` : 'versão –';
    c.className = newVer ? 'chip key' : 'chip';
    $('updText').textContent = newVer ? 'Tem uma versão nova. Toque em Atualizar: seus dados continuam salvos.' : 'O app procura atualizações sozinho quando você abre. Se quiser, verifique agora.';
    $('updNow').textContent = newVer ? 'Atualizar agora' : 'Verificar atualização';
  }
  $('updNow').onclick = () => newVer ? doUpdate() : checkUpdate(true);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') checkUpdate(false); });
  window.addEventListener('pageshow', e => { if (e.persisted) checkUpdate(false); });
  window.addEventListener('focus', () => checkUpdate(false));
  setInterval(() => checkUpdate(false), 30 * 60000);

  /* ---------- Calendário de provas ---------- */
  const MONL = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
  const kmTxt = d => `${String(+d).replace('.', ',')} km`;
  const nearDist = d => ['5', '10', '21.1', '42.2'].reduce((b, x) => Math.abs(+x - d) < Math.abs(+b - d) ? x : b, '5');
  function allRaces() {
    const list = (extra.races || []).map(r => ({ ...r }));
    if (plan && plan.race && extra.hidePlanRace !== plan.race && !list.some(r => r.date === plan.race)) list.push(runEventPlan() ? { id: 'plan', name: 'Prova do plano atual', date: plan.race, dist: distKm(), goal: A.fmtTime(goalSec()), status: 'inscrito', plan: true } : { id: 'plan', name: `${eventLabel()} (plano atual)`, date: plan.race, dist: null, goal: eventGoal(), status: 'inscrito', plan: true });
    list.forEach(r => { if (plan && r.date === plan.race) r.plan = true; });
    return list.sort((a, b) => a.date.localeCompare(b.date));
  }
  // Nome da prova à qual o plano atual leva (há casos com várias provas cadastradas).
  function planRaceLabel() {
    const r = (extra.races || []).find(x => x.date === raceISO() && x.name);
    if (r) return r.name;
    if (!runEventPlan()) return plan.event === 'goal' ? 'o dia da meta' : `a ${eventLabel().toLowerCase().replace('hyrox', 'Hyrox').replace('crossfit', 'Crossfit')}`;
    const next = allRaces().find(x => x.date >= today);
    return next && next.date === raceISO() ? 'a próxima prova' : `a prova de ${kmTxt(distKm())}`;
  }
  function raceResultAt(date) {
    const st = done[date]; const a = st && st.analysis;
    return a && ['race', 'test'].includes(a.type) && a.metrics ? a.metrics.time : null;
  }
  // Monta o plano para uma prova: preenche o gerador e já gera.
  function prefillGen(dist, goal, date) {
    const afterRec = plan && date > raceISO() && today <= recEnd() ? addDays(recEnd(), 1) : addDays(today, 1);
    genForRun();
    $('gDist').value = nearDist(+dist); $('gGoal').value = goal || ''; $('gRace').value = date; $('gStart').value = afterRec;
    const res = raceResult(); if (res && distKm() === 5 && !$('gCur').value) $('gCur').value = A.fmtTime(res);
    location.hash = 'ajustes'; openGen(true);
    if (goal) setTimeout(() => $('genForm').requestSubmit(), 80);
  }
  function icsFor(r) {
    const d = r.date.replace(/-/g, ''), d2 = addDays(r.date, 1).replace(/-/g, '');
    const txt = s => String(s || '').replace(/[\\,;]/g, m => '\\' + m).replace(/\n/g, ' ');
    const body = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//PacePro//PT', 'BEGIN:VEVENT', `UID:${r.id}-${d}@pacepro`, `DTSTAMP:${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}Z`,
      `DTSTART;VALUE=DATE:${d}`, `DTEND;VALUE=DATE:${d2}`, `SUMMARY:${txt(r.name)} (${txt(kmTxt(r.dist))})`, r.place ? `LOCATION:${txt(r.place)}` : '', r.goal ? `DESCRIPTION:Meta ${txt(r.goal)}` : '',
      'BEGIN:VALARM', 'TRIGGER:-P1D', 'ACTION:DISPLAY', 'DESCRIPTION:Prova amanhã', 'END:VALARM', 'END:VEVENT', 'END:VCALENDAR'].filter(Boolean).join('\r\n');
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([body], { type: 'text/calendar' })); a.download = `prova-${r.date}.ics`;
    document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
  let raceOpen = null, raceEdit = null;
  function raceRow(r) {
    const dd = D(r.date), n = Math.round((dd - D(today)) / 864e5), past = r.date < today, res = past || n === 0 ? raceResultAt(r.date) : null;
    const when = n === 0 ? 'hoje' : n === 1 ? 'amanhã' : n > 0 ? (n < 60 ? `em ${n} dias` : `em ${Math.round(n / 7)} semanas`) : '';
    const sub = [r.dist ? kmTxt(r.dist) : '', r.goal ? `meta ${r.goal}` : '', r.place].filter(Boolean).map(esc).join(' · ');
    const chip = res ? `<span class="chip ${r.goal && toSec(r.goal) && res <= toSec(r.goal) ? 'good' : ''}">${A.fmtTime(res)}</span>` : past ? '<span class="chip">sem resultado</span>' : `<span class="chip ${r.plan ? 'key' : r.status === 'inscrito' ? 'good' : ''}">${r.plan ? 'no plano' : r.status === 'inscrito' ? 'inscrito' : 'pretendo'}</span>`;
    const open = raceOpen === r.id;
    const kit = r.kitDate && !past ? `<span class="s kit">Kit: ${r.kitDate === today ? 'hoje' : `${WD[D(r.kitDate).getDay()]} ${ddmm(r.kitDate)}`}${r.kitPlace ? ' · ' + esc(r.kitPlace) : ''}</span>` : '';
    return `<div class="rrow${past ? ' past' : ''}"><button class="rr-main" type="button" data-rid="${esc(r.id)}" aria-expanded="${open}"><span class="dtile"><b>${dd.getDate()}</b><small>${WD[dd.getDay()]}</small></span><span class="rr-txt"><span class="t">${esc(r.name)}</span><span class="s">${sub}</span>${when ? `<span class="s when">${when}</span>` : ''}${kit}</span><span class="rr-end">${chip}<span class="chev" aria-hidden="true">${open ? '▴' : '▾'}</span></span></button>` +
      (open ? `<div class="rr-act">${!past && !r.plan ? `<button class="btn sm" type="button" data-rplan="${esc(r.id)}">Montar plano para esta prova</button>` : ''}${!past ? `<button class="btn ghost sm" type="button" data-rics="${esc(r.id)}">Adicionar à agenda</button>` : ''}<button class="btn ghost sm" type="button" data-redit="${esc(r.id)}">Editar</button><button class="btn ghost sm danger" type="button" data-rdel="${esc(r.id)}">${r.id === 'plan' ? 'Tirar do calendário' : 'Excluir'}</button></div>` : '') + `</div>`;
  }
  // Visão da aba Provas: lista ou calendário do mês (a escolha fica no aparelho).
  let raceView = store.get('pacepro.raceView', 'lista') === 'cal' ? 'cal' : 'lista', raceMonth = null, raceDay = null, raceNewDate = '';
  const monKey = (y, m) => `${y}-${pad(m + 1)}`;
  const kitRow = r => `<div class="rkit"><span class="rkit-ico" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M6 8h12l-1 12H7L6 8zM9 8a3 3 0 0 1 6 0"/></svg></span><span class="rr-txt"><span class="t">Retirada do kit</span><span class="s">${esc(r.name)}${r.kitPlace ? ' · ' + esc(r.kitPlace) : ''}</span><span class="s when">${WD[D(r.kitDate).getDay()]} ${ddmm(r.kitDate)}</span></span><button class="btn ghost sm" type="button" data-rgo="${esc(r.id)}" data-rgod="${esc(r.date)}">Ver prova</button></div>`;
  function raceCalHtml(list) {
    if (!raceMonth) { const nx = list.find(r => r.date >= today); raceMonth = (nx ? nx.date : today).slice(0, 7); }
    const y = +raceMonth.slice(0, 4), m = +raceMonth.slice(5) - 1;
    const first = new Date(y, m, 1).getDay(), days = new Date(y, m + 1, 0).getDate();
    const byDay = {}, add = (d, k, r) => { (byDay[d] = byDay[d] || { race: [], kit: [] })[k].push(r); };
    list.forEach(r => { if (r.date.startsWith(raceMonth)) add(r.date, 'race', r); if (r.kitDate && r.kitDate.startsWith(raceMonth)) add(r.kitDate, 'kit', r); });
    const arrow = d => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${d}"/></svg>`;
    let h = `<div class="rcal-nav"><button class="round" type="button" data-rmon="-1" aria-label="Mês anterior">${arrow('M15 6l-6 6 6 6')}</button><b class="rcal-title">${MONL[m]} de ${y}</b><button class="round" type="button" data-rmon="1" aria-label="Próximo mês">${arrow('M9 6l6 6-6 6')}</button></div>`;
    h += `<div class="rcal" role="grid">` + WD.map(w => `<span class="rcal-wd">${w}</span>`).join('');
    for (let i = 0; i < first; i++) h += '<span></span>';
    for (let d = 1; d <= days; d++) {
      const iso = `${raceMonth}-${pad(d)}`, e = byDay[iso], cls = ['rcal-d'];
      if (e && e.race.length) cls.push('race', iso < today ? 'past' : '');
      if (e && e.kit.length) cls.push('kit');
      if (iso === today) cls.push('today');
      if (iso === raceDay) cls.push('sel');
      const lab = [`${d} de ${MONL[m]}`, e && e.race.length ? e.race.map(r => 'prova ' + r.name).join(', ') : '', e && e.kit.length ? 'retirada do kit' : ''].filter(Boolean).join(', ');
      h += `<button type="button" class="${cls.filter(Boolean).join(' ')}" data-rday="${iso}" aria-label="${esc(lab)}" aria-pressed="${iso === raceDay}"><span>${d}</span>${e && e.kit.length ? '<i aria-hidden="true"></i>' : ''}</button>`;
    }
    h += `</div><div class="rcal-leg"><span><i class="lg race"></i>Prova</span><span><i class="lg kit"></i>Retirada do kit</span><span><i class="lg today"></i>Hoje</span></div>`;
    if (raceDay && raceDay.startsWith(raceMonth)) {
      const dd = D(raceDay), e = byDay[raceDay] || { race: [], kit: [] };
      h += `<div class="rcal-day"><div class="rmonth">${WDL[dd.getDay()]}, ${dd.getDate()} de ${MONL[dd.getMonth()]}</div>`;
      h += e.race.map(raceRow).join('');
      h += e.kit.map(kitRow).join('');
      if (!e.race.length && !e.kit.length) h += `<p class="muted small">Nada marcado neste dia.</p>`;
      h += `<div class="row-actions">${raceDay >= today ? '<button class="btn ghost sm" type="button" id="raceAddDay">+ Prova neste dia</button>' : ''}<button class="btn ghost sm" type="button" id="raceAllMonth">Ver o mês todo</button></div>`;
      h += `</div>`;
    } else {
      // Sem dia escolhido: mostra as provas e retiradas de kit do mês, em ordem de data.
      const items = [];
      list.forEach(r => { if (r.date.startsWith(raceMonth)) items.push([r.date, 1, r]); if (r.kitDate && r.kitDate.startsWith(raceMonth)) items.push([r.kitDate, 0, r]); });
      items.sort((a, b) => a[0].localeCompare(b[0]) || a[1] - b[1]);
      h += `<div class="rcal-day"><div class="rmonth">Em ${MONL[m]}</div>`;
      h += items.length ? items.map(([, k, r]) => k ? raceRow(r) : kitRow(r)).join('') : `<p class="muted small">Nenhuma prova neste mês.</p>`;
      h += `<p class="muted small rcal-hint">Toque num dia para ver só aquele dia ou marcar uma prova nova.</p></div>`;
    }
    return h;
  }
  function renderRaces() {
    const box = $('racesCard'); if (!box) return;
    const list = allRaces(), up = list.filter(r => r.date >= today), past = list.filter(r => r.date < today).reverse();
    const ico = { lista: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01"/></svg>', cal: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="5" width="17" height="15" rx="2.5"/><path d="M3.5 10h17M8 3v4M16 3v4"/></svg>' };
    let html = `<div class="card-head"><div><span class="eyebrow">Calendário</span><h2>Próximas provas</h2></div><button class="btn sm" id="raceAdd" type="button">+ Prova</button></div>`;
    html += `<div class="rview" role="group" aria-label="Como mostrar as provas"><button type="button" data-rview="lista" aria-pressed="${raceView === 'lista'}">${ico.lista}Lista</button><button type="button" data-rview="cal" aria-pressed="${raceView === 'cal'}">${ico.cal}Calendário</button></div>`;
    if (raceView === 'cal') html += raceCalHtml(list);
    else {
      html += up.length ? `<p class="muted small">Toque numa prova para editar, excluir, montar o plano ou pôr na agenda.</p>` : `<p class="muted small">Nenhuma prova marcada. Toque em "+ Prova" para adicionar as próximas.</p>`;
      let mk = '';
      up.forEach(r => { const k = r.date.slice(0, 7); if (k !== mk) { mk = k; html += `<div class="rmonth">${MONL[+k.slice(5) - 1]} de ${k.slice(0, 4)}</div>`; } html += raceRow(r); });
      if (past.length) html += `<details class="rpast"><summary>Provas feitas (${past.length})</summary>${past.map(raceRow).join('')}</details>`;
    }
    box.innerHTML = html;
    box.querySelectorAll('[data-rview]').forEach(b => b.onclick = () => { raceView = b.dataset.rview; store.set('pacepro.raceView', raceView); renderRaces(); });
    box.querySelectorAll('[data-rmon]').forEach(b => b.onclick = () => { const y = +raceMonth.slice(0, 4), m = +raceMonth.slice(5) - 1 + +b.dataset.rmon, dt = new Date(y, m, 1); raceMonth = monKey(dt.getFullYear(), dt.getMonth()); renderRaces(); });
    box.querySelectorAll('[data-rday]').forEach(b => b.onclick = () => {
      raceDay = raceDay === b.dataset.rday ? null : b.dataset.rday;
      const rs = raceDay ? list.filter(r => r.date === raceDay) : []; raceOpen = rs.length === 1 ? rs[0].id : null; renderRaces();
    });
    box.querySelectorAll('[data-rgo]').forEach(b => b.onclick = () => { raceDay = b.dataset.rgod; raceMonth = raceDay.slice(0, 7); raceOpen = b.dataset.rgo; renderRaces(); });
    if ($('raceAllMonth')) $('raceAllMonth').onclick = () => { raceDay = null; raceOpen = null; renderRaces(); };
    if ($('raceAddDay')) $('raceAddDay').onclick = () => { raceEdit = null; raceNewDate = raceDay; renderRaceForm(true); };
    box.querySelectorAll('[data-rid]').forEach(b => b.onclick = () => { raceOpen = raceOpen === b.dataset.rid ? null : b.dataset.rid; renderRaces(); });
    const find = id => list.find(r => r.id === id);
    box.querySelectorAll('[data-rplan]').forEach(b => b.onclick = () => { const r = find(b.dataset.rplan); prefillGen(r.dist, r.goal, r.date); });
    box.querySelectorAll('[data-rics]').forEach(b => b.onclick = () => icsFor(find(b.dataset.rics)));
    box.querySelectorAll('[data-redit]').forEach(b => b.onclick = () => { raceEdit = b.dataset.redit; renderRaceForm(true); });
    box.querySelectorAll('[data-rdel]').forEach(b => b.onclick = () => {
      if (b.dataset.armed) { if (b.dataset.rdel === 'plan') extra.hidePlanRace = plan.race; else extra.races = (extra.races || []).filter(r => r.id !== b.dataset.rdel); raceOpen = null; persist(); renderAll(); showToast('Prova removida do calendário.'); return; }
      b.dataset.armed = '1'; b.textContent = 'Toque de novo para confirmar';
    });
    $('raceAdd').onclick = () => { raceEdit = null; renderRaceForm(true); };
  }
  function renderRaceForm(open) {
    const box = $('raceFormCard'); if (!box) return;
    if (!open) { box.hidden = true; return; }
    const r = (raceEdit === 'plan' ? allRaces().find(x => x.id === 'plan') : (extra.races || []).find(x => x.id === raceEdit)) || { name: '', date: raceNewDate, dist: 5, goal: '', place: '', status: 'inscrito' };
    box.hidden = false; raceNewDate = '';
    box.innerHTML = `<div class="card-head"><h2>${raceEdit ? 'Editar prova' : 'Nova prova'}</h2></div><form class="form" id="raceForm" novalidate>` +
      `<label for="rfName" class="full">Nome<input id="rfName" type="text" value="${esc(r.name)}" placeholder="ex.: Corrida da Ponte"></label>` +
      `<label for="rfDate">Data<input id="rfDate" type="date" value="${esc(r.date)}"></label>` +
      `<label for="rfDist">Distância (km)<input id="rfDist" type="text" inputmode="decimal" list="rfDists" value="${esc(String(r.dist).replace('.', ','))}"></label><datalist id="rfDists"><option value="5"><option value="10"><option value="15"><option value="21,1"><option value="42,2"></datalist>` +
      `<label for="rfGoal">Meta (opcional)<input id="rfGoal" type="text" inputmode="numeric" value="${esc(r.goal)}" placeholder="ex.: 55:00"></label>` +
      `<label for="rfStatus">Situação<select id="rfStatus"><option value="inscrito"${r.status === 'inscrito' ? ' selected' : ''}>Inscrito</option><option value="pretendo"${r.status !== 'inscrito' ? ' selected' : ''}>Pretendo correr</option></select></label>` +
      `<label for="rfPlace" class="full">Local (opcional)<input id="rfPlace" type="text" value="${esc(r.place || '')}" placeholder="ex.: Beira Mar, Fortaleza"></label>` +
      `<fieldset class="full xtra"><legend>Retirada do kit (opcional)</legend><div class="form kitf">` +
      `<label for="rfKitDate">Dia<input id="rfKitDate" type="date" value="${esc(r.kitDate || '')}"></label>` +
      `<label for="rfKitPlace">Local<input id="rfKitPlace" type="text" value="${esc(r.kitPlace || '')}" placeholder="ex.: Shopping Iguatemi"></label>` +
      `</div><small class="muted">No dia, o app manda uma notificação para lembrar de pegar o kit.</small></fieldset>` +
      `<div class="row-actions full"><button class="btn" type="submit">Salvar</button><button class="btn ghost" id="rfCancel" type="button">Cancelar</button></div></form><p class="msg" id="rfMsg" hidden></p>`;
    box.scrollIntoView({ block: 'start', behavior: 'smooth' });
    $('rfCancel').onclick = () => renderRaceForm(false);
    $('raceForm').onsubmit = e => {
      e.preventDefault();
      const m = $('rfMsg'), bad = t => { m.hidden = false; m.className = 'msg bad'; m.textContent = t; };
      const name = $('rfName').value.trim(), date = $('rfDate').value, dist = parseFloat($('rfDist').value.replace(',', '.')), goal = $('rfGoal').value.trim();
      if (!name) return bad('Dê um nome para a prova.');
      if (!date) return bad('Escolha a data da prova.');
      if (!(dist > 0 && dist <= 100)) return bad('Escreva a distância em km, como 5, 10 ou 21,1.');
      if (goal && !toSec(goal)) return bad('Escreva a meta como 55:00 ou 1:59:00.');
      const kitDate = $('rfKitDate').value, kitPlace = $('rfKitPlace').value.trim();
      if (kitDate && kitDate > date) return bad('O dia da retirada do kit precisa ser antes da prova (ou no mesmo dia).');
      if (kitPlace && !kitDate) return bad('Escolha o dia da retirada do kit.');
      const item = { id: raceEdit && raceEdit !== 'plan' ? raceEdit : 'r' + Date.now().toString(36), name, date, dist, goal, place: $('rfPlace').value.trim(), status: $('rfStatus').value, kitDate: kitDate || '', kitPlace: kitDate ? kitPlace : '' };
      if (raceEdit === 'plan' && plan && date !== plan.race) extra.hidePlanRace = plan.race;
      extra.races = (extra.races || []).filter(x => x.id !== item.id).concat(item);
      raceEdit = null; raceOpen = item.id; raceDay = item.date; raceMonth = item.date.slice(0, 7); persist(); renderRaceForm(false); renderAll();
      if (!plan) { prefillGen(item.dist, item.goal, item.date); showToast(item.goal ? 'Prova salva. Confira os dados e toque em "Gerar plano".' : 'Prova salva. Agora escreva a sua meta para gerar o plano.'); if (!item.goal) setTimeout(() => $('gGoal').focus(), 300); }
      else showToast(kitDate && !pushMeta().on ? 'Prova salva. Ative as notificações em Ajustes para receber o lembrete do kit.' : 'Prova salva.');
    };
  }

  /* ---------- Últimos treinos no Início ---------- */
  // Desenho do percurso a partir do polyline resumido do Strava.
  function decodePoly(str) {
    const pts = []; let i = 0, lat = 0, lng = 0;
    while (i < str.length) {
      for (const k of [0, 1]) {
        let r = 0, sh = 0, b;
        do { b = str.charCodeAt(i++) - 63; r |= (b & 31) << sh; sh += 5; } while (b >= 32 && i < str.length);
        const v = r & 1 ? ~(r >> 1) : r >> 1;
        if (k === 0) lat += v; else lng += v;
      }
      pts.push([lat / 1e5, lng / 1e5]);
    }
    return pts;
  }
  // Miniatura padrão da esteira: o "percurso" é a volta da lona entre os dois rolos.
  function treadSvg() {
    return `<svg class="route tread" viewBox="0 0 64 64" aria-hidden="true"><path d="M7 49H47a6 6 0 0 0 6-5.5L57 17H43"/><circle class="s" cx="7" cy="49" r="2.8"/><circle class="e" cx="43" cy="17" r="2.8"/></svg>`;
  }
  function routeSvg(poly, size, indoor) {
    size = size || 64;
    let pts; try { pts = poly ? decodePoly(poly) : []; } catch (e) { pts = []; }
    if (pts.length < 2 && !indoor) return `<svg class="route none" viewBox="0 0 64 64" aria-hidden="true"><circle cx="33" cy="14" r="4.6"/><path d="M20 30l6-7h8l5 5 5-2M30 24l2 12M32 36l7 5-3 8M31 36l-3 8-8 6"/><path d="M16 55h32" style="stroke-width:2.5;opacity:.4"/></svg>`;
    if (pts.length < 2) return `<svg class="route none" viewBox="0 0 64 64" aria-hidden="true"><circle cx="32" cy="15" r="4.6"/><path d="M20 31l5-7h7l5 4 4-2M28 25l3 10M31 35l6 4-4 5M30 35l-2 7-6 6M47 47l3-16 4-4"/><path class="d" d="M15 51l32-3"/></svg>`;
    const c = Math.cos(pts[0][0] * Math.PI / 180);
    const xs = pts.map(p => p[1] * c), ys = pts.map(p => -p[0]);
    const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
    const span = Math.max(x1 - x0, y1 - y0) || 1, pad = 7, k = (size - 2 * pad) / span;
    const ox = pad + ((size - 2 * pad) - (x1 - x0) * k) / 2, oy = pad + ((size - 2 * pad) - (y1 - y0) * k) / 2;
    const P = i => `${(ox + (xs[i] - x0) * k).toFixed(1)},${(oy + (ys[i] - y0) * k).toFixed(1)}`;
    const d = 'M' + xs.map((_, i) => P(i)).join('L');
    const [sx, sy] = P(0).split(','), [ex, ey] = P(xs.length - 1).split(',');
    return `<svg class="route" viewBox="0 0 ${size} ${size}" aria-hidden="true"><path d="${d}"/><circle class="s" cx="${sx}" cy="${sy}" r="2.6"/><circle class="e" cx="${ex}" cy="${ey}" r="2.6"/></svg>`;
  }
  // Alguns relógios (ex.: Zepp) mandam a corrida ao Strava sem o percurso resumido. Nesses casos o
  // percurso vem dos dados ponto a ponto e fica guardado no aparelho ('' = corrida sem GPS).
  // pp.polyfix2 = { id: [percurso, hora em que chegou] }; vale 7 dias, como o resto do Strava.
  const polyFix = () => { const o = {}; Object.entries(store.get('pp.polyfix2', {})).forEach(([id, v]) => { if (Array.isArray(v) && isFresh(v[1])) o[id] = v[0]; }); return o; };
  function encodePoly(pts) {
    let out = '', pa = 0, pb = 0;
    const enc = v => { v = v < 0 ? ~(v << 1) : v << 1; let t = ''; while (v >= 0x20) { t += String.fromCharCode((0x20 | (v & 0x1f)) + 63); v >>= 5; } return t + String.fromCharCode(v + 63); };
    for (const [la, lo] of pts) { const a = Math.round(la * 1e5), b = Math.round(lo * 1e5); out += enc(a - pa) + enc(b - pb); pa = a; pb = b; }
    return out;
  }
  let polyBusy = false;
  async function fillMissingPolys(list) {
    if (polyBusy || !strava.connected) return;
    const fix = polyFix(), fixAt = store.get('pp.polyfix2', {}), miss = list.filter(r => r.stravaId && !r.poly && !r.trainer && fix[r.stravaId] === undefined);
    if (!miss.length) return;
    polyBusy = true; let changed = false;
    for (const r of miss) {
      try {
        const s = await getStreams(r.stravaId);
        let poly = '';
        if (s && s.n > 1) { const step = Math.max(1, Math.floor(s.n / 120)), pts = []; for (let i = 0; i < s.n; i += step) pts.push([s.lat[i], s.lon[i]]); pts.push([s.lat[s.n - 1], s.lon[s.n - 1]]); poly = encodePoly(pts); }
        fix[r.stravaId] = poly; fixAt[r.stravaId] = [poly, Date.now()]; changed = true;
        runs.forEach(x => { if (String(x.stravaId) === String(r.stravaId) && poly) x.poly = poly; });
      } catch (e) { if (e.status === 401) break; }
    }
    polyBusy = false;
    if (changed) { store.set('pp.polyfix2', fixAt); store.set(userKey('runs'), runs); renderRecent(); if (view === 'progresso') renderProgress(); }
  }
  function renderRecent() {
    const box = $('recentCard'); if (!box) return;
    const rs = allRuns().slice(-3).reverse();
    if (!rs.length) {
      box.hidden = false;
      box.innerHTML = `<div class="card-head"><h2>Últimos treinos</h2></div><p class="muted small">${strava.connected ? 'Nenhuma corrida nos últimos 90 dias no Strava.' : 'Conecte o Strava para ver aqui seus últimos treinos com o percurso.'}</p>${strava.connected ? '' : '<div class="row-actions"><button class="strava-btn" type="button" data-strava-connect aria-label="Connect with Strava"><img src="/strava/connect-with-strava.svg" alt="Connect with Strava" width="193" height="48"></button></div>'}`;
      return;
    }
    box.hidden = false;
    box.innerHTML = `<div class="card-head"><h2>Últimos treinos</h2><a class="muted small" href="#progresso" data-goto="runsCard">ver todos ›</a></div><div class="recent">` + rs.map(r => {
      const st = done[r.date], a = st && st.analysis, pd = plan && dayAt(r.date);
      const chip = a ? `<span class="chip ${a.status === 'ok' ? 'good' : a.status}">${a.status === 'ok' ? 'No alvo' : a.status === 'warn' ? 'Atenção' : 'Abaixo'}</span>` : '';
      const when = r.date === today ? 'hoje' : r.date === addDays(today, -1) ? 'ontem' : `${WD[D(r.date).getDay()]} ${ddmm(r.date)}`;
      return `<button class="rc" type="button" data-rdate="${r.date}" data-sid="${esc(r.stravaId || '')}">${r.trainer ? treadSvg() : routeSvg(r.poly, 64)}<span class="rc-main"><span class="rc-top"><b>${esc(pd && pd.title && isRunType(pd.type) ? pd.title : r.name)}</b>${chip}</span><small class="muted">${when}${r.trainer ? ' · esteira' : ''}</small>` +
        `<span class="rc-m"><span><b>${r.km.toFixed(2).replace('.', ',')}</b> km</span><span><b>${A.fmtTime(r.sec)}</b></span><span><b>${A.fmtPace(r.sec / r.km)}</b>/km</span>${r.hr ? `<span><b>${r.hr}</b> bpm</span>` : ''}</span></span></button>`;
    }).join('') + `</div>` + PWR;
    bindGoto(box);
    box.querySelectorAll('.rc').forEach(b => b.onclick = () => openRunSheet(b.dataset.sid));
    fillMissingPolys(rs);
  }

  /* ---------- Rotas ---------- */
  const VIEWS = ['hoje', 'plano', 'progresso', 'provas', 'ajustes'];
  function route() {
    const h = (location.hash || '#hoje').slice(1), prev = view; view = VIEWS.includes(h) ? h : 'hoje';
    if (view !== prev) track('aba-' + view);
    document.querySelectorAll('.view').forEach(s => { s.hidden = s.dataset.view !== view; });
    document.querySelectorAll('.tabbar a').forEach(a => a.setAttribute('aria-current', a.dataset.tab === view ? 'page' : 'false'));
    renderHeader();
  }
  window.addEventListener('hashchange', () => { route(); window.scrollTo(0, 0); });
  $('prevWeek').onclick = () => goDay(-7);
  $('nextWeek').onclick = () => goDay(7);
  $('goToday').onclick = () => { selected = today; renderAll(); };
  // Arrastar para o lado na tela Hoje troca o dia.
  (function swipe() {
    let x0 = null, y0 = 0, t0 = 0;
    const area = $('todayStack');
    area.addEventListener('touchstart', e => { if (e.touches.length !== 1 || e.target.closest('.tbl, input, .seg')) { x0 = null; return; } x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; t0 = Date.now(); }, { passive: true });
    area.addEventListener('touchend', e => {
      if (x0 == null) return;
      const dx = e.changedTouches[0].clientX - x0, dy = e.changedTouches[0].clientY - y0; x0 = null;
      if (Math.abs(dx) > 70 && Math.abs(dx) > 2 * Math.abs(dy) && Date.now() - t0 < 600) goDay(dx < 0 ? 1 : -1);
    }, { passive: true });
  })();
  $('syncBtn').onclick = async () => {
    const b = $('syncBtn');
    if (strava.connected) {
      if (b.classList.contains('spin')) return;
      b.classList.add('spin');
      await syncAndAnalyze(false);
      b.classList.remove('spin');
    } else if (strava.checked && strava.configured === false) { location.hash = 'ajustes'; }
    else { try { const j = await api('/api/strava/login'); location.href = j.url; } catch (e) { showToast(e.message, true); } }
  };

  /* ---------- Passo a passo para instalar o app (boas-vindas) ---------- */
  // Descobre o aparelho e o navegador pelo userAgent para mostrar o caminho certo.
  function deviceInfo() {
    const ua = navigator.userAgent || '';
    const ios = /iphone|ipad|ipod/i.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
    const android = /android/i.test(ua);
    const inApp = /FBAN|FBAV|Instagram|Line\/|WhatsApp|Twitter|LinkedInApp|TikTok|musical_ly|GSA\//i.test(ua);
    let browser = 'outro';
    if (ios) browser = /CriOS/.test(ua) ? 'chrome' : /FxiOS/.test(ua) ? 'firefox' : /EdgiOS/.test(ua) ? 'edge' : /OPiOS|OPT\//.test(ua) ? 'opera' : inApp ? 'inapp' : /Safari/.test(ua) ? 'safari' : 'outro';
    else browser = inApp ? 'inapp' : /SamsungBrowser/.test(ua) ? 'samsung' : /EdgA?\//.test(ua) ? 'edge' : /OPR\/|Opera/.test(ua) ? 'opera' : /Firefox\//.test(ua) ? 'firefox' : /Chrome\//.test(ua) ? 'chrome' : /Safari\//.test(ua) ? 'safari' : 'outro';
    const os = ios ? (/ipad/i.test(ua) || /Macintosh/.test(ua) ? 'iPad' : 'iPhone') : android ? 'Android' : 'computador';
    return { ios, android, os, browser };
  }
  const BROWSER_NAME = { safari: 'Safari', chrome: 'Chrome', firefox: 'Firefox', edge: 'Edge', samsung: 'Samsung Internet', opera: 'Opera', inapp: 'navegador de outro app', outro: 'navegador' };
  const ICO_SHARE = '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12M8 7l4-4 4 4"/><path d="M6 11v9h12v-9"/></svg>';
  const ICO_DOTS = '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="5" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="12" cy="19" r="1"/></svg>';
  const ICO_MENU = '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h16"/></svg>';
  function installSteps(d) {
    const done = '<b>Depois, abra o PacePro pelo ícone na tela de início</b> e continue por lá.';
    if (d.browser === 'inapp') return [
      `Você abriu o link dentro de outro app. Toque no menu ${ICO_DOTS} e escolha <b>Abrir no ${d.ios ? 'Safari' : 'Chrome'}</b> (ou no navegador).`,
      'Lá, volte aqui: o passo a passo certo aparece sozinho.'];
    if (d.ios) {
      const ios = d.browser === 'safari' ? [
        `Toque em <b>Compartilhar</b> ${ICO_SHARE} na barra do Safari (embaixo, ou no topo no iPad).`,
        'Role a lista e toque em <b>Adicionar à Tela de Início</b>.',
        'Toque em <b>Adicionar</b>, no canto de cima.']
        : d.browser === 'chrome' ? [
        `Toque em <b>Compartilhar</b> ${ICO_SHARE} ao lado do endereço, no topo.`,
        'Toque em <b>Adicionar à Tela de Início</b> (se não aparecer, toque em "Mais").',
        'Toque em <b>Adicionar</b>.']
        : d.browser === 'firefox' ? [
        `Toque no menu ${ICO_MENU} e depois em <b>Compartilhar</b>.`,
        'Toque em <b>Adicionar à Tela de Início</b> e depois em <b>Adicionar</b>.']
        : [
        `Abra o menu do navegador e procure <b>Compartilhar</b> ${ICO_SHARE}.`,
        'Toque em <b>Adicionar à Tela de Início</b> e depois em <b>Adicionar</b>.',
        'Se não encontrar, abra este site no <b>Safari</b> e faça por lá.'];
      return ios.concat([done + ' No iPhone, só o app instalado recebe notificações.']);
    }
    if (d.android) {
      const a = d.browser === 'samsung' ? [
        `Toque no menu ${ICO_MENU} na barra de baixo.`,
        'Toque em <b>Adicionar página a</b> e depois em <b>Tela inicial</b>.']
        : d.browser === 'firefox' ? [
        `Toque no menu ${ICO_DOTS}.`,
        'Toque em <b>Instalar</b> (ou <b>Adicionar à tela inicial</b>) e confirme.']
        : d.browser === 'edge' ? [
        'Toque no menu <b>···</b> na barra de baixo.',
        'Toque em <b>Adicionar ao telefone</b> e confirme.']
        : d.browser === 'opera' ? [
        `Toque no menu ${ICO_DOTS}.`,
        'Toque em <b>Tela inicial</b> (ou <b>Adicionar à tela inicial</b>) e confirme.']
        : [
        `Toque no menu ${ICO_DOTS}, no canto de cima.`,
        'Toque em <b>Instalar app</b> (ou <b>Adicionar à tela inicial</b>) e depois em <b>Instalar</b>.'];
      return a.concat([done]);
    }
    return d.browser === 'chrome' || d.browser === 'edge' ? [
      'Clique no ícone de instalar na barra de endereço (um monitor com uma seta) e depois em <b>Instalar</b>.',
      'No celular, abra este mesmo endereço para instalar por lá também.']
      : d.browser === 'safari' ? [
      'No menu <b>Arquivo</b>, escolha <b>Adicionar ao Dock</b>.',
      'No celular, abra este mesmo endereço para instalar por lá também.']
      : ['Este navegador não instala apps. Abra este endereço no celular (ou no Chrome) para instalar.'];
  }
  function renderInstallStep() {
    const li = $('wInstall'); if (!li) return;
    const standalone = (window.matchMedia && matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true;
    li.hidden = standalone;
    // Numera só os passos visíveis.
    const steps = [...li.parentElement.children].filter(x => !x.hidden);
    steps.forEach((x, i) => { const n = x.querySelector('.n'); if (n) n.textContent = String(i + 1); });
    $('wTitle').textContent = `Seu plano de treino em ${steps.length} passos`;
    if (standalone) return;
    const d = deviceInfo();
    $('wInstallWho').textContent = `Abre em tela cheia, funciona sem internet e recebe notificações. Detectamos: ${d.os} · ${BROWSER_NAME[d.browser]}.`;
    // Android/Chrome com o pedido de instalação disponível: um botão resolve.
    if (installEvt) {
      $('wInstallHow').innerHTML = '';
      $('wInstallAct').innerHTML = '<button class="btn" type="button" id="wInstallBtn">Instalar o app</button>';
      $('wInstallBtn').onclick = async () => { const e = installEvt; if (!e) return; e.prompt(); try { await e.userChoice; } catch (err) {} installEvt = null; renderInstall(); renderWelcome(); };
      return;
    }
    $('wInstallAct').innerHTML = '';
    $('wInstallHow').innerHTML = installSteps(d).map(t => `<li>${t}</li>`).join('');
  }
  // Último passo: ligar as notificações (mesmo fluxo do botão de Ajustes).
  // Preenche o texto e o botão de ativar notificações (passo das boas-vindas e cartão "Último passo").
  // Devolve true quando já estão ligadas.
  function fillPushStep(txt, act, after) {
    const sup = pushSupported(), perm = sup ? Notification.permission : 'unsupported';
    const on = sup && !!pushMeta().on && perm === 'granted';
    const base = 'Treino do dia, contagem para a prova, retirada do kit e aviso quando um treino novo chegar do Strava.';
    if (on) { txt.textContent = base; act.innerHTML = `<span class="chip good">${CHECK}Notificações ativadas</span>`; return true; }
    if (isIOS() && !isStandalone()) { txt.textContent = 'No iPhone, as notificações só funcionam no app instalado. Instale o PacePro na tela de início, abra pelo ícone e ative por lá.'; act.innerHTML = ''; return false; }
    if (!sup) { txt.textContent = 'Este navegador não recebe notificações. Use o Chrome no Android ou o app instalado no iPhone.'; act.innerHTML = ''; return false; }
    if (push.configured === false) { txt.textContent = 'As notificações ainda não estão disponíveis neste site.'; act.innerHTML = ''; return false; }
    txt.textContent = perm === 'denied' ? 'As notificações estão bloqueadas para o PacePro. Libere nas configurações do navegador ou do celular e toque no botão de novo.' : base;
    act.innerHTML = '<button class="btn" type="button">Ativar notificações</button>';
    const b = act.querySelector('button'); b.disabled = push.busy;
    b.onclick = async () => { b.disabled = true; await $('pushOn').onclick(); after(); };
    return false;
  }
  function renderPushStep() {
    const li = $('wPush'); if (!li) return;
    li.classList.toggle('ok', fillPushStep($('wPushTxt'), $('wPushAct'), renderWelcome));
  }
  // Com o plano pronto, as boas-vindas somem. Se as notificações ainda estiverem desligadas,
  // o último passo continua no Início até a pessoa ativar ou tocar em "Agora não".
  let pushNudgeDone = false;
  function renderPushNudge() {
    const c = $('pushNudge'); if (!c) return;
    const sup = pushSupported(), on = sup && !!pushMeta().on && Notification.permission === 'granted';
    const can = (sup || isIOS()) && push.configured !== false;
    c.hidden = !plan || !can || !!store.get('pp.pushNudge', 0) || (on && !pushNudgeDone);
    if (c.hidden) return;
    const done = fillPushStep($('pnTxt'), $('pnAct'), () => { pushNudgeDone = true; renderPushNudge(); });
    c.classList.toggle('ok', done);
    c.querySelector('h3').textContent = done ? 'Tudo pronto' : 'Ative as notificações';
    c.querySelector('.eyebrow').textContent = done ? 'Notificações ativadas' : 'Último passo';
    if (done) $('pnTxt').textContent = 'Os avisos chegam neste aparelho mesmo com o app fechado. Escolha quais quer receber em Ajustes.';
    const skip = document.createElement('button');
    skip.type = 'button'; skip.className = 'btn ghost'; skip.textContent = done ? 'Fechar' : 'Agora não';
    skip.onclick = () => { store.set('pp.pushNudge', 1); renderPushNudge(); };
    $('pnAct').appendChild(skip);
  }
  function renderWelcome() {
    renderPushStep();
    renderPushNudge();
    renderInstallStep();
    const w = $('wStrava'); if (!w) return;
    w.classList.toggle('ok', strava.connected);
    const a = w.querySelector('.row-actions');
    a.innerHTML = strava.connected ? `<span class="chip good">${CHECK}Strava conectado</span>` : strava.checked && strava.configured === false ? '<span class="muted small">Strava indisponível agora.</span>' : '<button class="strava-btn" type="button" data-strava-connect aria-label="Connect with Strava"><img src="/strava/connect-with-strava.svg" alt="Connect with Strava" width="193" height="48"></button>';
  }
  $('wRace').onclick = () => { location.hash = 'provas'; raceEdit = null; setTimeout(() => renderRaceForm(true), 60); };
  function renderAll() {
    const has = !!plan;
    document.querySelectorAll('[data-no-plan]').forEach(el => { el.hidden = has; });
    document.querySelectorAll('[data-needs-plan]').forEach(el => { el.hidden = !has; });
    if (has) { renderSummary(); renderAdjust(); renderWorkout(); renderDiet(); renderPlan(); renderRace(); renderTest(); renderWeekSum(); renderNext(); renderRecent(); }
    renderProgress(); renderVolume(); renderCadence(); renderZones(); renderWeight(); renderWxSettings(); renderSettings(); renderHr(); renderInstall(); renderPush(); renderUpdate(); renderRaces(); renderWelcome(); renderAcct(); bindStravaButtons(); route();
  }
  function bindStravaButtons() {
    document.querySelectorAll('[data-strava-connect]').forEach(b => {
      b.onclick = async () => {
        b.disabled = true;
        try { track('strava-clique-conectar'); const j = await api('/api/strava/login'); location.href = j.url; }
        catch (e) { b.disabled = false; showToast(e.message, true); }
      };
    });
  }
  document.querySelectorAll('[data-example]').forEach(b => b.onclick = async () => { try { resetPlanExtras(); setPlanMd(await examplePlanMd(), 'exemplo'); } catch (e) { showToast('Não consegui carregar o exemplo.', true); } });
  $('bkSave').onclick = () => {
    // Sem dados do Strava no arquivo (regra dos 7 dias). Depois de restaurar, o app busca de novo no Strava.
    const blob = new Blob([JSON.stringify({ app: 'pacepro', v: 3, plan_md: planMd, done: doneNoStrava(done), extra }, null, 1)], { type: 'application/json' });
    const el = document.createElement('a'); el.href = URL.createObjectURL(blob); el.download = `pacepro-backup-${today}.json`;
    document.body.appendChild(el); el.click(); el.remove(); setTimeout(() => URL.revokeObjectURL(el.href), 1000);
  };
  $('bkFile').onchange = async e => {
    const f = e.target.files[0]; e.target.value = ''; if (!f) return;
    try {
      const j = JSON.parse(await f.text());
      if (!j || j.app !== 'pacepro') throw new Error();
      done = keepLocalStrava(doneNoStrava(j.done), done); extra = { ...defaultExtra(), ...(j.extra || {}) };
      setPlanMd(j.plan_md || null, 'salvo'); saveNow(); showToast('Backup restaurado.');
    } catch (err) { showToast('Esse arquivo não é um backup do PacePro.', true); }
  };

  (async function boot() {
    const params = new URLSearchParams(location.search);
    const q = params.get('strava'), qc = params.get('conta');
    if (q || qc) history.replaceState(null, '', '/' + location.hash);
    loadState();
    if (!plan && !extra.fresh) { try { applyPlanMd(await examplePlanMd(), 'exemplo'); } catch (e) {} }
    if (plan) { clampSelected(); if (plan.race > today) $('gRace').value = plan.race; if (plan.goalSec) $('gGoal').value = A.fmtTime(plan.goalSec); }
    renderAll();
    fetchVer().then(v => { appVer = v; renderUpdate(); });
    loadWx().then(() => { if (plan) renderWorkout(); });
    // Conta antes do Strava: assim este aparelho recebe a versão da nuvem antes de analisar os treinos.
    await checkAccount();
    if (acct.user) { lastAcct = Date.now(); await acctSync(false); }
    renderAcct();
    if (qc === 'ok' && acct.user) track('conta-entrou');
    if (qc === 'erro') showToast('Não consegui entrar com o Google. Tente de novo.', true);
    if (qc === 'config') showToast('O login com Google ainda não foi configurado neste site.', true);
    if (extra.wx && extra.wx.name === 'sua localização') placeName(extra.wx.lat, extra.wx.lon).then(n => { if (n) { extra.wx = { ...extra.wx, name: n }; persist(); renderAll(); } });
    await checkStrava();
    renderSettings();
    if (strava.connected) await syncAndAnalyze(true);
    renderAll();
    if (q === 'ok') { showToast('Strava conectado.'); track('strava-conectado'); }
    if (strava.connected) track('usuario-com-strava');
    pushSync(false).catch(() => {}).then(renderPush);
    if (q === 'erro' || q === 'scope') { location.hash = 'ajustes'; showToast(q === 'scope' ? 'Autorize o acesso às atividades para analisar os treinos.' : 'Não consegui conectar ao Strava. Tente de novo.', true); }
    setInterval(() => { if (plan) renderSummary(); }, 60000);
  })();
})();
