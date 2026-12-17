'use strict';
/* ==========================================================================
   Exercises: interactive, thumb-friendly practice (content.exercises.exercises).
   Kinds: steps (guided calculation), choice (scenario chain), order, match,
          sort (buckets), write (saved on this device), scenario (career sim with score).
   Every text field may have a "...De" twin, shown with the language switch.
   Finishing an exercise gives XP and completes roadmap items that point at it.
   ========================================================================== */

const EX_KINDS = {
  steps: 'Calculation', choice: 'Decisions', order: 'Put in order', match: 'Match pairs',
  sort: 'Sort it', write: 'Write', scenario: 'Simulation',
};
const EX_XP_DEFAULT = 30;

// ---------------------------------------------------------------- list
function viewExercises() {
  const list = exercises();
  return `
  <header class="page-head"><div><p class="eyebrow">Practice</p><h1>Exercises</h1>
    <p class="muted">Calculations, decisions, sorting and writing. Short and hands-on.</p></div>${headTools()}</header>
  ${quizTabs('exercises')}
  <div class="list">${list.map((x) => {
    const p = state.progress.exercises[x.id];
    return `<a class="row" href="#/ex/${esc(x.id)}">
      <span class="drill-score ${p?.done ? (p.best >= 0.8 ? 'good' : 'mid') : ''}"><span>${p?.done ? ICON.check : '·'}</span></span>
      <span class="row-main"><span class="row-title">${esc(x.title)}</span>
        <span class="row-sub">${esc(EX_KINDS[x.kind] || x.kind)} · ${x.xp || EX_XP_DEFAULT} XP${p?.done ? ` · best ${Math.round((p.best || 0) * 100)}%` : ''}</span></span>
      <span class="chev">${ICON.chev}</span></a>`;
  }).join('') || '<div class="empty">No exercises yet.</div>'}</div>`;
}

// ---------------------------------------------------------------- text helpers
/** English (with glossary links) + German twin when the language switch is on. */
function exText(en, de, block = false) {
  if (!en && !de) return '';
  const fmt = (t) => (block ? markdown(t) : inlineMd(t));
  const showDe = de && state.deOn && state.progress.settings.lang !== 'off';
  return `${en ? linkTerms(fmt(en)) : ''}${showDe ? `<div class="de-twin">${langFlag()} ${fmt(de)}</div>` : ''}`;
}
const exT = (o, f, block = false) => exText(o?.[f], o?.[f + 'De'], block);
const optText = (o) => (typeof o === 'string' ? o : o?.text || '');

// ---------------------------------------------------------------- state
function newExState(x) {
  const E = { id: x.id, started: false, i: 0, right: 0, finished: null };
  if (x.kind === 'order') { E.pool = shuffle((x.items || []).map((_, k) => k)); E.placed = []; E.checked = false; E.attempts = 0; }
  if (x.kind === 'match') {
    const n = (x.pairs || []).length;
    E.lcol = shuffle([...Array(n).keys()]); E.rcol = shuffle([...Array(n).keys()]);
    E.matched = []; E.sel = null; E.mistakes = 0;
  }
  if (x.kind === 'sort') { E.order = shuffle((x.items || []).map((_, k) => k)); E.answers = []; }
  if (x.kind === 'write') { E.checks = []; }
  if (x.kind === 'scenario') { E.total = 0; E.picks = []; }
  return E;
}
function exState(x) { if (!state.ex || state.ex.id !== x.id) state.ex = newExState(x); return state.ex; }

// ---------------------------------------------------------------- view
function viewExercise(id) {
  const x = exerciseById(id);
  if (!x) return `<header class="page-head brief-head"><button class="icon-btn" data-action="back" aria-label="Back">${ICON.back}</button></header><div class="empty">Exercise not found.</div>`;
  const E = exState(x), rec = state.progress.exercises[x.id];
  const head = `<header class="page-head brief-head ex-head">
    <button class="icon-btn" data-action="back" aria-label="Back">${ICON.back}</button>
    <div class="ex-head-main"><p class="eyebrow">${esc(EX_KINDS[x.kind] || 'Exercise')} · ${x.xp || EX_XP_DEFAULT} XP${rec?.done ? ' · done ✓' : ''}</p><h1>${esc(x.title)}</h1></div>
    ${deToggle()}
  </header>`;
  if (E.finished) return head + exFinishHTML(x, E);
  if (!E.started) {
    return `${head}
    ${x.intro || x.introDe ? `<section class="card ex-intro prose">${exT(x, 'intro', true)}</section>` : ''}
    ${x.kind === 'write' && state.progress.writes[x.id] ? '<p class="muted small center">Your draft from last time is saved on this device.</p>' : ''}
    <div class="sticky-start"><button class="btn primary wide big" data-action="ex-start">${rec?.done ? 'Do it again' : "Let's go"}</button></div>`;
  }
  const kinds = { steps: exSteps, choice: exChoice, order: exOrder, match: exMatch, sort: exSort, write: exWrite, scenario: exScenario };
  return head + (kinds[x.kind] ? kinds[x.kind](x, E) : `<div class="empty">Unknown exercise type "${esc(x.kind)}".</div>`);
}
function exProgress(n, i) {
  return `<div class="ex-dots">${[...Array(n).keys()].map((k) => `<i class="${k < i ? 'done' : k === i ? 'cur' : ''}"></i>`).join('')}</div>`;
}

// ---- steps: guided calculation with numeric input
function parseNum(s) {
  let t = String(s).trim().replace(/[\s'€$£%]|[a-z]+/gi, '');
  if (t.includes('.') && t.includes(',')) t = t.lastIndexOf(',') > t.lastIndexOf('.') ? t.replace(/\./g, '').replace(',', '.') : t.replace(/,/g, '');
  else if (t.includes(',')) t = t.replace(',', '.');
  const v = Number(t);
  return t === '' || Number.isNaN(v) ? null : v;
}
function exSteps(x, E) {
  const steps = x.steps || [], st = steps[E.i];
  if (!st) return '';
  const res = E.res;   // { ok, revealed, input }
  const unit = st.unit ? `<span class="ex-unit">${esc(st.unit)}</span>` : '';
  return `
  ${x.data || x.dataDe ? `<details class="card ex-data" ${E.dataClosed ? '' : 'open'}><summary>The numbers</summary><div class="prose">${exT(x, 'data', true)}</div></details>` : ''}
  ${exProgress(steps.length, E.i)}
  <section class="card ex-step">
    <p class="prompt-label">Step ${E.i + 1} of ${steps.length}</p>
    <div class="ex-q">${exT(st, 'q')}</div>
    <form data-form="ex-step" class="typed-form" autocomplete="off">
      <input id="ex-num" name="v" class="typed-input ${res ? (res.ok ? 'correct' : res.revealed ? 'wrong' : 'almost') : ''}" inputmode="decimal" enterkeyhint="done"
        value="${esc(res?.input ?? '')}" placeholder="Your answer" ${res?.ok || res?.revealed ? 'readonly' : ''}>${unit}
      ${res?.ok || res?.revealed ? '' : '<button class="btn primary">Check</button>'}
    </form>
    ${res && !res.ok && !res.revealed ? `<p class="verdict almost">Not quite. Try once more${st.hint ? ' or take the hint' : ''}.</p>` : ''}
    ${(st.hint || st.hintDe) && !(res?.ok || res?.revealed) ? (E.hint ? `<div class="ex-hint">${ICON.spark} ${exT(st, 'hint')}</div>` : `<button class="btn ghost" data-action="ex-hint">Show a hint</button>`) : ''}
    ${res?.ok || res?.revealed ? `<div class="ex-feedback ${res.ok ? 'ok' : 'bad'}">
        <p class="verdict ${res.ok ? 'ok' : 'bad'}">${res.ok ? `${ICON.check} Correct` : `The answer is <b class="big-answer">${esc(fmtNum(st.answer))}${st.unit ? ' ' + esc(st.unit) : ''}</b>`}</p>
        ${st.explain || st.explainDe ? `<div class="ex-explain">${exT(st, 'explain')}</div>` : ''}</div>
      <button class="btn primary wide big" data-action="ex-next">${E.i + 1 < steps.length ? 'Next step' : 'Finish'}</button>` : ''}
  </section>`;
}
const fmtNum = (v) => (typeof v === 'number' ? v.toLocaleString('en-GB', { maximumFractionDigits: 4 }) : String(v));
function exSubmitStep(fd) {
  const x = exerciseById(state.ex?.id), E = state.ex; if (!x || !E) return;
  const st = x.steps[E.i];
  if (E.res?.ok || E.res?.revealed) return actions['ex-next']();
  const v = parseNum(fd.v);
  if (v === null) return toast('Type a number');
  const ans = Number(st.answer);
  const tol = st.tolerance ?? Math.max(Math.abs(ans) * 0.01, 0.01);
  const ok = Math.abs(v - ans) <= tol + 1e-9;
  const tries = (E.res?.tries || 0) + 1;
  E.res = { ok, input: fd.v, tries, revealed: !ok && tries >= 2 };
  if (ok) { if (tries === 1 && !E.hint) E.right++; sfx('correct'); } else sfx('wrong');
  render();
  if (ok) floatXP($('#ex-num'), tries === 1 ? 5 : 2);
}

// ---- choice: chain of decisions with feedback per option
function exChoice(x, E) {
  const steps = x.steps || [], st = steps[E.i]; if (!st) return '';
  const picked = E.picked || [];
  const solved = (st.options || []).some((o, k) => o.correct && picked.includes(k));
  const last = picked.length ? st.options[picked[picked.length - 1]] : null;
  return `${exProgress(steps.length, E.i)}
  <section class="card ex-step">
    ${st.situation || st.situationDe ? `<div class="ex-situation"><span class="prompt-label">Situation</span>${exT(st, 'situation')}</div>` : ''}
    <div class="ex-q">${exT(st, 'q')}</div>
    <div class="options">${(st.options || []).map((o, k) => {
      const cls = picked.includes(k) ? (o.correct ? 'correct' : 'wrong') : solved ? 'dim' : '';
      return `<button class="opt ${cls}" data-action="ex-choice" data-k="${k}" ${picked.includes(k) || solved ? 'disabled' : ''}><span class="opt-key">${'ABCDEF'[k]}</span><span>${exText(optText(o), o.textDe)}</span></button>`;
    }).join('')}</div>
    ${last && (last.feedback || last.feedbackDe) ? `<div class="ex-feedback ${last.correct ? 'ok' : 'bad'}"><div>${exT(last, 'feedback')}</div></div>` : ''}
    ${solved ? `<button class="btn primary wide big" data-action="ex-next">${E.i + 1 < steps.length ? 'Next' : 'Finish'}</button>` : ''}
  </section>`;
}

// ---- order: tap items into the right sequence
function exOrder(x, E) {
  const items = x.items || [], n = items.length;
  const itemText = (k) => exText(optText(items[k]), items[k]?.textDe || (x.itemsDe || [])[k]);
  const allPlaced = E.placed.length === n;
  const allRight = E.checked && E.placed.every((k, pos) => k === pos);
  return `
  <p class="muted small">Tap the items in the right order. Tap a placed item to take it back.</p>
  <ol class="ord-list">${E.placed.map((k, pos) => `<li><button class="ord-item placed ${E.checked ? (k === pos ? 'right' : 'wrong') : ''}" data-action="ex-unplace" data-pos="${pos}" ${E.checked ? 'disabled' : ''}>
      <span class="ord-n">${pos + 1}</span><span>${itemText(k)}</span></button></li>`).join('')}
    ${allPlaced ? '' : `<li class="ord-slot"><span class="ord-n">${E.placed.length + 1}</span><span class="muted">…</span></li>`}</ol>
  ${E.pool.length ? `<div class="ord-pool">${E.pool.map((k) => `<button class="ord-item" data-action="ex-place" data-k="${k}"><span>${itemText(k)}</span></button>`).join('')}</div>` : ''}
  ${allPlaced && !E.checked ? '<button class="btn primary wide big" data-action="ex-order-check">Check order</button>' : ''}
  ${E.checked ? `<div class="ex-feedback ${allRight ? 'ok' : 'bad'}"><p class="verdict ${allRight ? 'ok' : 'bad'}">${allRight ? `${ICON.check} Perfect order` : `${E.placed.filter((k, pos) => k === pos).length} of ${n} in the right place`}</p>
      ${allRight && (x.explain || x.explainDe) ? `<div class="ex-explain">${exT(x, 'explain')}</div>` : ''}</div>
    ${allRight ? '<button class="btn primary wide big" data-action="ex-finish">Finish</button>'
      : '<div class="btn-row"><button class="btn primary" data-action="ex-order-retry">Try again</button><button class="btn ghost" data-action="ex-order-solve">Show the solution</button></div>'}` : ''}`;
}

// ---- match: tap a left item, then its partner on the right
function exMatch(x, E) {
  const pairs = x.pairs || [], n = pairs.length;
  const pairText = (k, side) => exText(pairs[k][side], (x.pairsDe || [])[k]?.[side]);
  const btn = (side, k) => {
    const m = E.matched.includes(k), sel = E.sel && E.sel.side === side && E.sel.k === k;
    const bad = E.bad && E.bad[side] === k;
    return `<button class="match-item ${m ? 'matched' : ''} ${sel ? 'sel' : ''} ${bad ? 'wrong' : ''}" data-action="ex-match" data-side="${side}" data-k="${k}" ${m ? 'disabled' : ''}><span>${pairText(k, side)}</span></button>`;
  };
  const done = E.matched.length === n;
  return `
  <p class="muted small">Tap an item on the left, then its partner on the right. ${E.matched.length}/${n} matched${E.mistakes ? ` · ${E.mistakes} miss${E.mistakes > 1 ? 'es' : ''}` : ''}</p>
  <div class="match-grid"><div class="match-col">${E.lcol.map((k) => btn(0, k)).join('')}</div><div class="match-col">${E.rcol.map((k) => btn(1, k)).join('')}</div></div>
  ${done ? `<div class="ex-feedback ok"><p class="verdict ok">${ICON.check} All matched</p>${x.explain || x.explainDe ? `<div class="ex-explain">${exT(x, 'explain')}</div>` : ''}</div>
    <button class="btn primary wide big" data-action="ex-finish">Finish</button>` : ''}`;
}

// ---- sort: put each item into a bucket
function exSort(x, E) {
  const items = x.items || [], buckets = x.buckets || [];
  const cur = E.order[E.i], it = items[cur], last = E.answers[E.answers.length - 1];
  const answeredCur = last && last.k === cur;
  return `${exProgress(items.length, E.i)}
  <section class="card ex-step sort-card">
    ${it ? `<div class="sort-item">${exT(it, 'text')}</div>` : ''}
    ${answeredCur ? `<div class="ex-feedback ${last.ok ? 'ok' : 'bad'}"><p class="verdict ${last.ok ? 'ok' : 'bad'}">${last.ok ? `${ICON.check} Right: ${esc(buckets[it.bucket])}` : `It belongs in <b>${esc(buckets[it.bucket])}</b>`}</p>
      ${it.why || it.whyDe ? `<div class="ex-explain">${exT(it, 'why')}</div>` : ''}
      ${E.i + 1 >= items.length && (x.explain || x.explainDe) ? `<div class="ex-explain">${exT(x, 'explain')}</div>` : ''}</div>
      <button class="btn primary wide big" data-action="ex-next">${E.i + 1 < items.length ? 'Next' : 'Finish'}</button>` : ''}
  </section>
  ${answeredCur ? '' : `<div class="buckets">${buckets.map((b, k) => `<button class="bucket" data-action="ex-sort" data-b="${k}"><b>${esc(b)}</b>${(x.bucketsDe || [])[k] && state.deOn ? `<small>${esc(x.bucketsDe[k])}</small>` : ''}</button>`).join('')}</div>`}`;
}

// ---- write: free text, saved on the device, self-check against a checklist and a model answer
function exWrite(x, E) {
  const text = state.progress.writes[x.id] || '';
  const list = x.checklist || [];
  return `
  <section class="card drill-case"><p class="prompt-label">Your task</p><div class="drill-task">${exT(x, 'prompt')}</div></section>
  <textarea id="ex-write" class="drill-text" rows="9" placeholder="Write in English. It is saved on this device as you type." spellcheck="true" data-ex="${esc(x.id)}">${esc(text)}</textarea>
  <div class="drill-bar"><span class="muted small" id="ex-words">${wordCount(text)} words · saved</span></div>
  ${list.length ? `<h3 class="h3">Check yourself</h3><div class="checklist">${list.map((c, k) => `<label class="check-item ${E.checks.includes(k) ? 'on' : ''}"><input type="checkbox" data-excheck="${k}" ${E.checks.includes(k) ? 'checked' : ''}><span>${exText(optText(c), (x.checklistDe || [])[k])}</span></label>`).join('')}</div>` : ''}
  ${x.model ? `<details class="card model"><summary>Show model answer</summary><div class="prose">${markdown(x.model)}</div>${x.modelDe && state.progress.settings.lang !== 'off' ? `<details class="de"><summary>${langFlag()} ${esc(ui().lang?.deBlock || 'Auf Deutsch')}</summary>${markdown(x.modelDe)}</details>` : ''}</details>` : ''}
  <button class="btn primary wide big ex-finish-btn" data-action="ex-write-done">Finish</button>`;
}

// ---- scenario: decisions with a score and effects, outcome at the end
function exScenario(x, E) {
  const steps = x.steps || [], st = steps[E.i]; if (!st) return '';
  const max = steps.reduce((a, s) => a + Math.max(0, ...(s.options || []).map((o) => Number(o.score) || 0)), 0);
  const pick = E.picks[E.i];
  const o = pick != null ? st.options[pick] : null;
  return `${exProgress(steps.length, E.i)}
  <div class="scen-score"><span class="prompt-label">Score</span><div class="bar"><i style="--w:${max ? (E.total / max * 100).toFixed(1) : 0}%"></i></div><b>${E.total}</b></div>
  <section class="card ex-step">
    ${st.situation || st.situationDe ? `<div class="ex-situation"><span class="prompt-label">${esc(st.label || `Month ${E.i + 1}`)}</span>${exT(st, 'situation')}</div>` : ''}
    <div class="ex-q">${exT(st, 'q')}</div>
    <div class="options">${(st.options || []).map((op, k) => {
      const cls = pick == null ? '' : k === pick ? 'chosen' : 'dim';
      return `<button class="opt ${cls}" data-action="ex-scen" data-k="${k}" ${pick != null ? 'disabled' : ''}><span class="opt-key">${'ABCDEF'[k]}</span><span>${exText(optText(op), op.textDe)}</span></button>`;
    }).join('')}</div>
    ${o ? `<div class="ex-feedback ${(Number(o.score) || 0) >= 2 ? 'ok' : 'bad'}"><p class="verdict ${(Number(o.score) || 0) >= 2 ? 'ok' : 'almost'}">+${Number(o.score) || 0} points</p>
      ${o.effects || o.effectsDe ? `<div class="ex-explain">${exT(o, 'effects')}</div>` : ''}${o.feedback || o.feedbackDe ? `<div class="ex-explain">${exT(o, 'feedback')}</div>` : ''}</div>
      <button class="btn primary wide big" data-action="ex-next">${E.i + 1 < steps.length ? 'Continue' : 'See the outcome'}</button>` : ''}
  </section>`;
}

// ---- finish screen
function exFinishHTML(x, E) {
  const f = E.finished, pct = Math.round(f.score * 100);
  let outcome = '';
  if (x.kind === 'scenario') {
    const oc = (x.outcomes || []).filter((o) => E.total >= (o.min || 0)).sort((a, b) => (b.min || 0) - (a.min || 0))[0];
    if (oc) outcome = `<section class="card ex-outcome"><p class="prompt-label">Outcome · ${E.total} points</p><h2>${esc(oc.title || '')}</h2>${oc.titleDe && state.deOn ? `<p class="de-twin small">${esc(oc.titleDe)}</p>` : ''}<div class="ex-outcome-text">${exT(oc, 'text')}</div></section>`;
  }
  const linked = []; eachItem((it) => { if (it.exercise === x.id) linked.push(it); });
  const next = nextItems(1)[0];
  return `<div class="summary">
    <div class="summary-ring">${ring(f.score, f.score >= 0.75 ? 'var(--accent)' : 'var(--violet)')}<div class="summary-pct">${x.kind === 'write' ? '✓' : `${pct}<small>%</small>`}</div></div>
    <h1>${f.score >= 0.9 ? 'Excellent.' : f.score >= 0.6 ? 'Well done.' : 'Done. Practice makes it stick.'}</h1>
    <p class="muted">+${f.xp} XP${f.first ? '' : ' (repeat)'}${linked.length ? ' · roadmap item completed' : ''}</p>
    ${outcome}
    <div class="summary-actions">
      ${next ? `<button class="btn primary wide big" data-action="open-item" data-id="${esc(next.it.id)}">Next up: ${esc(next.it.title)}</button>` : ''}
      <button class="btn ghost wide" data-action="ex-restart">Do it again</button>
      <a class="btn ghost wide" href="#/roadmap">Roadmap</a>
    </div></div>`;
}
function finishExercise(x, score) {
  const P = state.progress, E = state.ex;
  const rec = P.exercises[x.id] || { attempts: 0, best: 0 };
  const first = !rec.done;
  rec.attempts++; rec.best = Math.max(rec.best || 0, score); rec.done ||= todayStr(); rec.last = todayStr();
  P.exercises[x.id] = rec;
  const base = x.xp || EX_XP_DEFAULT;
  const xp = first ? base : Math.max(3, Math.round(base * 0.2));
  addXP(xp); saveProgress();
  E.finished = { score: clamp(score, 0, 1), xp, first };
  render(); scrollTo(0, 0);
  confetti({ count: score >= 0.8 ? 130 : 70 }); sfx(score >= 0.8 ? 'level' : 'done');
  const n = completeWhere((it) => ['exercise', 'reflect', 'do'].includes(it.type) && it.exercise === x.id, { quiet: false });
  if (!n) setTimeout(() => checkLevelUp(), 400);
}

// ---------------------------------------------------------------- actions
const curEx = () => exerciseById(state.ex?.id);
Object.assign(actions, {
  'ex-start': () => { const x = curEx(); if (!x) return; state.ex.started = true; render(); scrollTo(0, 0); $('#ex-num')?.focus({ preventScroll: true }); },
  'ex-restart': () => { const x = curEx(); if (!x) return; state.ex = newExState(x); state.ex.started = true; render(); scrollTo(0, 0); },
  'ex-hint': () => { state.ex.hint = true; render(); },
  'ex-next': () => {
    const x = curEx(), E = state.ex; if (!x) return;
    const n = x.kind === 'sort' ? (x.items || []).length : (x.steps || []).length;
    if (E.i + 1 >= n) {
      const score = x.kind === 'scenario'
        ? (() => { const max = x.steps.reduce((a, s) => a + Math.max(0, ...(s.options || []).map((o) => Number(o.score) || 0)), 0); return max ? E.total / max : 1; })()
        : E.right / Math.max(1, n);
      return finishExercise(x, score);
    }
    E.i++; E.res = null; E.hint = false; E.picked = [];
    render();
    $('.ex-step')?.scrollIntoView({ block: 'start', behavior: 'smooth' });
  },
  'ex-choice': (el) => {
    const x = curEx(), E = state.ex, st = x.steps[E.i], k = Number(el.dataset.k);
    E.picked = [...(E.picked || []), k];
    if (st.options[k].correct) { if (E.picked.length === 1) E.right++; sfx('correct'); } else sfx('wrong');
    render();
  },
  'ex-place': (el) => { const E = state.ex, k = Number(el.dataset.k); E.pool = E.pool.filter((v) => v !== k); E.placed.push(k); sfx('flip'); render(); },
  'ex-unplace': (el) => { const E = state.ex, pos = Number(el.dataset.pos); const [k] = E.placed.splice(pos, 1); E.pool.push(k); render(); },
  'ex-order-check': () => {
    const E = state.ex, right = E.placed.filter((k, pos) => k === pos).length;
    E.checked = true;
    if (!E.attempts) E.right = right;
    sfx(right === E.placed.length ? 'correct' : 'wrong'); render();
  },
  'ex-order-retry': () => { const E = state.ex; E.attempts++; E.pool = shuffle(E.placed); E.placed = []; E.checked = false; render(); },
  'ex-order-solve': () => { const E = state.ex; E.attempts++; E.placed = [...E.placed].sort((a, b) => a - b); E.pool = []; E.checked = true; render(); },
  'ex-match': (el) => {
    const x = curEx(), E = state.ex, side = Number(el.dataset.side), k = Number(el.dataset.k);
    E.bad = null;
    if (!E.sel || E.sel.side === side) { E.sel = { side, k }; sfx('flip'); return render(); }
    const other = E.sel; E.sel = null;
    if (other.k === k) { E.matched.push(k); sfx('correct'); }
    else { E.mistakes++; E.bad = { [side]: k, [other.side]: other.k }; sfx('wrong'); }
    if (E.matched.length === x.pairs.length) E.right = Math.max(0, x.pairs.length - E.mistakes);
    render();
  },
  'ex-sort': (el) => {
    const x = curEx(), E = state.ex, b = Number(el.dataset.b), k = E.order[E.i];
    const ok = Number(x.items[k].bucket) === b;
    E.answers.push({ k, b, ok }); if (ok) { E.right++; sfx('correct'); } else sfx('wrong');
    render();
  },
  'ex-scen': (el) => {
    const x = curEx(), E = state.ex, k = Number(el.dataset.k);
    if (E.picks[E.i] != null) return;
    E.picks[E.i] = k;
    const sc = Number(x.steps[E.i].options[k].score) || 0;
    E.total += sc; sfx(sc >= 2 ? 'correct' : 'flip');
    render();
    if (sc) floatXP($('.opt.chosen') || el, sc);
  },
  'ex-finish': () => { const x = curEx(); if (!x) return; const n = x.kind === 'match' ? x.pairs.length : (x.items || []).length; finishExercise(x, state.ex.right / Math.max(1, n)); },
  'ex-write-done': () => {
    const x = curEx(); if (!x) return;
    const text = state.progress.writes[x.id] || '';
    if (wordCount(text) < 15) return toast('Write a few sentences first (15+ words)');
    const list = x.checklist || [];
    finishExercise(x, list.length ? Math.max(0.5, state.ex.checks.length / list.length) : 1);
  },
});
document.addEventListener('input', (e) => {
  const t = e.target;
  if (t.id === 'ex-write') {
    state.progress.writes[t.dataset.ex] = t.value; saveProgress();
    const w = $('#ex-words'); if (w) w.textContent = `${wordCount(t.value)} words · saved`;
  }
});
document.addEventListener('change', (e) => {
  const t = e.target;
  if (t.dataset.excheck != null && state.ex) {
    const k = Number(t.dataset.excheck), C = state.ex.checks;
    if (t.checked) { if (!C.includes(k)) C.push(k); } else state.ex.checks = C.filter((v) => v !== k);
    t.closest('.check-item')?.classList.toggle('on', t.checked);
    if (t.checked) sfx('flip');
  }
});
