// English tutor (D61), step 6: the HTML reports. Pure string building — no network,
// no external fonts or scripts, so the pages work offline from file://.
//
// Audio: the "hear what I said" button plays a window of the meeting's own me.wav
// (seek + stop at the end), so no audio is copied. "Hear the fix" plays the small
// Kokoro clip made for that phrase (english/tts/*.m4a).
import { CATEGORIES, CATEGORY_LABELS } from "./review.js";
import { PATTERNS } from "./pronunciation.js";

const T = {
  pt: {
    meetingTitle: "Revisão do meu inglês",
    overallTitle: "Meu inglês — visão geral",
    words: "palavras em inglês",
    corrections: "correções",
    per100: "por 100 palavras",
    strengths: "O que você fez bem",
    byCategory: "Correções por categoria",
    said: "Você disse",
    better: "Correção",
    natural: "Mais natural",
    playOriginal: "Ouvir o original",
    playFix: "Ouvir a correção",
    context: "Contexto",
    before: "Antes, os outros disseram",
    fullTurn: "Sua fala completa",
    pronunciation: "Pronúncia",
    experimental: "experimental",
    pronNote:
      "Medido no seu áudio, só no Mac. Mostra com que frequência um modelo de fonemas ouviu o som típico de brasileiro, comparado com o mesmo detector nos colegas da call. Só os destaques com bastante diferença merecem atenção; veja D61.",
    pattern: "Padrão",
    you: "Você",
    colleagues: "Colegas",
    wordsHeard: "Palavras",
    standsOut: "se destaca",
    unreliable: "pouco confiável",
    fillers: "Muletas (por 100 palavras)",
    focus: "Top 3 para focar",
    trend: { improving: "melhorando", worsening: "piorando", stable: "estável", new: "novo", gone: "sumiu", unknown: "poucos dados" },
    habits: "Hábitos recorrentes",
    meetings: "Reuniões revisadas",
    meeting: "Reunião",
    overTime: "Correções por 100 palavras ao longo do tempo",
    categories: "Categorias",
    total: "total",
    per1000: "por 1000 palavras",
    recent: "Correções recentes",
    none: "Nenhuma correção. 🎉",
    noPron: "Sem dados de pronúncia.",
    severity: { high: "alta", medium: "média", low: "baixa" },
    seenIn: "em",
    meetingsWord: "reuniões",
    openMeeting: "abrir",
    example: "Exemplo",
    model: "Revisado por",
    summary: "Resumo",
    updated: "Atualizado",
  },
  en: {
    meetingTitle: "My English review",
    overallTitle: "My English — overview",
    words: "English words",
    corrections: "corrections",
    per100: "per 100 words",
    strengths: "What you did well",
    byCategory: "Corrections by category",
    said: "You said",
    better: "Correction",
    natural: "More natural",
    playOriginal: "Hear the original",
    playFix: "Hear the fix",
    context: "Context",
    before: "Just before, the others said",
    fullTurn: "Your full turn",
    pronunciation: "Pronunciation",
    experimental: "experimental",
    pronNote:
      "Measured on your audio, on this Mac only. Shows how often a phoneme model heard the typical Brazilian sound, next to the same detector on your colleagues in the call. Only highlighted rows show a clear gap; see D61.",
    pattern: "Pattern",
    you: "You",
    colleagues: "Colleagues",
    wordsHeard: "Words",
    standsOut: "stands out",
    unreliable: "unreliable",
    fillers: "Fillers (per 100 words)",
    focus: "Top 3 to focus on",
    trend: { improving: "improving", worsening: "getting worse", stable: "steady", new: "new", gone: "gone", unknown: "not enough data" },
    habits: "Recurring habits",
    meetings: "Reviewed meetings",
    meeting: "Meeting",
    overTime: "Corrections per 100 words over time",
    categories: "Categories",
    total: "total",
    per1000: "per 1000 words",
    recent: "Recent corrections",
    none: "No corrections. 🎉",
    noPron: "No pronunciation data.",
    severity: { high: "high", medium: "medium", low: "low" },
    seenIn: "in",
    meetingsWord: "meetings",
    openMeeting: "open",
    example: "Example",
    model: "Reviewed by",
    summary: "Summary",
    updated: "Updated",
  },
};
const tr = (lang) => T[lang] || T.en;

/** HTML-escape. Pure. */
export function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

const catLabel = (c, lang) => (CATEGORY_LABELS[c] && (CATEGORY_LABELS[c][lang] || CATEGORY_LABELS[c].en)) || c;
const patLabel = (p, lang) => (PATTERNS[p] && (PATTERNS[p][lang] || PATTERNS[p].en)) || p;
const pct = (x) => (x == null ? "—" : `${Math.round(x * 100)}%`);
const sec = (ms) => (ms / 1000).toFixed(2);

const PLAY = `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 2.8v10.4c0 .6.7 1 1.2.6l8-5.2a.7.7 0 0 0 0-1.2l-8-5.2C4.7 1.8 4 2.2 4 2.8z"/></svg>`;
const SPARK = `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1l1.6 4.4L14 7l-4.4 1.6L8 13l-1.6-4.4L2 7l4.4-1.6z"/></svg>`;

const playButton = ({ src, start, end, label, kind = "orig" }) =>
  `<button class="play ${kind}" data-src="${esc(src)}"${start != null ? ` data-start="${sec(start)}" data-end="${sec(end)}"` : ""}>${kind === "fix" ? SPARK : PLAY}<span>${esc(label)}</span></button>`;

/** Mark the words of `a` that are not in `b` (simple word diff for the cards). Pure. */
export function markDiff(a, b, cls) {
  const norm = (w) => w.toLowerCase().replace(/[^\p{L}\p{N}']/gu, "");
  const other = new Set(String(b || "").split(/\s+/).map(norm));
  return String(a || "")
    .split(/(\s+)/)
    .map((w) => (/^\s+$/.test(w) || !norm(w) || other.has(norm(w)) ? esc(w) : `<mark class="${cls}">${esc(w)}</mark>`))
    .join("");
}

const CSS = `
:root{color-scheme:light dark;--bg:#f5f5f7;--card:#fff;--text:#1d1d1f;--muted:#6e6e73;--line:rgba(0,0,0,.08);--accent:#0071e3;--accent-soft:rgba(0,113,227,.1);--bad:#d70015;--bad-soft:rgba(215,0,21,.09);--good:#1a7f37;--good-soft:rgba(36,138,61,.1);--warn:#b25000;--warn-soft:rgba(255,149,0,.14);--shadow:0 1px 2px rgba(0,0,0,.04),0 4px 16px rgba(0,0,0,.05)}
@media (prefers-color-scheme:dark){:root{--bg:#000;--card:#1c1c1e;--text:#f5f5f7;--muted:#98989d;--line:rgba(255,255,255,.1);--accent:#2997ff;--accent-soft:rgba(41,151,255,.16);--bad:#ff6961;--bad-soft:rgba(255,105,97,.14);--good:#30d158;--good-soft:rgba(48,209,88,.14);--warn:#ffb340;--warn-soft:rgba(255,179,64,.16);--shadow:none}}
*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--text);font:15px/1.5 -apple-system,BlinkMacSystemFont,"SF Pro Text","Helvetica Neue",sans-serif;-webkit-font-smoothing:antialiased}
main{max-width:920px;margin:0 auto;padding:48px 24px 96px}
h1{font:700 34px/1.15 -apple-system,BlinkMacSystemFont,"SF Pro Display",sans-serif;letter-spacing:-.02em;margin:0 0 6px}
h2{font:600 22px/1.25 -apple-system,BlinkMacSystemFont,"SF Pro Display",sans-serif;letter-spacing:-.01em;margin:44px 0 14px}
h3{font-size:17px;margin:0 0 10px}
.sub{color:var(--muted);margin:0 0 24px}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin:24px 0}
.stat,.card{background:var(--card);border-radius:18px;box-shadow:var(--shadow);border:1px solid var(--line)}
.stat{padding:16px 18px}.stat b{display:block;font:600 28px/1.1 -apple-system,BlinkMacSystemFont,"SF Pro Display",sans-serif;letter-spacing:-.02em}.stat span{color:var(--muted);font-size:13px}
.card{padding:18px 20px;margin:0 0 12px}
.summary{font-size:16px}
.chips{display:flex;flex-wrap:wrap;gap:8px;margin:0 0 16px}
.chip{display:inline-flex;align-items:center;gap:6px;padding:5px 12px;border-radius:999px;background:var(--card);border:1px solid var(--line);font-size:13px;color:var(--text);text-decoration:none}
.chip b{font-weight:600}
.sev{display:inline-block;font-size:11px;font-weight:600;letter-spacing:.02em;text-transform:uppercase;padding:2px 8px;border-radius:999px}
.sev.high{background:var(--bad-soft);color:var(--bad)}.sev.medium{background:var(--warn-soft);color:var(--warn)}.sev.low{background:var(--accent-soft);color:var(--accent)}
.pair{display:grid;grid-template-columns:110px 1fr;gap:4px 14px;margin:6px 0 12px;font-size:16px}
.pair dt{color:var(--muted);font-size:13px;padding-top:2px}.pair dd{margin:0}
mark.del{background:var(--bad-soft);color:var(--bad);border-radius:4px;padding:0 2px;text-decoration:line-through;text-decoration-thickness:1px}
mark.ins{background:var(--good-soft);color:var(--good);border-radius:4px;padding:0 2px}
.why{color:var(--text);margin:0 0 12px}
.row{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.play{display:inline-flex;align-items:center;gap:6px;border:0;border-radius:999px;padding:6px 14px 6px 11px;font:500 13px -apple-system,BlinkMacSystemFont,sans-serif;cursor:pointer;background:var(--accent-soft);color:var(--accent)}
.play.fix{background:var(--good-soft);color:var(--good)}
.play svg{width:12px;height:12px;fill:currentColor}.play.playing{outline:2px solid currentColor}
details{margin-top:10px}summary{cursor:pointer;color:var(--muted);font-size:13px}
details p{margin:8px 0 0;color:var(--muted);font-size:14px}
.meta{color:var(--muted);font-size:12px;margin-left:auto}
.good{border-left:4px solid var(--good)}
table{width:100%;border-collapse:collapse;font-size:14px}
th,td{text-align:left;padding:10px 8px;border-bottom:1px solid var(--line);vertical-align:top}
th{color:var(--muted);font-weight:500;font-size:12px;text-transform:uppercase;letter-spacing:.04em}
tr.flag td{background:var(--warn-soft)}tr.flag td:first-child{border-radius:10px 0 0 10px}tr.flag td:last-child{border-radius:0 10px 10px 0}
.badge{display:inline-block;font-size:11px;font-weight:600;padding:2px 8px;border-radius:999px;background:var(--warn-soft);color:var(--warn);vertical-align:middle;margin-left:8px;text-transform:uppercase;letter-spacing:.03em}
.muted{color:var(--muted)}.small{font-size:13px}
.trend{white-space:nowrap;font-size:12px;font-weight:600;padding:2px 8px;border-radius:999px;background:var(--line);color:var(--muted)}
.trend.improving,.trend.gone{background:var(--good-soft);color:var(--good)}.trend.worsening,.trend.new{background:var(--bad-soft);color:var(--bad)}
.focus{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:12px}
.focus .card{margin:0}.focus .n{font:700 13px -apple-system,sans-serif;color:var(--accent);letter-spacing:.04em;text-transform:uppercase}
.chart{width:100%;height:auto}.chart .ln{fill:none;stroke:var(--accent);stroke-width:2.5;stroke-linejoin:round;stroke-linecap:round}
.chart .dot{fill:var(--accent)}.chart .ax{stroke:var(--line)}.chart text{fill:var(--muted);font-size:11px}
.spark{width:90px;height:24px}.spark path{fill:none;stroke:var(--accent);stroke-width:1.8}
a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}
footer{margin-top:56px;color:var(--muted);font-size:12px}
`;

const SCRIPT = `
const player=new Audio();let stopAt=null,current=null;
player.addEventListener('timeupdate',()=>{if(stopAt!=null&&player.currentTime>=stopAt){player.pause();}});
player.addEventListener('pause',()=>{if(current)current.classList.remove('playing');current=null;});
document.addEventListener('click',e=>{const b=e.target.closest('button.play');if(!b)return;
 if(current===b&&!player.paused){player.pause();return;}
 const src=b.dataset.src,start=b.dataset.start;
 const go=()=>{if(start!=null){player.currentTime=parseFloat(start);stopAt=parseFloat(b.dataset.end);}else{player.currentTime=0;stopAt=null;}
   player.play().then(()=>{if(current)current.classList.remove('playing');current=b;b.classList.add('playing');}).catch(err=>alert(err.message));};
 if(player.dataset.src!==src){player.dataset.src=src;player.src=src;player.addEventListener('loadedmetadata',go,{once:true});player.load();}else go();});
`;

const page = (title, body, lang) =>
  `<!doctype html><html lang="${lang === "pt" ? "pt-BR" : "en"}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>${CSS}</style></head><body><main>${body}</main><script>${SCRIPT}</script></body></html>\n`;

function issueCard(i, { lang, audioSrc, ttsBase }) {
  const t = tr(lang);
  const fixed = i.corrected;
  const pairs = [
    `<dt>${t.said}</dt><dd>${markDiff(i.original, fixed, "del")}</dd>`,
    `<dt>${t.better}</dt><dd>${markDiff(fixed, i.original, "ins")}</dd>`,
    i.natural ? `<dt>${t.natural}</dt><dd>${esc(i.natural)}</dd>` : "",
  ].join("");
  const buttons = [
    i.at && audioSrc ? playButton({ src: audioSrc, start: i.at.start, end: i.at.end, label: t.playOriginal }) : "",
    i.tts ? playButton({ src: `${ttsBase}${i.tts}`, label: t.playFix, kind: "fix" }) : "",
  ].join("");
  const ctx = [i.context ? `<p><b>${t.before}:</b> ${esc(i.context)}</p>` : "", i.said ? `<p><b>${t.fullTurn}:</b> ${esc(i.said)}</p>` : ""].join("");
  return `<div class="card"><div class="row" style="margin-bottom:6px"><span class="sev ${esc(i.severity)}">${esc(t.severity[i.severity] || i.severity)}</span><span class="small muted">${esc(i.pattern || "")}</span>${i.at ? `<span class="meta">${clock(i.at.start)}</span>` : ""}</div>
<dl class="pair">${pairs}</dl><p class="why">${esc(i.explanation)}</p><div class="row">${buttons}</div>${ctx ? `<details><summary>${t.context}</summary>${ctx}</details>` : ""}</div>`;
}

const clock = (ms) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
};

function groupedIssues(issues, opts) {
  const t = tr(opts.lang);
  if (!issues.length) return `<div class="card">${t.none}</div>`;
  const order = { high: 0, medium: 1, low: 2 };
  const cats = CATEGORIES.filter((c) => issues.some((i) => i.category === c));
  const chips = cats
    .map((c) => `<a class="chip" href="#${opts.prefix || ""}${c}"><b>${issues.filter((i) => i.category === c).length}</b> ${esc(catLabel(c, opts.lang))}</a>`)
    .join("");
  const sections = cats
    .map((c) => {
      const list = issues.filter((i) => i.category === c).sort((a, b) => order[a.severity] - order[b.severity]);
      return `<h3 id="${opts.prefix || ""}${c}" style="margin-top:24px">${esc(catLabel(c, opts.lang))}</h3>${list.map((i) => issueCard(i, typeof opts.cardOpts === "function" ? opts.cardOpts(i) : opts)).join("")}`;
    })
    .join("");
  return `<div class="chips">${chips}</div>${sections}`;
}

function pronunciationTable(pron, { lang, audioSrc }) {
  const t = tr(lang);
  if (!pron || !pron.patterns) return `<div class="card muted">${t.noPron}</div>`;
  const rows = Object.entries(pron.patterns)
    .filter(([, p]) => p.chances > 0)
    .map(([k, p]) => {
      const unreliable = PATTERNS[k] && PATTERNS[k].reliable === false;
      const words = (p.words || []).slice(0, 5).map((w) => `${esc(w.word)} <span class="muted">${w.hits}/${w.chances}</span>`).join(", ");
      const ex = audioSrc
        ? (p.examples || [])
            .filter((e) => e.ms != null)
            .slice(0, 3)
            .map((e) => playButton({ src: audioSrc, start: Math.max(0, e.ms - 350), end: e.ms + 700, label: e.word }))
            .join(" ")
        : "";
      return `<tr class="${p.flagged ? "flag" : ""}"><td>${esc(patLabel(k, lang))}${p.flagged ? ` <span class="badge">${t.standsOut}</span>` : ""}${unreliable ? ` <span class="muted small">(${t.unreliable})</span>` : ""}</td><td><b>${pct(p.rate)}</b> <span class="muted small">${p.hits}/${p.chances}</span></td><td>${pct(p.baseline)}</td><td>${words || "—"}${ex ? `<div class="row" style="margin-top:6px">${ex}</div>` : ""}</td></tr>`;
    })
    .join("");
  return `<div class="card"><p class="small muted" style="margin-top:0">${t.pronNote}</p><table><thead><tr><th>${t.pattern}</th><th>${t.you}</th><th>${t.colleagues}</th><th>${t.wordsHeard}</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

function fillerChips(fillers, words, lang) {
  const t = tr(lang);
  const list = Object.entries(fillers || {})
    .map(([k, v]) => [k, typeof v === "number" ? (words ? (v / words) * 100 : 0) : v.per100, typeof v === "number" ? null : v.trend])
    .filter(([, v]) => v > 0)
    .sort((a, b) => b[1] - a[1]);
  if (!list.length) return "";
  return `<h2>${t.fillers}</h2><div class="chips">${list
    .map(([k, v, trend]) => `<span class="chip"><b>${v.toFixed(1)}</b> ${esc(k)}${trend && trend !== "unknown" ? ` <span class="trend ${trend}">${t.trend[trend]}</span>` : ""}</span>`)
    .join("")}</div>`;
}

/** One meeting's report. `audioSrc` = path from the report to me.wav; `ttsBase` = prefix for english/tts clips. Pure. */
export function renderMeetingReport({ result: r, lang = "pt", audioSrc = "../me.wav", ttsBase = "" }) {
  const t = tr(lang);
  const per100 = r.words ? ((r.issues.length / r.words) * 100).toFixed(1) : "0";
  const strengths = (r.strengths || [])
    .map(
      (s) =>
        `<div class="card good"><p style="margin:0 0 6px;font-size:16px">“${esc(s.quote)}”</p><p class="muted" style="margin:0 0 8px">${esc(s.why)}</p>${
          s.at ? playButton({ src: audioSrc, start: s.at.start, end: s.at.end, label: t.playOriginal }) : ""
        }</div>`,
    )
    .join("");
  const body = `
<p class="sub">${esc(r.id)}${r.title ? ` · ${esc(r.title)}` : ""}</p>
<h1>${t.meetingTitle}</h1>
<div class="stats"><div class="stat"><b>${r.words}</b><span>${t.words}</span></div><div class="stat"><b>${r.issues.length}</b><span>${t.corrections}</span></div><div class="stat"><b>${per100}</b><span>${t.per100}</span></div></div>
${r.summary ? `<div class="card summary">${esc(r.summary)}</div>` : ""}
${strengths ? `<h2>${t.strengths}</h2>${strengths}` : ""}
<h2>${t.byCategory}</h2>
${groupedIssues(r.issues, { lang, audioSrc, ttsBase })}
<h2>${t.pronunciation} <span class="badge">${t.experimental}</span></h2>
${pronunciationTable(r.pronunciation, { lang, audioSrc })}
${fillerChips(r.fillers, r.verbatimWords || r.words, lang)}
<footer>${t.model}: ${esc(r.provider || "")} · ${esc(r.model || "?")} · ${esc((r.reviewedAt || "").slice(0, 16).replace("T", " "))}</footer>`;
  return page(`${t.meetingTitle} — ${r.id}`, body, lang);
}

/** SVG line chart of [{ label, value }]. Pure. */
export function lineChart(points, { width = 860, height = 200 } = {}) {
  if (!points.length) return "";
  const pad = { l: 34, r: 12, t: 12, b: 28 };
  const max = Math.max(1, ...points.map((p) => p.value)) * 1.1;
  const x = (i) => pad.l + (points.length === 1 ? (width - pad.l - pad.r) / 2 : (i * (width - pad.l - pad.r)) / (points.length - 1));
  const y = (v) => pad.t + (1 - v / max) * (height - pad.t - pad.b);
  const d = points.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p.value).toFixed(1)}`).join(" ");
  const step = Math.max(1, Math.ceil(points.length / 8));
  const labels = points
    .map((p, i) => (i % step === 0 || i === points.length - 1 ? `<text x="${x(i).toFixed(1)}" y="${height - 8}" text-anchor="middle">${esc(p.label)}</text>` : ""))
    .join("");
  const ticks = [0, max / 2, max]
    .map((v) => `<line class="ax" x1="${pad.l}" x2="${width - pad.r}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}"/><text x="${pad.l - 6}" y="${(y(v) + 4).toFixed(1)}" text-anchor="end">${v.toFixed(1)}</text>`)
    .join("");
  const dots = points.map((p, i) => `<circle class="dot" cx="${x(i).toFixed(1)}" cy="${y(p.value).toFixed(1)}" r="3"><title>${esc(p.label)}: ${p.value}</title></circle>`).join("");
  return `<svg class="chart" viewBox="0 0 ${width} ${height}" role="img">${ticks}<path class="ln" d="${d}"/>${dots}${labels}</svg>`;
}

const spark = (vals) => {
  if (vals.length < 2) return "";
  const max = Math.max(...vals, 0.001);
  const d = vals.map((v, i) => `${i ? "L" : "M"}${((i * 88) / (vals.length - 1) + 1).toFixed(1)},${(22 - (v / max) * 20).toFixed(1)}`).join(" ");
  return `<svg class="spark" viewBox="0 0 90 24"><path d="${d}"/></svg>`;
};

/** The report across all meetings. `meetingsPath` = path from the report to data/meetings. Pure. */
export function renderOverallReport({ profile: p, results = [], lang = "pt", meetingsPath = "../meetings", recent = 5 }) {
  const t = tr(lang);
  const trend = (k) => (k && k !== "unknown" ? `<span class="trend ${k}">${t.trend[k] || k}</span>` : "");
  const focus = (p.focus || [])
    .map((f, n) => {
      if (f.kind === "pronunciation") {
        return `<div class="card"><div class="n">${n + 1} · ${t.pronunciation}</div><h3 style="margin-top:6px">${esc(patLabel(f.key, lang))}</h3><p class="small">${t.you} ${pct(f.rate)} · ${t.colleagues} ${pct(f.baseline)}</p><p class="small muted">${(f.words || []).map((w) => esc(w.word)).join(", ")}</p>${trend(f.trend)}</div>`;
      }
      return `<div class="card"><div class="n">${n + 1} · ${esc(catLabel(f.category, lang))}</div><h3 style="margin-top:6px">${esc(f.key)}</h3>${
        f.example ? `<p class="small"><mark class="del">${esc(f.example.original)}</mark><br><mark class="ins">${esc(f.example.corrected)}</mark></p><p class="small muted">${esc(f.example.explanation || "")}</p>` : ""
      }<div class="row">${trend(f.trend)}<span class="small muted">${f.count}×</span></div></div>`;
    })
    .join("");
  const chart = lineChart(p.meetings.map((m) => ({ label: `${m.id.slice(5, 10)} ${m.id.slice(11, 13)}:${m.id.slice(13, 15)}`, value: m.per100 })));
  const catRows = CATEGORIES.map((c) => {
    const k = p.categories[c];
    if (!k || !k.total) return "";
    const series = p.meetings.map((m) => (m.words ? (m.byCategory[c] || 0) / m.words : 0));
    return `<tr><td>${esc(catLabel(c, lang))}</td><td>${k.total}</td><td>${k.per1000}</td><td>${spark(series)}</td><td>${trend(k.trend)}</td></tr>`;
  }).join("");
  const habits = (p.patterns || [])
    .slice(0, 15)
    .map(
      (h) =>
        `<tr><td><b>${esc(h.pattern)}</b><br><span class="small muted">${esc(catLabel(h.category, lang))}</span></td><td>${h.count}× <span class="muted small">${t.seenIn} ${h.meetings} ${t.meetingsWord}</span></td><td class="small">${
          h.examples[0] ? `<mark class="del">${esc(h.examples[0].original)}</mark> → <mark class="ins">${esc(h.examples[0].corrected)}</mark>` : ""
        }</td><td>${trend(h.trend)}</td></tr>`,
    )
    .join("");
  const pron = { patterns: Object.fromEntries(Object.entries(p.pronunciation || {}).map(([k, v]) => [k, { ...v, examples: [] }])) };
  const latest = [...results].sort((a, b) => b.id.localeCompare(a.id)).slice(0, recent);
  const recentIssues = latest.flatMap((r) => r.issues.map((i) => ({ ...i, _m: r.id })));
  const meetingRows = [...p.meetings]
    .reverse()
    .map(
      (m) =>
        `<tr><td><a href="${esc(`${meetingsPath}/${m.id}/english/report.html`)}">${esc(m.id)}</a>${m.title ? `<br><span class="small muted">${esc(m.title)}</span>` : ""}</td><td>${m.words}</td><td>${m.issues}</td><td>${m.per100}</td></tr>`,
    )
    .join("");
  const body = `
<p class="sub">${t.updated} ${esc(p.updatedAt.slice(0, 16).replace("T", " "))}</p>
<h1>${t.overallTitle}</h1>
<div class="stats"><div class="stat"><b>${p.meetingsReviewed}</b><span>${t.meetings}</span></div><div class="stat"><b>${p.words}</b><span>${t.words}</span></div><div class="stat"><b>${
    p.words ? ((p.meetings.reduce((n, m) => n + m.issues, 0) / p.words) * 100).toFixed(1) : "0"
  }</b><span>${t.corrections} ${t.per100}</span></div></div>
${focus ? `<h2>${t.focus}</h2><div class="focus">${focus}</div>` : ""}
${p.meetings.length > 1 ? `<h2>${t.overTime}</h2><div class="card">${chart}</div>` : ""}
<h2>${t.categories}</h2><div class="card"><table><thead><tr><th></th><th>${t.total}</th><th>${t.per1000}</th><th></th><th></th></tr></thead><tbody>${catRows}</tbody></table></div>
${habits ? `<h2>${t.habits}</h2><div class="card"><table><tbody>${habits}</tbody></table></div>` : ""}
<h2>${t.pronunciation} <span class="badge">${t.experimental}</span></h2>
${pronunciationTable(pron, { lang, audioSrc: null })}
${fillerChips(p.fillers, 0, lang)}
<h2>${t.recent}</h2>
${groupedIssues(recentIssues, {
  lang,
  prefix: "r-",
  cardOpts: (i) => ({ lang, audioSrc: `${meetingsPath}/${i._m}/me.wav`, ttsBase: `${meetingsPath}/${i._m}/english/` }),
})}
<h2>${t.meetings}</h2><div class="card"><table><thead><tr><th>${t.meeting}</th><th>${t.words}</th><th>${t.corrections}</th><th>${t.per100}</th></tr></thead><tbody>${meetingRows}</tbody></table></div>
<footer>brain · english tutor (D61)</footer>`;
  return page(t.overallTitle, body, lang);
}
