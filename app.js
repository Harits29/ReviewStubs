
const $ = (id) => document.getElementById(id);
// content (review copy, meta, cast, footer) uses its own face, defaulting to DM Sans;
// titles and headings use the per-template title font in state.font
const CONTENT_FONT_DEFAULT = "'DM Sans', sans-serif";
const state = {
  tpl: "cinematic",
  font: "'EB Garamond', serif",
  contentFont: CONTENT_FONT_DEFAULT,
  accent: "#b794f6", bg: "#1c1233", text: "#f3ecff", // Violet Dusk (Design 1 default)
  backdrops: [], backdropIndex: 0,
  posters: [], posterIndex: 0,
  duotone: 0,   // background filter strength, 0-100 (0 = off by default)
  blur: 0,      // background blur radius in CSS px, 0-100
  bgX: 50,      // backdrop crop position, percentage 0-100
  bgY: 30,      // (cinematic's default is center 30%)
  bgZoom: 1,    // backdrop zoom factor, 1 = cover (100%)
  showFooter: true, // "Letterboxd // username" footer on every card, toggled in the Template tab
  defaults: {
    cinematic: { font:"'EB Garamond', serif",   accent:"#b794f6", bg:"#1c1233", text:"#f3ecff", duotone:0, blur:0 },  // Violet Dusk
    editorial: { font:"'EB Garamond', serif",    accent:"#ffffff", bg:"#0b0b0b", text:"#e8e8e8", duotone:0, blur:0 },  // Mono Ink
    noir:      { font:"'Inter', sans-serif",          accent:"#f0c24b", bg:"#12100e", text:"#f2ede4", duotone:0, blur:10 }, // Noir Gold
    poster:    { font:"'EB Garamond', serif",    accent:"#e65a3a", bg:"#2a0f0e", text:"#fdece2", duotone:0, blur:10 }, // Crimson Night
    editorial2:{ font:"'EB Garamond', serif",   accent:"#f4f1ea", bg:"#0a1a2e", text:"#f4f1ea", duotone:0, blur:0 },  // Midnight Blue
    classic:   { font:"'EB Garamond', serif",   accent:"#5fd3c4", bg:"#0f2a28", text:"#f1f7f3", duotone:0, blur:0 }   // Teal Mint
  }
};
let exportBusy = false, pendingRender = false, exportSettled = false;
let previewOpen = false;
let previewIndex = 0, previewReturnFocus = null;
// Escapes text for HTML text nodes and attributes (quotes included, so user or
// fetched values can never break out of an attribute).
const esc = (s) => String(s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;")
  .replace(/"/g,"&quot;").replace(/'/g,"&#39;");
// hex -> "r,g,b" so CSS can build rgba() shades (html2canvas cannot parse color-mix)
function hexToRgb(hex) {
  let h = String(hex || "").trim().replace(/^#/, "");
  if (h.length === 3) h = h.split("").map(c => c + c).join("");
  if (!/^[0-9a-f]{6}$/i.test(h)) return "242,237,228";
  return parseInt(h.slice(0,2),16) + "," + parseInt(h.slice(2,4),16) + "," + parseInt(h.slice(4,6),16);
}
function stars(rating) {
  if (!rating) return "";
  const full = Math.floor(rating);
  const half = (rating % 1) >= 0.5 ? 1 : 0;
  let out = "";
  for (let i = 0; i < 5; i++) {
    if (i < full) out += "\u2605";
    else if (i === full && half) out += '<span class="star-half"><span class="star-half-fill">\u2605</span>\u2606</span>';
    else out += "\u2606";
  }
  return out;
}
function getData() {
  return {
    title: $("movieTitle").value.trim() || "Untitled film",
    review: $("reviewText").value.trim(),
    rating: parseFloat($("rating").value) || 0,
    poster: $("posterUrl").value.trim(),
    username: $("username").value.trim(),
    backdrop: $("backdropUrl").value.trim(),
    backdrops: state.backdrops,
    director: $("director").value.trim(),
    origin: $("origin").value.trim(),
    year: $("year").value.trim(),
    cast: ($("castList").value.trim() ? $("castList").value.split(",").map(s=>s.trim()).filter(Boolean) : [])
  };
}
function footHtml(d) {
  const user = "Letterboxd" + (d.username ? " // " + esc(d.username) : "");
  return '<div class="sc-foot"><span>' + user + '</span></div>';
}

function pickBackdrop(d) {
  // the backdrop input always holds the currently chosen image (manual or picked)
  return d.backdrop || "";
}
function bgLayer(d) {
  const url = pickBackdrop(d);
  if (!url) return "";
  // percent-encode characters that could terminate the CSS url('...') string
  const safe = String(url).replace(/['"()\\\s]/g,
    ch => "%" + ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0"));
  return '<div class="sc-bg" style="background-image:url(\''+esc(safe)+'\')"></div>';
}

/* ---------- duotone background filter (Canvas so export == preview) ---------- */
const duoImgCache = new Map();   // url -> Promise<HTMLImageElement|null>
const duoOutCache = new Map();   // url|shadow|highlight|strength -> dataURL
let renderSeq = 0;
function loadPlainImage(src) {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}
async function fetchBlobUrl(url, viaProxy) {
  try {
    // no-store on the direct path: the preview loads the same image as a CSS
    // background (no-cors), and reusing that cache entry would fail the CORS check
    const res = await fetch(viaProxy ? "/api/proxy?url=" + encodeURIComponent(url) : url,
      viaProxy ? {} : { mode: "cors", cache: "no-store" });
    if (!res.ok) return "";
    // force an image mime type: /proxy always labels its body text/html
    return URL.createObjectURL(new Blob([await res.arrayBuffer()], { type: "image/jpeg" }));
  } catch (e) { return ""; }
}
// TMDB's image CDN sends Access-Control-Allow-Origin: *, so those images can be
// fetched straight from the browser (no serverless hop / bandwidth). Everything
// else (e.g. Letterboxd images) goes through /api/proxy first.
const DIRECT_CORS_IMG = /^https:\/\/image\.tmdb\.org\//i;
function loadCorsImage(url) {
  if (duoImgCache.has(url)) return duoImgCache.get(url);
  const p = (async () => {
    if (/^(data:|blob:)/i.test(url)) return loadPlainImage(url);
    // direct first for CORS-friendly hosts, /api/proxy first for the rest (works for any allow-listed host, no CORS noise)
    const order = DIRECT_CORS_IMG.test(url) ? [false, true] : [true, false];
    for (const viaProxy of order) {
      const objUrl = await fetchBlobUrl(url, viaProxy);
      if (!objUrl) continue;
      const img = await loadPlainImage(objUrl);
      URL.revokeObjectURL(objUrl);
      if (img && (img.naturalWidth || img.width)) return img;
    }
    return null;
  })();
  duoImgCache.set(url, p);
  p.then(img => { if (!img) duoImgCache.delete(url); });
  return p;
}
function hexToArr(hex) {
  const h = String(hex || "").replace(/^#/, "");
  return [parseInt(h.slice(0,2),16) || 0, parseInt(h.slice(2,4),16) || 0, parseInt(h.slice(4,6),16) || 0];
}
function duotoneCanvas(img, shadowHex, highlightHex, strength) {
  const MAX = 1400; // plenty for the 1080x1920 export
  const nw = img.naturalWidth || img.width || 1, nh = img.naturalHeight || img.height || 1;
  const scale = Math.min(1, MAX / Math.max(nw, nh));
  const w = Math.max(1, Math.round(nw * scale)), h = Math.max(1, Math.round(nh * scale));
  const c = document.createElement("canvas");
  c.width = w; c.height = h;
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(img, 0, 0, w, h);
  const id = ctx.getImageData(0, 0, w, h), p = id.data;
  const s = hexToArr(shadowHex), hi = hexToArr(highlightHex), k = strength;
  for (let i = 0; i < p.length; i += 4) {
    const r = p[i], g = p[i+1], b = p[i+2];
    let t = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    t = t * t * (3 - 2 * t); // smooth S-curve: richer shadows & highlights like Canva's duotone
    p[i]   = r + ((s[0] + (hi[0] - s[0]) * t) - r) * k;
    p[i+1] = g + ((s[1] + (hi[1] - s[1]) * t) - g) * k;
    p[i+2] = b + ((s[2] + (hi[2] - s[2]) * t) - b) * k;
  }
  ctx.putImageData(id, 0, 0);
  return c;
}
const stackBgs = () => [...$("storyStack").querySelectorAll(".sc-bg")];
async function applyDuotone(url, seq) {
  if (!url) return;
  const strength = Math.max(0, Math.min(100, state.duotone)) / 100;
  if (strength <= 0) {
    // 0% = untouched original backdrop; clear any inline grayscale fallback from an earlier render
    stackBgs().forEach(bg => { bg.style.filter = ""; });
    syncPreviewCard();
    return;
  }
  const key = [url, state.bg, state.accent, strength].join("|");
  let data = duoOutCache.get(key);
  if (!data) {
    const img = await loadCorsImage(url);
    if (seq !== renderSeq) return;
    if (!img) {
      // pixels unreadable (CORS): fall back to a plain grayscale look,
      // keeping the adjustable blur from the same CSS variable
      stackBgs().forEach(bg => {
        bg.style.filter = "blur(var(--card-blur, 0px)) grayscale(1) contrast(1.08)";
      });
      syncPreviewCard();
      return;
    }
    data = duotoneCanvas(img, state.bg, state.accent, strength).toDataURL("image/jpeg", 0.9);
    duoOutCache.set(key, data);
    if (duoOutCache.size > 24) duoOutCache.delete(duoOutCache.keys().next().value);
  }
  if (seq !== renderSeq) return;
  // clear any inline grayscale fallback so a recovered backdrop is not double-filtered
  stackBgs().forEach(bg => { bg.style.backgroundImage = 'url("' + data + '")'; bg.style.filter = ""; });
  syncPreviewCard();
}

/* ---------- review pagination: fixed font size, overflow spills onto a new card ---------- */
// These templates keep the reviewer's paragraph breaks; the rest flow as one block.
const PARAGRAPH_TEMPLATES = new Set(["editorial2", "cinematic", "editorial", "noir", "poster", "classic"]);
// Long unbroken runs (URLs, CJK text without spaces, very long words) are split
// into card-sized pieces so they can paginate instead of overflowing the card.
// The pieces are glued back together without spaces when the chunk is rendered.
const MAX_TOKEN_CHARS = 24;
const CJK_CHAR = /[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\ufe30-\ufe4f\uff00-\uffef]/;
function splitLongToken(word) {
  const pieces = [];
  let buf = "";
  const flush = () => { if (buf) { pieces.push(buf); buf = ""; } };
  for (const ch of word) {
    if (CJK_CHAR.test(ch)) { flush(); pieces.push(ch); }
    else buf += ch;
  }
  flush();
  const out = [];
  for (const piece of pieces) {
    if (piece.length <= MAX_TOKEN_CHARS) { out.push(piece); continue; }
    // count code points so surrogate pairs (emoji) are never cut in half
    const cps = Array.from(piece);
    for (let i = 0; i < cps.length; i += MAX_TOKEN_CHARS) {
      out.push(cps.slice(i, i + MAX_TOKEN_CHARS).join(""));
    }
  }
  return out;
}
function splitReviewWords(review, tpl) {
  const raw = String(review || "").trim();
  if (!raw) return [];
  const blocks = PARAGRAPH_TEMPLATES.has(tpl)
    ? raw.split(/\n+/).map(s => s.trim()).filter(Boolean) : [raw];
  return blocks.map(block => {
    // token: { t: text, sp: true when whitespace separated it from the previous token }
    const tokens = [];
    for (const word of block.split(/\s+/).filter(Boolean)) {
      splitLongToken(word).forEach((piece, i) => {
        tokens.push({ t: piece, sp: i === 0 ? tokens.length > 0 : false });
      });
    }
    return tokens;
  }).filter(b => b.length);
}
function remainingWords(paras, pos) {
  if (pos.p >= paras.length) return 0;
  let n = paras[pos.p].length - pos.w;
  for (let i = pos.p + 1; i < paras.length; i++) n += paras[i].length;
  return n;
}
function takeWords(paras, pos, count) {
  const parts = [];
  let p = pos.p, w = pos.w, left = count;
  while (left > 0 && p < paras.length) {
    const tokens = paras[p];
    const take = Math.min(left, tokens.length - w);
    if (take > 0) {
      let s = "";
      for (let i = 0; i < take; i++) {
        const tok = tokens[w + i];
        if (s && tok.sp) s += " ";
        s += tok.t;
      }
      if (s) parts.push(esc(s));
    }
    left -= take; w += take;
    if (w >= tokens.length) { p++; w = 0; }
  }
  const html = PARAGRAPH_TEMPLATES.has(state.tpl)
    ? parts.filter(Boolean).map(s => "<p>" + s + "</p>").join("")
    : parts.filter(Boolean).join(" ");
  return { html, end: { p, w } };
}
function cardInnerHtml(d, pageIndex, chunkHtml, isLast) {
  const tpl = state.tpl;
  const first = pageIndex === 0;
  const posterHtml = d.poster
    ? '<img class="sc-poster" src="'+esc(d.poster)+'" crossorigin="anonymous">'
    : '<div class="sc-poster-ph">no poster</div>';
  let top = "", zone = "", shade = "", extra = "";
  if (tpl === "cinematic") {
    // reference layout: title, then director + (country year), then star rating; review bottom
    const oy = [d.origin, d.year].filter(Boolean).join(" ");
    const meta = '<div class="sc-meta">'
               + (d.director ? '<span class="dir">'+esc(d.director)+'</span>' : '')
               + (oy ? '<span class="oy">'+esc(oy)+'</span>' : '')
               + '</div>';
    const starHtml = d.rating ? '<div class="sc-stars sc-stars-top">'+stars(d.rating)+'</div>' : '';
    top = first
      ? '<div class="sc-title">'+esc(d.title)+'</div>'
        + ((d.director || oy) ? meta : '') + starHtml
      : '';
    zone = (first ? '<h3>Review</h3>' : '') + chunkHtml;
  } else if (tpl === "editorial") {
    // reference layout: poster left, title + (director) + (country year) + star rating right;
    // rule, then "Review" heading + review paragraphs, rule + footer at the bottom
    const edPoster = d.poster
      ? '<img class="sc-ed-poster" src="'+esc(d.poster)+'" crossorigin="anonymous">'
      : '<div class="sc-ed-poster-ph">no poster</div>';
    const oy = [d.origin, d.year].filter(Boolean).join(" ");
    const meta = ((d.director || oy))
      ? '<div class="sc-meta">'
        + (d.director ? '<span class="dir">'+esc(d.director)+'</span>' : '')
        + (oy ? '<span class="oy">'+esc(oy)+'</span>' : '')
        + '</div>'
      : '';
    const starHtml = d.rating ? '<div class="sc-stars sc-stars-top">'+stars(d.rating)+'</div>' : '';
    top = '<div class="sc-head">'
        +   '<div class="sc-poster-wrap">'+edPoster+'</div>'
        +   '<div class="sc-top">'
        +     '<div class="sc-title">'+esc(d.title)+'</div>'
        +     meta + starHtml
        +   '</div>'
        + '</div>';
    zone = '<h3>Review</h3>' + chunkHtml;
  } else if (tpl === "noir") {
    // reference layout: centered poster, title, director + country + year, cast row
    // and star rating in the upper 60%; left-aligned "Review" heading + paragraphs below
    const dirHtml = d.director ? '<span class="dir">'+esc(d.director)+'</span>' : '';
    const oyHtml = (d.origin || d.year)
      ? '<span class="oy">'
        + (d.origin ? '<span>'+esc(d.origin)+'</span>' : '')
        + (d.year ? '<span>'+esc(d.year)+'</span>' : '')
        + '</span>'
      : '';
    const meta = (dirHtml || oyHtml) ? '<div class="sc-meta">' + dirHtml + oyHtml + '</div>' : '';
    const cast = (d.cast || []).slice(0, 4);
    const castHtml = cast.length ? '<div class="sc-cast">' + cast.map(esc).join(' // ') + '</div>' : '';
    const starHtml = d.rating ? '<div class="sc-stars sc-stars-top">' + stars(d.rating) + '</div>' : '';
    top = first
      ? '<div class="sc-band">'
        +   posterHtml
        +   '<div class="sc-title">' + esc(d.title) + '</div>'
        +   meta + castHtml + starHtml
        + '</div>'
      : '';
    zone = (first ? '<h3>Review</h3>' : '') + chunkHtml;
  } else if (tpl === "poster") {
    // reference layout: poster top-left, title rotated down the right rail;
    // meta + star rating + "Review" heading + paragraphs in the left column
    const dirHtml = d.director ? '<span class="dir">'+esc(d.director)+'</span>' : '';
    const oyHtml = (d.origin || d.year)
      ? '<span class="oy">'
        + (d.origin ? '<span>'+esc(d.origin)+'</span>' : '')
        + (d.year ? '<span>'+esc(d.year)+'</span>' : '')
        + '</span>'
      : '';
    const meta = (dirHtml || oyHtml) ? '<div class="sc-meta">' + dirHtml + oyHtml + '</div>' : '';
    const starHtml = d.rating ? '<div class="sc-stars sc-stars-top">' + stars(d.rating) + '</div>' : '';
    top = first
      ? '<div class="sc-band">' + posterHtml + meta + starHtml + '</div>'
      : '';
    // the title lives directly in the card so it can be centred against the full rail
    extra = first ? '<div class="sc-title">' + esc(d.title) + '</div>' : '';
    zone = (first ? '<h3>Review</h3>' : '') + chunkHtml;
  } else if (tpl === "editorial2") {
    shade = '<div class="sc-shade"></div>';
    if (first) {
      const oy = [d.origin, d.year].filter(Boolean).join(" ");
      const meta = (d.director ? '<span class="dir">'+esc(d.director)+'</span>' : '')
                 + (oy ? '<span class="oy">'+esc(oy)+'</span>' : '');
      const cast = (d.cast || []).slice(0, 4).map(c => '<span>'+esc(c)+'</span>').join('');
      top = '<div class="sc-head">'
          +   '<div class="sc-left">'
          +     '<div class="sc-title">'+esc(d.title)+'</div>'
          +     (meta ? '<div class="sc-meta">'+meta+'</div>' : '')
          +   '</div>'
          +   '<div class="sc-divider"></div>'
          +   '<div class="sc-right">' + (d.rating ? '<div class="sc-rating">'+d.rating+'</div>' : '') + '</div>'
          + '</div>'
          + (cast ? '<div class="sc-cast"><span class="cast-label">Cast</span>'+cast+'</div>' : '');
    }
    zone = (first ? '<h3>Review</h3>' : '') + chunkHtml;
  } else if (tpl === "classic") {
    // reference layout: centered title, DIRECTOR  Country  Year, star rating,
    // a big empty middle, centered "Review" heading + paragraphs, then a rule and
    // the brand + username pinned to the bottom
    shade = '<div class="sc-shade"></div>';
    if (first) {
      const dirHtml = d.director ? '<span class="dir">'+esc(d.director)+'</span>' : '';
      const oyHtml = (d.origin || d.year)
        ? '<span class="oy">'
          + (d.origin ? '<span>'+esc(d.origin)+'</span>' : '')
          + (d.year ? '<span>'+esc(d.year)+'</span>' : '')
          + '</span>'
        : '';
      const meta = (dirHtml || oyHtml) ? '<div class="sc-meta">' + dirHtml + oyHtml + '</div>' : '';
      const starHtml = d.rating ? '<div class="sc-stars sc-stars-top">' + stars(d.rating) + '</div>' : '';
      top = '<div class="sc-title">' + esc(d.title) + '</div>' + meta + starHtml;
    }
    zone = (first ? '<h3>Review</h3>' : '') + chunkHtml;
  }
  // rating-only entries have no review text: drop the heading and body, leaving
  // the review slot empty so the footer still pins to the bottom of the card
  const hasReview = !!chunkHtml.trim();
  if (!hasReview) zone = "";
  // footer is a direct child of the review zone so flexbox pins it to the card bottom;
  // the Template tab toggle hides it on every template and on continuation cards
  const foot = state.showFooter ? footHtml(d) : "";
  // continuation cards: same backdrop/duotone/frame, but the review fills the whole card
  // from top to bottom (no 40% zone, no title/meta, only review text + footer)
  if (!first) {
    return bgLayer(d) + shade
         + '<div class="sc-review-zone"><div class="sc-review">' + zone + '</div>' + foot + '</div>';
  }
  return bgLayer(d) + shade
       + extra
       + '<div class="sc-content">' + top + '</div>'
       + '<div class="sc-review-zone"><div class="sc-review">' + zone + '</div>' + foot + '</div>';
}
const BLUR_SCALE_PER_PX = 0.012; // scale the bg up so blur never exposes soft/empty edges
function blurScale(px) { return 1 + Math.max(0, px || 0) * BLUR_SCALE_PER_PX; }
function styleCardVars(el) {
  el.style.setProperty("--card-font", state.font);
  el.style.setProperty("--card-body-font", state.contentFont || CONTENT_FONT_DEFAULT);
  el.style.setProperty("--card-accent", state.accent);
  el.style.setProperty("--card-bg", state.bg);
  el.style.setProperty("--card-text", state.text);
  el.style.setProperty("--card-accent-rgb", hexToRgb(state.accent));
  el.style.setProperty("--card-bg-rgb", hexToRgb(state.bg));
  el.style.setProperty("--card-text-rgb", hexToRgb(state.text));
  const blur = Math.max(0, state.blur || 0);
  el.style.setProperty("--card-blur", blur + "px");
  el.style.setProperty("--card-blur-scale", blurScale(blur).toFixed(3));
  el.style.setProperty("--card-bg-x", state.bgX + "%");
  el.style.setProperty("--card-bg-y", state.bgY + "%");
  el.style.setProperty("--card-bg-zoom", state.bgZoom || 1);
}
// Blur doesn't affect layout/pagination, so the slider can update live without a full render.
function applyBlurVars() {
  const blur = Math.max(0, state.blur || 0);
  const px = blur + "px", scale = blurScale(blur).toFixed(3);
  document.querySelectorAll("#storyStack .story-inner, #measureInner, #previewCardWrap .story-inner").forEach(el => {
    el.style.setProperty("--card-blur", px);
    el.style.setProperty("--card-blur-scale", scale);
  });
}
// Same for the backdrop crop position: it never changes text layout, so update live.
function applyBgPosVars() {
  const x = state.bgX + "%", y = state.bgY + "%", z = state.bgZoom || 1;
  document.querySelectorAll("#storyStack .story-inner, #measureInner, #previewCardWrap .story-inner").forEach(el => {
    el.style.setProperty("--card-bg-x", x);
    el.style.setProperty("--card-bg-y", y);
    el.style.setProperty("--card-bg-zoom", z);
  });
}
const BG_POS_DEFAULTS = { cinematic: { x: 50, y: 30 } };
function defaultBgPos(tpl) { return BG_POS_DEFAULTS[tpl] || { x: 50, y: 50 }; }
function bgZoomLabel(z) {
  return String(Math.round(z * 100) / 100) + "\u00d7";
}
function syncBgPosUI() {
  if ($("bgPosX")) $("bgPosX").value = state.bgX;
  if ($("bgPosY")) $("bgPosY").value = state.bgY;
  if ($("bgZoom")) $("bgZoom").value = Math.round((state.bgZoom || 1) * 100);
  if ($("bgPosXVal")) $("bgPosXVal").textContent = state.bgX + "%";
  if ($("bgPosYVal")) $("bgPosYVal").textContent = state.bgY + "%";
  if ($("bgZoomVal")) $("bgZoomVal").textContent = bgZoomLabel(state.bgZoom || 1);
}
// Title fitting: every template clamps its title to a set number of lines. When a
// title would need more lines than that, shrink its font just enough to fit (down
// to 32% of its base size) so nothing gets clipped. Applied to the measuring card
// too so pagination measures the same layout that gets rendered. Poster titles sit
// on a single-line vertical rail and are fitted by fitPosterTitle instead.
const TITLE_LINES = { cinematic: 4, editorial: 4, noir: 3, editorial2: 4, classic: 3 };
function fitCardTitle(card) {
  const tpl = Object.keys(TITLE_LINES).find(k => card.classList.contains("tpl-" + k));
  if (!tpl) return;
  const t = card.querySelector(".sc-title");
  if (!t) return;
  const maxLines = TITLE_LINES[tpl];
  t.style.fontSize = "";
  const base = parseFloat(getComputedStyle(t).fontSize);
  if (!base) return;
  const min = Math.round(base * 0.32);
  let size = base;
  while (size > min) {
    const cs = getComputedStyle(t);
    const lh = parseFloat(cs.lineHeight) || size * 1.04;
    const prevDisplay = t.style.display, prevClamp = t.style.webkitLineClamp, prevOverflow = t.style.overflow;
    // temporarily un-clamp to read the natural height of the full title
    t.style.display = "block";
    t.style.webkitLineClamp = "unset";
    t.style.overflow = "visible";
    const natural = t.scrollHeight - (parseFloat(cs.paddingBottom) || 0); // exclude descender padding
    t.style.display = prevDisplay;
    t.style.webkitLineClamp = prevClamp;
    t.style.overflow = prevOverflow;
    if (natural <= lh * maxLines + lh * 0.25) break;
    size -= 1;
    t.style.fontSize = size + "px";
  }
}
// Poster title: a display title rotated 90° down the right rail, starting level
// with the poster's top edge. Long titles shrink just enough to stay on one line.
const POSTER_TOP = 172; // poster's top edge, matches .tpl-poster .sc-content padding
function fitPosterTitle(card) {
  if (!card.classList.contains("tpl-poster")) return;
  const t = card.querySelector(".sc-title");
  if (!t) return;
  t.style.fontSize = "";
  t.style.top = "";
  const base = parseFloat(getComputedStyle(t).fontSize) || 164;
  const min = 40;
  const maxLen = 1608; // stops the title 37px above the bottom padding edge
  let size = base;
  while (size > min && t.scrollWidth > maxLen) {
    size = Math.max(min, size - 1);
    t.style.fontSize = size + "px";
  }
  // sit the leading edge of the first glyph exactly on the poster's top edge,
  // offsetting for that glyph's side bearing so it holds for any chosen font
  const cs = getComputedStyle(t);
  const ctx = document.createElement("canvas").getContext("2d");
  ctx.font = cs.fontStyle + " " + cs.fontWeight + " " + cs.fontSize + " " + cs.fontFamily;
  const first = (t.textContent || "").trim().charAt(0);
  const bearing = first ? -ctx.measureText(first).actualBoundingBoxLeft : 0;
  t.style.top = (POSTER_TOP - bearing) + "px";
}
// Normally text is measured on the hidden #storyMeasure card. If the browser lays
// the on-screen cards out larger than that hidden card (mobile text autosizing,
// late font metrics), the retry pass sets this to a live card in #storyStack so
// pagination measures the exact same DOM context the reviewer sees.
let liveMeasure = null;
function fitsChunk(d, pageIndex, chunkHtml) {
  const live = liveMeasure;
  const mc = live ? live.card : $("storyMeasure");
  const mi = live ? live.inner : $("measureInner");
  mc.className = "story " + (live ? "" : "story-measure ") + "tpl-" + state.tpl + (pageIndex > 0 ? " is-continued" : "");
  mi.innerHTML = cardInnerHtml(d, pageIndex, chunkHtml, true);
  styleCardVars(mi);
  fitCardTitle(mc);
  fitPosterTitle(mc);
  const rev = mi.querySelector(".sc-review");
  // scrollHeight = full content height, clientHeight = height the fixed 40% zone gives it
  return !!rev && rev.scrollHeight <= rev.clientHeight + 1;
}
// True when any rendered card clips its review text (scrollHeight exceeds the space
// the card gives the review). Used as a safety net after pagination and on late fonts.
function reviewOverflows(stack) {
  const cards = stack ? stack.children : [];
  for (let i = 0; i < cards.length; i++) {
    const rev = cards[i].querySelector(".sc-review");
    if (rev && rev.clientHeight > 0 && rev.scrollHeight > rev.clientHeight + 2) return true;
  }
  return false;
}
// Break strength after each word: 2 = end of a paragraph, 1 = end of a sentence.
// Pagination prefers the strongest break that still fits on the card so a
// paragraph is never split across cards unless it cannot fit on a card alone.
function reviewBreakLevels(paras, keepParagraphs) {
  const levels = [];
  for (const tokens of paras) {
    for (let i = 0; i < tokens.length; i++) {
      let lvl = 0;
      if (keepParagraphs && i === tokens.length - 1) lvl = 2;
      else if (/[.!?…。！？]["'”’)\]]*$/.test(tokens[i].t)) lvl = 1;
      levels.push(lvl);
    }
  }
  return levels;
}
function paginate(d) {
  const paras = splitReviewWords(d.review, state.tpl);
  if (!paras.length) return [""];
  const keepParagraphs = PARAGRAPH_TEMPLATES.has(state.tpl);
  const levels = reviewBreakLevels(paras, keepParagraphs);
  const startIndex = (pos) => {
    let n = pos.w;
    for (let i = 0; i < pos.p; i++) n += paras[i].length;
    return n;
  };
  const pages = [];
  let pos = { p: 0, w: 0 };
  let index = 0;
  // No page cap: every token is consumed so a long review is never silently dropped.
  while (remainingWords(paras, pos) > 0) {
    const total = remainingWords(paras, pos);
    let lo = 1, hi = total, best = 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const chunk = takeWords(paras, pos, mid);
      if (fitsChunk(d, index, chunk.html)) { best = mid; lo = mid + 1; }
      else hi = mid - 1;
    }
    // shrink the chunk back to the last paragraph break that fits (then sentence
    // break, then word break as a last resort)
    const base = startIndex(pos);
    let cut = 0;
    for (let k = best; k >= 1; k--) {
      if (levels[base + k - 1] === 2) { cut = k; break; }
    }
    if (!cut) {
      for (let k = best; k >= 1; k--) {
        if (levels[base + k - 1] === 1) { cut = k; break; }
      }
    }
    const chunk = takeWords(paras, pos, cut || best);
    pages.push(chunk.html);
    pos = chunk.end;
    index++;
  }
  return pages.length ? pages : [""];
}

function render() {
  // Never swap the card DOM mid-export (e.g. webfonts finishing); replay afterwards.
  if (exportBusy) { pendingRender = true; return; }
  // Keep the "saved" confirmation visible for the replay that follows an export;
  // any later edit is a new state, so clear the old message.
  if (exportSettled) exportSettled = false;
  else setExportStatus("");
  const seq = ++renderSeq;
  const d = getData();
  const stack = $("storyStack");
  const noReview = !d.review;
  const buildCards = (chunks) => {
    const total = chunks.length;
    stack.innerHTML = chunks.map((chunk, i) =>
      '<div class="story tpl-' + state.tpl + (i > 0 ? ' is-continued' : '') + (noReview ? ' no-review' : '') + '" id="storyCard' + i + '" data-page="' + (i + 1) + '">'
      + '<div class="story-inner">' + cardInnerHtml(d, i, chunk, i === total - 1) + '</div></div>'
    ).join("");
    stack.querySelectorAll(".story-inner").forEach(styleCardVars);
    stack.querySelectorAll(".story").forEach(card => { fitCardTitle(card); fitPosterTitle(card); });
    return total;
  };
  let chunks = paginate(d);
  let total = buildCards(chunks);
  // Safety net: if a phone browser renders the on-screen cards taller than the hidden
  // measure card (e.g. text autosizing), re-paginate against a live card so nothing
  // is clipped. The stack is hidden for the retry pass so the probe is invisible.
  if (reviewOverflows(stack)) {
    const first = stack.children[0];
    const inner = first && first.querySelector(".story-inner");
    if (inner) {
      const prevVis = stack.style.visibility;
      stack.style.visibility = "hidden";
      liveMeasure = { card: first, inner };
      try {
        chunks = paginate(d);
        liveMeasure = null;
        total = buildCards(chunks);
      } finally {
        liveMeasure = null;
        stack.style.visibility = prevVis;
      }
    }
  }
  updateExportUI(total);
  applyPreviewScale();
  updateBackdropUI();
  updatePosterUI();
  applyDuotone(pickBackdrop(d), seq);
  syncPreviewCard();
}
// preview only: the real cards stay 1080x1920; the stack is visually shrunk to fit the stage
let previewScale = 1;
let carouselPitch = 0, carouselSlot = 1144, carouselSnapTimer = 0, carouselTouchActive = false;
let carouselActive = -1, carouselTotal = -1, carouselRaf = 0;
let carouselSnapRaf = 0; // rAF id while the snap tween is running
let carouselSnapPos = 0; // visual scroll position (px) of the running snap tween
let carouselSnapTarget = 0; // card index the running snap tween is heading to
// touch drag state: finger movement is applied as a stack shift + card poses, never as
// native scroll, so the active card stays pinned in the centre while neighbours slide
let touchStartX = 0, touchStartY = 0, touchBase = 0, touchPos = 0;
let touchAxis = "", touchLastT = 0, touchVel = 0; // vel in scroll px per ms
const TOUCH_LOCK_PX = 6;
const CAROUSEL_CARD_FRACTION = 0.72; // active card width as a share of the stage, leaves room for neighbours
// Stacked-deck pose (all in unscaled card px): the next/previous card sits just
// behind the active card, shifted sideways and slightly down, so it peeks out
// from behind the active card. Cards two or more slots away are hidden.
const CAROUSEL_NEAR = 2;
// Share of the behind card that shows past the active card. The translate needed
// for that share is computed per layout so it can be capped to the stage margin
// on narrow screens instead of letting the peek get cut off by the viewport.
const CAROUSEL_PEEK_OUT = 0.25;
const CAROUSEL_PEEK_Y = 28, CAROUSEL_PEEK_SCALE = 0.9;
const CAROUSEL_PEEK_INSET = (1 - CAROUSEL_PEEK_SCALE) * 540;
let carouselPeekX = CAROUSEL_PEEK_INSET + CAROUSEL_PEEK_SCALE * 1080 * CAROUSEL_PEEK_OUT;
const CAROUSEL_DEEP_X = 46, CAROUSEL_DEEP_Y = 14, CAROUSEL_DEEP_SCALE = 0.04;

// Deck pose for one card, offset measured in cards from the active one.
// The card's native row slot is cancelled out first, so each card is placed
// relative to the active slot instead of sitting side by side with it.
function applyCarouselTransform(card, offset) {
  const a = Math.abs(offset);
  const sign = offset < 0 ? -1 : 1;
  const near = a < CAROUSEL_NEAR;
  let x, y, sc, opacityNum, z;
  if (!near) {
    x = carouselPeekX - CAROUSEL_DEEP_X;
    y = CAROUSEL_PEEK_Y - CAROUSEL_DEEP_Y;
    sc = CAROUSEL_PEEK_SCALE - CAROUSEL_DEEP_SCALE;
    opacityNum = 0;
    z = 60;
  } else if (a <= 1) {
    x = carouselPeekX * a;
    y = CAROUSEL_PEEK_Y * a;
    sc = 1 - (1 - CAROUSEL_PEEK_SCALE) * a;
    opacityNum = 1;
    z = 100 - Math.round(a * 20);
  } else {
    const k = a - 1;
    // cards past the immediate neighbour tuck deeper behind and fade out
    x = carouselPeekX - CAROUSEL_DEEP_X * k;
    y = CAROUSEL_PEEK_Y - CAROUSEL_DEEP_Y * k;
    sc = CAROUSEL_PEEK_SCALE - CAROUSEL_DEEP_SCALE * k;
    opacityNum = 1 - k * k * (3 - 2 * k); // smooth fade as the third card tucks away
    z = 60;
  }
  const tx = -offset * carouselSlot + sign * x;
  const transform = "translate3d(" + tx.toFixed(2) + "px," + y.toFixed(2) + "px,0) scale(" + sc.toFixed(4) + ")";
  const opacity = String(Math.max(0, Math.min(1, opacityNum)));
  const zIndex = String(z);
  const pointerEvents = a > 1.5 ? "none" : "";
  const willChange = near ? "transform, opacity" : "";
  // cached on the element so scroll frames only touch properties that changed
  if (card._carTransform !== transform) { card._carTransform = transform; card.style.transform = transform; }
  if (card._carOpacity !== opacity) { card._carOpacity = opacity; card.style.opacity = opacity; }
  if (card._carZ !== zIndex) { card._carZ = zIndex; card.style.zIndex = zIndex; }
  if (card._carPE !== pointerEvents) { card._carPE = pointerEvents; card.style.pointerEvents = pointerEvents; }
  if (card._carWC !== willChange) { card._carWC = willChange; card.style.willChange = willChange; }
}
function clearCarouselStyles() {
  const stack = $("storyStack");
  if (!stack) return;
  stack.classList.remove("is-carousel");
  const stage = stack.parentElement && stack.parentElement.parentElement;
  if (stage) stage.classList.remove("is-carousel");
  stack.style.paddingLeft = "";
  stack.style.paddingRight = "";
  stack._snapShift = 0;
  for (const card of stack.children) {
    card.style.transform = "";
    card.style.opacity = "";
    card.style.zIndex = "";
    card.style.pointerEvents = "";
    card.style.willChange = "";
    card._carTransform = card._carOpacity = card._carZ = card._carPE = card._carWC = "";
  }
  const hud = $("carouselHud");
  if (hud) { hud.hidden = true; hud.style.left = ""; hud.style.bottom = ""; }
  carouselPitch = 0;
  carouselActive = -1;
  carouselTotal = -1;
  if (carouselRaf) { cancelAnimationFrame(carouselRaf); carouselRaf = 0; }
  if (carouselSnapRaf) { cancelAnimationFrame(carouselSnapRaf); carouselSnapRaf = 0; }
  clearTimeout(carouselSnapTimer);
  carouselSnapTimer = 0;
}
// the HUD is fixed to the viewport; anchor it over the bottom of the stage so it
// stays put even while the stage scrolls sideways through the cards
function positionCarouselHud() {
  const hud = $("carouselHud"), stage = document.querySelector(".stage");
  if (!hud || !stage) return;
  const r = stage.getBoundingClientRect();
  const left = (r.left + r.width / 2).toFixed(1) + "px";
  const bottom = Math.max(8, window.innerHeight - r.bottom + 10).toFixed(1) + "px";
  if (hud.style.left !== left) hud.style.left = left;
  if (hud.style.bottom !== bottom) hud.style.bottom = bottom;
}
function updateCarouselHud(total, active) {
  const hud = $("carouselHud"), dots = $("carouselDots"), count = $("carouselCount");
  if (!hud || !dots || !count) return;
  if (dots.children.length !== total) {
    dots.innerHTML = "";
    for (let i = 0; i < total; i++) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "carousel-dot";
      b.dataset.index = i;
      b.setAttribute("aria-label", "Show card " + (i + 1));
      b.addEventListener("click", () => scrollToCarouselPage(i));
      dots.appendChild(b);
    }
  }
  [...dots.children].forEach((d, i) => {
    const on = i === active;
    d.classList.toggle("active", on);
    if (on) d.setAttribute("aria-current", "true"); else d.removeAttribute("aria-current");
  });
  count.textContent = (active + 1) + " / " + total;
  hud.hidden = false;
}
function updateCarouselFromScroll(force) {
  const stack = $("storyStack"), stage = stack && stack.parentElement && stack.parentElement.parentElement;
  if (!stack || !stage || !stack.classList.contains("is-carousel") || !carouselPitch) return;
  const cards = stack.children;
  if (!cards.length) return;
  const t = Math.max(0, Math.min(cards.length - 1, stage.scrollLeft / carouselPitch));
  for (let i = 0; i < cards.length; i++) applyCarouselTransform(cards[i], i - t);
  const active = Math.round(t);
  // HUD updates only when the page changes: no per-frame DOM churn or layout reads
  if (force || active !== carouselActive || cards.length !== carouselTotal) {
    carouselActive = active;
    carouselTotal = cards.length;
    updateCarouselHud(cards.length, active);
  }
}
// Snap animation. Native smooth scroll and writing scrollLeft every frame both
// force main-thread scroll commits on iOS Safari, which stutters the deck
// pose. Instead the tween never touches
// scrollLeft while animating: it shifts the stack with a transform (compositor
// only) and poses the cards in the same rAF, then writes the real scroll offset
// once on the final frame together with dropping the shift, so nothing jumps.
// Shift the stack visually by px screen pixels. In "translateX(t) scale(s)" the
// translation is applied after scaling, so t is already in screen px.
function setStackShift(px) {
  const stack = $("storyStack");
  if (!stack) return;
  const local = Math.round(px * 100) / 100;
  if (stack._snapShift === local) return;
  stack._snapShift = local;
  stack.style.transform = local
    ? "translateX(" + local + "px) scale(" + previewScale + ")"
    : "scale(" + previewScale + ")";
}
// Stop a running snap tween. By default the visual position is baked into the
// real scroll offset first, so a finger/wheel/resize can take over seamlessly.
function cancelCarouselSnap(keepPosition) {
  clearTimeout(carouselSnapTimer);
  carouselSnapTimer = 0;
  const stack = $("storyStack"), stage = stack && stack.parentElement && stack.parentElement.parentElement;
  const wasRunning = !!carouselSnapRaf;
  if (wasRunning) { cancelAnimationFrame(carouselSnapRaf); carouselSnapRaf = 0; }
  if (stack && stack._snapShift) {
    if (wasRunning && keepPosition !== false && stage) stage.scrollLeft = Math.round(carouselSnapPos);
    setStackShift(0);
  }
}
// Pose every card for a visual scroll position (px from the first card's slot) and
// refresh the HUD. Reads no layout, so it is safe inside rAF/touchmove handlers.
function poseCarouselAt(pos) {
  const stack = $("storyStack");
  if (!stack || !stack.classList.contains("is-carousel") || !carouselPitch) return;
  const cards = stack.children;
  if (!cards.length) return;
  const t = Math.max(0, Math.min(cards.length - 1, pos / carouselPitch));
  for (let i = 0; i < cards.length; i++) applyCarouselTransform(cards[i], i - t);
  const active = Math.round(t);
  if (active !== carouselActive || cards.length !== carouselTotal) {
    carouselActive = active;
    carouselTotal = cards.length;
    updateCarouselHud(cards.length, active);
  }
}
function snapCarouselTo(index) {
  if (exportBusy) return; // never pose the deck mid-capture
  const stack = $("storyStack"), stage = stack && stack.parentElement && stack.parentElement.parentElement;
  if (!stack || !stage || !stack.classList.contains("is-carousel") || !carouselPitch) return;
  const cards = stack.children;
  if (!cards.length) return;
  const targetCard = Math.max(0, Math.min(cards.length - 1, index));
  carouselSnapTarget = targetCard;
  const target = targetCard * carouselPitch;
  const base = stage.scrollLeft; // real scroll offset, left untouched until the tween lands
  const running = !!carouselSnapRaf;
  if (running) { cancelAnimationFrame(carouselSnapRaf); carouselSnapRaf = 0; }
  // a retarget mid-tween continues from where the previous tween was visually
  const startPos = running ? carouselSnapPos : base;
  const distance = target - startPos;
  const land = (pos) => {
    poseCarouselAt(pos);
    carouselSnapPos = pos;
    // one scroll write + dropping the shift in the same frame = no visible jump
    stage.scrollLeft = pos;
    stack._snapShift = 0;
    stack.style.transform = "scale(" + previewScale + ")";
  };
  const reduced = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (Math.abs(distance) < 0.5 || reduced) { land(target); return; }
  const started = performance.now();
  const duration = Math.min(420, Math.max(220, 220 + Math.abs(distance) * 0.2));
  const easeOut = (p) => 1 - Math.pow(1 - p, 3);
  const frame = (now) => {
    // Abort if the carousel was rebuilt or torn down mid-animation.
    const st = $("storyStack"), stg = st && st.parentElement && st.parentElement.parentElement;
    if (!st || !stg || stg !== stage || !st.classList.contains("is-carousel") || !carouselPitch
        || st.children.length !== cards.length || st.children[0] !== cards[0]) {
      carouselSnapRaf = 0;
      setStackShift(0);
      return;
    }
    const p = Math.min(1, Math.max(0, (now - started) / duration));
    if (p < 1) {
      const pos = startPos + distance * easeOut(p);
      carouselSnapPos = pos;
      // scrollLeft stays at base, so shift the stack by the remaining scroll (px)
      setStackShift(base - pos);
      poseCarouselAt(pos);
      carouselSnapRaf = requestAnimationFrame(frame);
    } else {
      carouselSnapRaf = 0;
      land(target);
    }
  };
  carouselSnapRaf = requestAnimationFrame(frame);
}
function scrollToCarouselPage(i) {
  clearTimeout(carouselSnapTimer);
  carouselSnapTimer = 0;
  snapCarouselTo(i);
}
function scheduleCarouselSnap() {
  clearTimeout(carouselSnapTimer);
  carouselSnapTimer = setTimeout(() => {
    carouselSnapTimer = 0;
    const stack = $("storyStack"), stage = stack && stack.parentElement && stack.parentElement.parentElement;
    if (!stack || !stage || !stack.classList.contains("is-carousel") || !carouselPitch || carouselTouchActive) return;
    const cards = stack.children.length;
    if (!cards) return;
    snapCarouselTo(Math.round(stage.scrollLeft / carouselPitch));
  }, 150);
}
function applyPreviewScale() {
  const stack = $("storyStack"), wrap = stack && stack.parentElement;
  const stage = wrap && wrap.parentElement;
  if (!stack || !wrap || !stage) return;
  // A resize during a snap tween (mobile URL bar, rotation) should rescale towards the
  // card the tween was heading to, not snap back to whichever card is nearest mid-flight.
  const snapTarget = carouselSnapRaf ? carouselSnapTarget : -1;
  // bake any in-flight snap tween into scrollLeft before re-measuring the layout
  cancelCarouselSnap();
  const cs = getComputedStyle(stage);
  const px = (v) => parseFloat(v) || 0;
  const padX = px(cs.paddingLeft) + px(cs.paddingRight);
  const padY = px(cs.paddingTop) + px(cs.paddingBottom);
  // bounded = stage is a viewport-height scroll pane on both desktop and mobile
  const bounded = cs.overflowY === "auto" || cs.overflowY === "scroll";
  // mobile = compact layout with the bottom toolbar; only used for single-card sizing
  const mobile = window.matchMedia("(max-width: 920px)").matches;
  const cards = stack.children.length;
  const gap = parseFloat(getComputedStyle(stack).columnGap) || 0;
  // multi-card previews are a stacked-deck carousel on every viewport (mobile and desktop)
  const carousel = cards > 1;
  // remember which card is being viewed so a rescale (sheet open, window resize) keeps it in view
  let page = 0;
  if (snapTarget >= 0) {
    page = snapTarget;
  } else if (cards > 1 && carouselPitch > 0) {
    page = Math.round(stage.scrollLeft / carouselPitch);
  }
  const innerW = Math.max(160, stage.clientWidth - padX);
  // fit to the stage's inner width (carousel: leave room for the side cards & shadow)
  let scale = (carousel ? innerW * CAROUSEL_CARD_FRACTION : innerW - 20) / 1080;
  if (bounded) {
    // shrink so the card fits fully in view, no cut-off at the bottom
    const availH = Math.max(240, stage.clientHeight - padY - 12);
    scale = Math.min(scale, availH / 1920);
  }
  scale = Math.min(0.62, Math.max(0.14, scale));
  stack.style.transform = "scale(" + scale + ")";
  // extra room for the card's drop shadow
  const extra = bounded ? 24 : 12;
  wrap.style.height = Math.ceil(stack.offsetHeight * scale + extra) + "px";

  if (carousel) {
    stack.classList.add("is-carousel");
    stage.classList.add("is-carousel");
    // symmetric side padding so every card can sit centred in the stage when active
    const sidePad = Math.max(0, (stage.clientWidth - padX - 1080 * scale) / 2);
    // CAROUSEL_PEEK_OUT (25%) of the behind card, capped to the room between the active card and the stage edge
    const wantedPeek = CAROUSEL_PEEK_SCALE * 1080 * CAROUSEL_PEEK_OUT;
    carouselPeekX = CAROUSEL_PEEK_INSET + Math.min(wantedPeek, sidePad / scale);
    const padUnscaled = sidePad / scale;
    stack.style.paddingLeft = padUnscaled + "px";
    stack.style.paddingRight = padUnscaled + "px";
    // the stack is a row now (one card tall), so re-measure the wrap height after switching layout
    wrap.style.height = Math.ceil(stack.offsetHeight * scale + extra) + "px";
    wrap.style.width = Math.ceil(stack.offsetWidth * scale) + "px";
    carouselSlot = 1080 + gap;
    carouselPitch = carouselSlot * scale;
    page = Math.max(0, Math.min(cards - 1, page));
    stage.scrollLeft = Math.round(page * carouselPitch);
    updateCarouselFromScroll(true);
    // the HUD is fixed to the viewport; it only needs re-anchoring on layout changes
    positionCarouselHud();
    previewScale = scale;
    updateBackdropHint(true);
    return;
  }

  clearCarouselStyles();
  if (mobile) {
    // single card: just fit it to the stage width
    wrap.style.width = Math.ceil(stack.offsetWidth * scale) + "px";
    stage.scrollLeft = 0;
  } else {
    wrap.style.width = "";
    stage.scrollLeft = 0;
  }
  previewScale = scale;
  updateBackdropHint(false);
}
// the backdrop bar hint mentions scroll-to-switch; in carousel mode the wheel/drag
// moves through the cards instead, so point at the arrows and keys there
function updateBackdropHint(carousel) {
  const bar = $("backdropBar");
  const hint = bar && bar.querySelector(".backdrop-hint");
  if (!hint) return;
  hint.textContent = carousel
    ? "Use the arrows or press \u2190 \u2192 to switch backdrop"
    : "Scroll on the card or press \u2190 \u2192 to switch";
}
// carousel scroll -> re-pose cards once per frame, then snap to the nearest card when idle
(() => {
  const stage = document.querySelector(".stage");
  if (!stage) return;
  // Touch scrolling can fire several scroll events per frame; coalesce into one rAF
  // so the pose is computed once and never blocks the scroll with layout reads.
  stage.addEventListener("scroll", () => {
    const stack = $("storyStack");
    // A snap tween already poses every frame and owns scrollLeft; ignore its scroll events.
    if (exportBusy || !stack || !stack.classList.contains("is-carousel") || carouselRaf || carouselSnapRaf) return;
    carouselRaf = requestAnimationFrame(() => {
      carouselRaf = 0;
      if (exportBusy || carouselSnapRaf) return;
      const st = $("storyStack");
      if (!st || !st.classList.contains("is-carousel")) return;
      updateCarouselFromScroll();
      if (!carouselTouchActive) scheduleCarouselSnap();
    });
  }, { passive: true });
  // Touch drag: horizontal finger movement poses the cards directly (stack shift +
  // per-card transform) instead of scrolling the stage natively. The active card's
  // pose cancels the shift exactly, so it stays centred while neighbours slide.
  stage.addEventListener("touchstart", (e) => {
    const stack = $("storyStack");
    if (exportBusy || !stack || !stack.classList.contains("is-carousel") || !carouselPitch) return;
    if (e.touches.length !== 1) { touchAxis = "y"; return; } // multi-touch: leave it to the browser
    cancelCarouselSnap(); // grabs mid-snap from the card's resting position
    const t = e.touches[0];
    carouselTouchActive = true;
    touchAxis = "";
    touchStartX = t.clientX;
    touchStartY = t.clientY;
    touchBase = stage.scrollLeft;
    touchPos = touchBase;
    touchLastT = performance.now();
    touchVel = 0;
  }, { passive: true });
  stage.addEventListener("touchmove", (e) => {
    if (!carouselTouchActive || exportBusy) return;
    const stack = $("storyStack");
    if (!stack || !stack.classList.contains("is-carousel") || !carouselPitch || e.touches.length !== 1) {
      carouselTouchActive = false;
      return;
    }
    const t = e.touches[0];
    const dx = t.clientX - touchStartX, dy = t.clientY - touchStartY;
    if (!touchAxis) {
      if (Math.abs(dx) < TOUCH_LOCK_PX && Math.abs(dy) < TOUCH_LOCK_PX) return;
      // horizontal intent drives the deck; vertical intent is left to native scrolling
      touchAxis = Math.abs(dx) > Math.abs(dy) ? "x" : "y";
      if (touchAxis === "y") { carouselTouchActive = false; return; }
    }
    if (touchAxis !== "x") return;
    if (e.cancelable) e.preventDefault(); // swallow native pan so the card cannot follow the finger
    const cards = stack.children;
    const maxPos = Math.max(0, (cards.length - 1) * carouselPitch);
    const pos = Math.max(0, Math.min(maxPos, touchBase - dx));
    const now = performance.now();
    const dt = now - touchLastT;
    if (dt > 0) touchVel = (pos - touchPos) / dt;
    touchLastT = now;
    touchPos = pos;
    setStackShift(touchBase - pos); // scrollLeft stays at base; the shift moves the strip
    poseCarouselAt(pos);
  }, { passive: false });
  const endTouch = () => {
    if (!carouselTouchActive) return;
    const wasDrag = touchAxis === "x";
    carouselTouchActive = false;
    touchAxis = "";
    if (!wasDrag) return;
    const stack = $("storyStack");
    const stg = stack && stack.parentElement && stack.parentElement.parentElement;
    if (!stack || !stg || !stack.classList.contains("is-carousel") || !carouselPitch) return;
    // Bake the dragged position into real scrollLeft in the same frame the shift
    // drops (net zero movement), then let the snap tween take over from there.
    stg.scrollLeft = Math.round(touchPos);
    stack._snapShift = 0;
    stack.style.transform = "scale(" + previewScale + ")";
    const cards = stack.children.length;
    // a quick flick carries to the next card; otherwise settle on the nearest one
    const flick = Math.max(-1, Math.min(1, (touchVel * 180) / carouselPitch));
    const index = Math.round(touchPos / carouselPitch + flick);
    snapCarouselTo(Math.max(0, Math.min(cards - 1, index)));
  };
  stage.addEventListener("touchend", endTouch, { passive: true });
  stage.addEventListener("touchcancel", endTouch, { passive: true });
})();
let previewRaf = 0, previewDeferred = false;
function queuePreviewScale() {
  // never rescale the stack mid-export: the capture needs every card at its native
  // 1080x1920 box; a resize/URL-bar event during capture would shrink the later cards
  if (exportBusy) { previewDeferred = true; return; }
  if (previewRaf) return;
  previewRaf = requestAnimationFrame(() => {
    previewRaf = 0;
    if (exportBusy) { previewDeferred = true; return; }
    applyPreviewScale();
    if (previewOpen) fitPreviewCard();
  });
}
window.addEventListener("resize", queuePreviewScale);
window.addEventListener("orientationchange", queuePreviewScale);
if (window.visualViewport) window.visualViewport.addEventListener("resize", queuePreviewScale);
if (window.ResizeObserver) {
  // catches size changes the window resize event misses (scrollbars, breakpoints, mobile URL bar)
  const stageEl = document.querySelector(".stage");
  let lastW = -1, lastH = -1;
  new ResizeObserver(() => {
    const w = stageEl.clientWidth, h = stageEl.clientHeight;
    if (w === lastW && h === lastH) return;
    lastW = w; lastH = h;
    queuePreviewScale();
  }).observe(stageEl);
}
function updateBackdropUI() {
  const bar = $("backdropBar");
  if (!bar) return;
  const list = state.backdrops;
  const has = !!$("backdropUrl").value.trim();
  bar.hidden = list.length === 0 && !has;
  if (bar.hidden) return;
  const cur = list.indexOf($("backdropUrl").value.trim());
  $("backdropLabel").innerHTML = cur >= 0
    ? "Backdrop <b>" + (cur + 1) + "</b> / " + list.length
    : (has ? "Backdrop <b>custom</b>" : "Backdrop <b>none</b>");
  const multi = list.length > 1;
  ["backdropPrev", "backdropNext"].forEach(id => { const b = $(id); if (b) b.disabled = !multi; });
}
function stepBackdrop(dir) {
  const list = state.backdrops;
  if (!list.length) return;
  const cur = list.indexOf($("backdropUrl").value.trim());
  const idx = cur >= 0 ? (cur + dir + list.length) % list.length : (dir > 0 ? 0 : list.length - 1);
  state.backdropIndex = idx;
  $("backdropUrl").value = list[idx];
  render();
}
$("backdropPrev").addEventListener("click", () => stepBackdrop(-1));
$("backdropNext").addEventListener("click", () => stepBackdrop(1));
function updatePosterUI() {
  const label = $("posterLabel");
  if (!label) return;
  const list = state.posters;
  const cur = list.indexOf($("posterUrl").value.trim());
  const has = !!$("posterUrl").value.trim();
  label.innerHTML = cur >= 0
    ? "Poster <b>" + (cur + 1) + "</b> / " + list.length
    : (has ? "Poster <b>custom</b>" : "Poster <b>none</b>");
  const multi = list.length > 1;
  ["posterPrev", "posterNext"].forEach(id => { const b = $(id); if (b) b.disabled = !multi; });
}
function stepPoster(dir) {
  const list = state.posters;
  if (!list.length) return;
  const cur = list.indexOf($("posterUrl").value.trim());
  const idx = cur >= 0 ? (cur + dir + list.length) % list.length : (dir > 0 ? 0 : list.length - 1);
  state.posterIndex = idx;
  $("posterUrl").value = list[idx];
  render();
}
$("posterPrev")?.addEventListener("click", () => stepPoster(-1));
$("posterNext")?.addEventListener("click", () => stepPoster(1));
$("storyStack").addEventListener("click", (e) => {
  const stack = $("storyStack");
  if (stack.classList.contains("is-carousel") && carouselPitch) {
    const card = e.target.closest && e.target.closest(".story");
    if (card) {
      const idx = [...stack.children].indexOf(card);
      const cur = Math.round(stack.parentElement.parentElement.scrollLeft / carouselPitch);
      if (idx >= 0 && idx !== cur) {
        e.stopPropagation();
        scrollToCarouselPage(idx);
        return;
      }
    }
  }
  if (e.target.closest && e.target.closest(".sc-poster, .sc-ed-poster")) stepPoster(1);
});
let backdropWheelAt = 0;
$("storyStack").addEventListener("wheel", (e) => {
  if (e.ctrlKey) return; // leave pinch-zoom alone
  const stack = $("storyStack");
  const stage = stack.parentElement && stack.parentElement.parentElement;
  if (stack.classList.contains("is-carousel") && stage) {
    // carousel mode: the wheel (vertical or trackpad-horizontal) moves through the cards;
    // the stage's scroll listener re-poses them and snaps to the nearest one when idle
    e.preventDefault();
    let delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    if (e.deltaMode === 1) delta *= 32; // line-mode wheels
    cancelCarouselSnap(); // user input wins over an in-flight snap tween
    stage.scrollLeft += delta;
    scheduleCarouselSnap();
    return;
  }
  if (!state.backdrops.length) return;
  e.preventDefault();
  const now = Date.now();
  if (now - backdropWheelAt < 300 || Math.abs(e.deltaY) < 1) return;
  backdropWheelAt = now;
  stepBackdrop(e.deltaY > 0 ? 1 : -1);
}, { passive: false });
document.addEventListener("keydown", (e) => {
  if (previewOpen) return; // preview overlay owns arrow keys while open
  if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
  if (!state.backdrops.length) return;
  const t = e.target;
  if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
  e.preventDefault();
  stepBackdrop(e.key === "ArrowRight" ? 1 : -1);
});
/* ---------- enlarged card preview (lightbox) ---------- */
function previewCards() {
  const stack = $("storyStack");
  return stack ? [...stack.querySelectorAll(".story")] : [];
}
function activePreviewIndex(total) {
  const stack = $("storyStack");
  const stage = stack && stack.parentElement && stack.parentElement.parentElement;
  if (total > 1 && stack && stack.classList.contains("is-carousel") && stage && carouselPitch) {
    const idx = carouselSnapRaf ? carouselSnapTarget : Math.round(stage.scrollLeft / carouselPitch);
    return Math.max(0, Math.min(total - 1, idx));
  }
  return 0;
}
// Scale the cloned 1080x1920 card up to fill the overlay viewport (bigger than the stage preview).
function fitPreviewCard() {
  const stage = $("previewStage"), wrap = $("previewCardWrap");
  if (!stage || !wrap) return;
  const card = wrap.firstElementChild;
  if (!card) return;
  const rect = stage.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return;
  const scale = Math.max(0.1, Math.min(rect.width / 1080, rect.height / 1920));
  card.style.transform = "scale(" + scale + ")";
  wrap.style.width = Math.ceil(1080 * scale) + "px";
  wrap.style.height = Math.ceil(1920 * scale) + "px";
}
// Rebuild the clone from the active source card (also used when render/duotone updates the card).
function buildPreviewCard() {
  const cards = previewCards();
  const total = cards.length;
  const wrap = $("previewCardWrap");
  if (!wrap) return;
  if (!total) { closePreview(); return; }
  previewIndex = ((previewIndex % total) + total) % total;
  const source = cards[previewIndex];
  const clone = source.cloneNode(true);
  clone.removeAttribute("id");
  clone.querySelectorAll("[id]").forEach(n => n.removeAttribute("id"));
  // drop any carousel pose left inline on the source; the preview only applies its own fit scale
  clone.style.transform = "";
  clone.style.opacity = "";
  clone.style.zIndex = "";
  clone.style.pointerEvents = "";
  clone.style.willChange = "";
  wrap.replaceChildren(clone);
  const count = $("previewCount");
  if (count) count.textContent = (previewIndex + 1) + " / " + total;
  const multi = total > 1;
  ["previewPrev", "previewNext"].forEach(id => { const b = $(id); if (b) b.hidden = !multi; });
  fitPreviewCard();
}
function syncPreviewCard() {
  if (previewOpen) buildPreviewCard();
}
function openPreview() {
  if (previewOpen) return;
  const total = previewCards().length;
  if (!total) return;
  previewOpen = true;
  previewIndex = activePreviewIndex(total);
  previewReturnFocus = document.activeElement;
  $("previewOverlay").hidden = false;
  buildPreviewCard();
  const closeBtn = $("previewClose");
  if (closeBtn) closeBtn.focus();
}
function closePreview() {
  if (!previewOpen) return;
  previewOpen = false;
  $("previewOverlay").hidden = true;
  const wrap = $("previewCardWrap");
  if (wrap) wrap.replaceChildren();
  if (previewReturnFocus && typeof previewReturnFocus.focus === "function") previewReturnFocus.focus();
  previewReturnFocus = null;
}
function stepPreview(dir) {
  const total = previewCards().length;
  if (total <= 1) return;
  previewIndex = (previewIndex + dir + total) % total;
  buildPreviewCard();
}
$("previewBtn")?.addEventListener("click", openPreview);
$("previewClose")?.addEventListener("click", closePreview);
$("previewPrev")?.addEventListener("click", () => stepPreview(-1));
$("previewNext")?.addEventListener("click", () => stepPreview(1));
// click on the dimmed backdrop (outside the enlarged card) closes the preview
$("previewOverlay")?.addEventListener("click", (e) => {
  if (e.target === $("previewOverlay") || e.target === $("previewStage")) closePreview();
});
// swipe left/right on touch screens to move between cards while previewing
(() => {
  const stage = $("previewStage");
  if (!stage) return;
  let sx = 0, sy = 0, tracking = false;
  stage.addEventListener("touchstart", (e) => {
    if (!previewOpen || e.touches.length !== 1) { tracking = false; return; }
    tracking = true;
    sx = e.touches[0].clientX;
    sy = e.touches[0].clientY;
  }, { passive: true });
  stage.addEventListener("touchend", (e) => {
    if (!tracking || !previewOpen) return;
    tracking = false;
    const t = e.changedTouches && e.changedTouches[0];
    if (!t) return;
    const dx = t.clientX - sx, dy = t.clientY - sy;
    if (Math.abs(dx) < 48 || Math.abs(dx) < Math.abs(dy)) return;
    stepPreview(dx < 0 ? 1 : -1);
  }, { passive: true });
})();
document.addEventListener("keydown", (e) => {
  if (!previewOpen) return;
  if (e.key === "Escape") { e.preventDefault(); closePreview(); return; }
  const total = previewCards().length;
  if (e.key === "ArrowLeft" && total > 1) { e.preventDefault(); stepPreview(-1); return; }
  if (e.key === "ArrowRight" && total > 1) { e.preventDefault(); stepPreview(1); return; }
  if (e.key === "Tab") {
    // keep keyboard focus inside the open preview dialog
    const overlay = $("previewOverlay");
    const focusables = [...overlay.querySelectorAll("button")].filter(b => !b.hidden && !b.disabled);
    if (!focusables.length) return;
    const first = focusables[0], last = focusables[focusables.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    else if (!overlay.contains(document.activeElement)) { e.preventDefault(); first.focus(); }
  }
});
document.querySelectorAll(".tpl").forEach(btn => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".tpl").forEach(b => b.classList.remove("active"));
    btn.classList.add("active");
    state.tpl = btn.dataset.tpl;
    applyDefaults();
    render();
  });
});
/* toggle the "Letterboxd // username" footer on all cards */
function syncFooterToggle() {
  const b = $("footerToggle");
  if (!b) return;
  b.setAttribute("aria-checked", state.showFooter ? "true" : "false");
}
$("footerToggle")?.addEventListener("click", () => {
  state.showFooter = !state.showFooter;
  syncFooterToggle();
  render();
});
syncFooterToggle();
/* ---------- mobile tool bar: tabs + sheet above the bar ---------- */
const TOOL_PANELS = { input: "panelInput", template: "panelTemplate", style: "panelStyle", export: "panelExport" };
const mobileToolMq = window.matchMedia("(max-width: 920px)");
let activeTool = "";
// Cap the mobile bar at exactly sheet + tab bar height: the attribution footer sits below the
// tab bar in the same scroll area, so it stays hidden until the bar itself is scrolled.
function fitMobileBar() {
  const bar = document.querySelector(".controls");
  const sheet = $("controlsBody");
  const tabs = bar && bar.querySelector(".tool-tabs");
  if (!bar || !sheet || !tabs) return;
  if (mobileToolMq.matches && activeTool && sheet.offsetHeight) {
    bar.style.setProperty("--bar-cap", (sheet.offsetHeight + tabs.offsetHeight) + "px");
  } else {
    bar.style.removeProperty("--bar-cap");
  }
}
function setActiveTool(name) {
  // tapping the active tab again closes its sheet, leaving the card full-view
  activeTool = (name && name === activeTool) ? "" : (name || "");
  document.querySelectorAll(".controls .panel").forEach(p => {
    p.classList.toggle("is-open", !!activeTool && p.id === TOOL_PANELS[activeTool]);
  });
  // mobile: keep the sheet in the flow only while a tool is open; the attribution below the
  // tab bar only renders with an open sheet, so reset the bar scroll on every tab change
  $("controlsBody")?.classList.toggle("has-open", !!activeTool);
  const bar = document.querySelector(".controls");
  if (bar) bar.scrollTop = 0;
  fitMobileBar();
  document.querySelectorAll(".tool-tab").forEach(b => {
    const on = b.dataset.tool === activeTool;
    b.classList.toggle("active", on);
    b.setAttribute("aria-expanded", on ? "true" : "false");
  });
  queuePreviewScale();
}
document.querySelectorAll(".tool-tab").forEach(b => {
  b.addEventListener("click", () => {
    setActiveTool(b.dataset.tool);
    const panel = activeTool && $(TOOL_PANELS[activeTool]);
    if (panel) panel.scrollTop = 0;
    const sheet = $("controlsBody");
    if (sheet) sheet.scrollTop = 0;
  });
});
document.addEventListener("keydown", e => {
  if (previewOpen) return; // let the preview overlay close first
  if (e.key !== "Escape" || !activeTool || !mobileToolMq.matches) return;
  if (!$("colorPopover").hidden) return; // let the color picker close first
  setActiveTool("");
});
if (mobileToolMq.addEventListener) mobileToolMq.addEventListener("change", () => { queuePreviewScale(); fitMobileBar(); });
// panel content can change height while open (details toggles, status lines, downloads)
const controlsBodyEl = $("controlsBody");
if (controlsBodyEl && typeof ResizeObserver === "function") {
  new ResizeObserver(() => fitMobileBar()).observe(controlsBodyEl);
}
window.addEventListener("resize", fitMobileBar);

/* ---------- color fields: trigger buttons + custom retro popover picker ---------- */
const COLOR_PALETTE = [
  { name: "Mustard", hex: "#e7b33c" }, { name: "Amber", hex: "#f0c24b" }, { name: "Red", hex: "#d94f30" }, { name: "Teal", hex: "#2c8c7f" },
  { name: "Blue", hex: "#3b82f6" }, { name: "Purple", hex: "#8b5cf6" }, { name: "Green", hex: "#22c55e" }, { name: "Pink", hex: "#ec4899" },
  { name: "Orange", hex: "#f97316" }, { name: "Navy", hex: "#0a1a2e" }, { name: "Ink", hex: "#12100e" }, { name: "Black", hex: "#000000" },
  { name: "Brown", hex: "#65544a" }, { name: "Cream", hex: "#f2ede4" }, { name: "Paper", hex: "#fffaf0" }, { name: "White", hex: "#ffffff" }
];
const COLOR_FIELDS = {
  accentColor: { key: "accent", trigger: "accentColorBtn", chip: "accentChip", code: "accentCode", label: "Accent color" },
  bgColor:     { key: "bg",     trigger: "bgColorBtn",     chip: "bgChip",     code: "bgCode",     label: "Background" },
  textColor:   { key: "text",   trigger: "textColorBtn",   chip: "textChip",   code: "textCode",   label: "Text color" }
};
const picker = { open: false, inputId: "", h: 0, s: 100, v: 100 };
function normalizeHex(v) {
  let s = String(v || "").trim().replace(/^#/, "");
  if (/^[0-9a-f]{3}$/i.test(s)) s = s.split("").map(ch => ch + ch).join("");
  return /^[0-9a-f]{6}$/i.test(s) ? "#" + s.toLowerCase() : "";
}
function cpHexToRgb(hex) {
  const s = normalizeHex(hex) || "#000000";
  return { r: parseInt(s.slice(1, 3), 16), g: parseInt(s.slice(3, 5), 16), b: parseInt(s.slice(5, 7), 16) };
}
function rgbToHsv(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  let h = 0;
  if (d) {
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  return { h, s: max ? (d / max) * 100 : 0, v: max * 100 };
}
function hsvToRgb(h, s, v) {
  s /= 100; v /= 100;
  const c = v * s, x = c * (1 - Math.abs(((h / 60) % 2) - 1)), m = v - c;
  let r = 0, g = 0, b = 0;
  if (h < 60) { r = c; g = x; }
  else if (h < 120) { r = x; g = c; }
  else if (h < 180) { g = c; b = x; }
  else if (h < 240) { g = x; b = c; }
  else if (h < 300) { r = x; b = c; }
  else { r = c; b = x; }
  return { r: Math.round((r + m) * 255), g: Math.round((g + m) * 255), b: Math.round((b + m) * 255) };
}
function hsvToHex(h, s, v) {
  const { r, g, b } = hsvToRgb(h, s, v);
  return "#" + [r, g, b].map(n => n.toString(16).padStart(2, "0")).join("");
}
function syncColorUI(inputId) {
  const cfg = COLOR_FIELDS[inputId];
  if (!cfg) return;
  const val = normalizeHex(state[cfg.key]) || "#000000";
  const inp = $(inputId);
  if (inp) inp.value = val;
  const chip = $(cfg.chip);
  if (chip) chip.style.setProperty("--sw", val);
  const code = $(cfg.code);
  if (code) code.textContent = val.toUpperCase();
}
function syncAllColorUI() { Object.keys(COLOR_FIELDS).forEach(syncColorUI); }

let colorRenderRaf = 0;
function scheduleColorRender() {
  if (colorRenderRaf) return;
  colorRenderRaf = requestAnimationFrame(() => { colorRenderRaf = 0; render(); });
}
function setPickerFromHex(hex) {
  const { r, g, b } = cpHexToRgb(hex);
  const hsv = rgbToHsv(r, g, b);
  if (hsv.s > 0.5) picker.h = hsv.h; // keep current hue when the picked color is gray
  picker.s = hsv.s;
  picker.v = hsv.v;
}
function updatePickerUI(keepHex) {
  const hex = hsvToHex(picker.h, picker.s, picker.v);
  $("cpSv").style.background =
    "linear-gradient(to top, #000, rgba(0,0,0,0)), linear-gradient(to right, #fff, rgba(255,255,255,0)), hsl(" +
    picker.h + ",100%,50%)";
  $("cpSvThumb").style.left = picker.s + "%";
  $("cpSvThumb").style.top = (100 - picker.v) + "%";
  $("cpHueThumb").style.left = (picker.h / 360 * 100) + "%";
  $("cpPreview").style.background = hex;
  if (!keepHex) {
    $("cpHex").value = hex.toUpperCase();
    $("cpHex").classList.remove("invalid");
  }
  document.querySelectorAll("#cpSwatches .cp-swatch").forEach(b => {
    const active = (b.dataset.color || "").toLowerCase() === hex;
    b.classList.toggle("active", active);
    b.setAttribute("aria-pressed", active ? "true" : "false");
  });
}
function applyPickerColor(hex) {
  const cfg = COLOR_FIELDS[picker.inputId];
  if (!cfg) return;
  state[cfg.key] = hex;
  syncColorUI(picker.inputId);
  syncPresetUI();
  scheduleColorRender();
}
function closeColorPicker() {
  if (!picker.open) return;
  const prev = COLOR_FIELDS[picker.inputId];
  const trig = prev && $(prev.trigger);
  if (trig) trig.setAttribute("aria-expanded", "false");
  picker.open = false;
  picker.inputId = "";
  $("colorPopover").hidden = true;
  $("cpHex").classList.remove("invalid");
}
function positionColorPicker() {
  if (!picker.open) return;
  const pop = $("colorPopover");
  const cfg = COLOR_FIELDS[picker.inputId];
  const trig = cfg && $(cfg.trigger);
  if (!trig) return;
  const r = trig.getBoundingClientRect();
  const pw = pop.offsetWidth, ph = pop.offsetHeight;
  const left = Math.min(Math.max(8, r.left), Math.max(8, window.innerWidth - pw - 8));
  let top = r.bottom + 8;
  if (top + ph > window.innerHeight - 8) top = Math.max(8, r.top - ph - 8);
  pop.style.left = left + "px";
  pop.style.top = top + "px";
}
function openColorPicker(inputId) {
  const cfg = COLOR_FIELDS[inputId];
  if (!cfg) return;
  if (picker.open && picker.inputId === inputId) { closeColorPicker(); return; }
  if (picker.open) closeColorPicker();
  picker.open = true;
  picker.inputId = inputId;
  setPickerFromHex(state[cfg.key]);
  $("cpTitle").textContent = cfg.label;
  $("cpHex").classList.remove("invalid");
  $("colorPopover").hidden = false;
  $(cfg.trigger)?.setAttribute("aria-expanded", "true");
  updatePickerUI(false);
  positionColorPicker();
}
function bindPickerDrag(el, onMove) {
  el.addEventListener("pointerdown", e => {
    e.preventDefault();
    if (el.setPointerCapture) el.setPointerCapture(e.pointerId);
    onMove(e);
    const move = ev => onMove(ev);
    const end = ev => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", end);
      el.removeEventListener("pointercancel", end);
      if (el.releasePointerCapture && e.pointerId != null) {
        try { el.releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      }
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", end);
    el.addEventListener("pointercancel", end);
  });
}
function buildColorPicker() {
  const wrap = $("cpSwatches");
  COLOR_PALETTE.forEach(c => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "cp-swatch";
    b.dataset.color = c.hex;
    b.style.setProperty("--sw", c.hex);
    b.title = c.name;
    b.setAttribute("aria-label", c.name);
    b.setAttribute("aria-pressed", "false");
    b.addEventListener("click", () => {
      setPickerFromHex(c.hex);
      updatePickerUI(false);
      applyPickerColor(c.hex);
    });
    wrap.appendChild(b);
  });
  Object.entries(COLOR_FIELDS).forEach(([inputId, cfg]) => {
    $(cfg.trigger)?.addEventListener("click", e => {
      e.stopPropagation();
      openColorPicker(inputId);
    });
  });
  $("cpClose").addEventListener("click", closeColorPicker);
  $("cpHex").addEventListener("input", e => {
    const hex = normalizeHex(e.target.value);
    if (!hex) { e.target.classList.add("invalid"); return; }
    e.target.classList.remove("invalid");
    setPickerFromHex(hex);
    updatePickerUI(true);
    applyPickerColor(hex);
  });
  $("cpHex").addEventListener("change", e => {
    const hex = normalizeHex(e.target.value);
    if (!hex) { updatePickerUI(false); return; }
    setPickerFromHex(hex);
    updatePickerUI(false);
    applyPickerColor(hex);
  });
  bindPickerDrag($("cpSv"), e => {
    const r = $("cpSv").getBoundingClientRect();
    const x = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
    const y = Math.min(1, Math.max(0, (e.clientY - r.top) / r.height));
    picker.s = x * 100;
    picker.v = (1 - y) * 100;
    updatePickerUI(false);
    applyPickerColor(hsvToHex(picker.h, picker.s, picker.v));
  });
  bindPickerDrag($("cpHue"), e => {
    const r = $("cpHue").getBoundingClientRect();
    const x = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
    picker.h = x * 360;
    updatePickerUI(false);
    applyPickerColor(hsvToHex(picker.h, picker.s, picker.v));
  });
  document.addEventListener("pointerdown", e => {
    if (!picker.open) return;
    if ($("colorPopover").contains(e.target)) return;
    if (e.target.closest && e.target.closest(".color-trigger")) return;
    closeColorPicker();
  });
  document.addEventListener("keydown", e => {
    if (e.key !== "Escape" || !picker.open) return;
    const cfg = COLOR_FIELDS[picker.inputId];
    const trig = cfg && $(cfg.trigger);
    closeColorPicker();
    if (trig) trig.focus();
  });
  window.addEventListener("resize", closeColorPicker);
  window.addEventListener("scroll", e => {
    if (picker.open && !$("colorPopover").contains(e.target)) closeColorPicker();
  }, true);
}
buildColorPicker();
syncAllColorUI();

/* ---------- duotone color presets (background + accent + text together) ---------- */
const DUOTONE_PRESETS = [
  { name: "Noir Gold",      bg: "#12100e", accent: "#f0c24b", text: "#f2ede4" },
  { name: "Crimson Night",  bg: "#2a0f0e", accent: "#e65a3a", text: "#fdece2" },
  { name: "Midnight Blue",  bg: "#0a1a2e", accent: "#f4f1ea", text: "#f4f1ea" },
  { name: "Teal Mint",      bg: "#0f2a28", accent: "#5fd3c4", text: "#f1f7f3" },
  { name: "Sunset Ember",   bg: "#2a1210", accent: "#ff8a3d", text: "#fdece2" },
  { name: "Violet Dusk",    bg: "#1c1233", accent: "#b794f6", text: "#f3ecff" },
  { name: "Sepia Dusk",     bg: "#2a1f14", accent: "#c9965a", text: "#f4e8d4" },
  { name: "Mono Ink",       bg: "#0b0b0b", accent: "#ffffff", text: "#e8e8e8" }
];
function presetKey(bg, accent, text) { return (bg + accent + text).toLowerCase(); }
function syncPresetUI() {
  const wrap = $("duotonePresets");
  if (!wrap) return;
  const cur = presetKey(state.bg, state.accent, state.text);
  wrap.querySelectorAll(".preset").forEach(b => {
    const active = b.dataset.colors === cur;
    b.classList.toggle("active", active);
    b.setAttribute("aria-pressed", active ? "true" : "false");
  });
}
function buildDuotonePresets() {
  const wrap = $("duotonePresets");
  if (!wrap) return;
  wrap.innerHTML = "";
  DUOTONE_PRESETS.forEach(p => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "preset";
    b.dataset.colors = presetKey(p.bg, p.accent, p.text);
    b.style.setProperty("--p-bg", p.bg);
    b.style.setProperty("--p-accent", p.accent);
    b.style.setProperty("--p-text", p.text);
    b.title = p.name + " — " + p.accent + " on " + p.bg;
    b.setAttribute("aria-label", p.name + " duotone preset");
    b.setAttribute("aria-pressed", "false");
    const chip = document.createElement("span");
    chip.className = "preset-chip";
    chip.setAttribute("aria-hidden", "true");
    const name = document.createElement("span");
    name.className = "preset-name";
    name.textContent = p.name;
    b.append(chip, name);
    b.addEventListener("click", () => {
      state.bg = p.bg; state.accent = p.accent; state.text = p.text;
      syncAllColorUI();
      syncPresetUI();
      render();
    });
    wrap.appendChild(b);
  });
  syncPresetUI();
}
buildDuotonePresets();
function applyDefaults() {
  const def = state.defaults[state.tpl];
  state.font = def.font;
  state.contentFont = CONTENT_FONT_DEFAULT;
  state.accent = def.accent; state.bg = def.bg; state.text = def.text;
  state.duotone = def.duotone ?? 0;
  state.blur = def.blur ?? 0;
  const pos = defaultBgPos(state.tpl);
  state.bgX = pos.x; state.bgY = pos.y; state.bgZoom = 1;
  syncBgPosUI();
  $("fontSel").value = def.font;
  if ($("contentFontSel")) $("contentFontSel").value = CONTENT_FONT_DEFAULT;
  $("accentColor").value = def.accent;
  $("bgColor").value = def.bg;
  $("textColor").value = def.text;
  syncAllColorUI();
  syncPresetUI();
  syncDuotoneUI();
  if ($("blurStrength")) { $("blurStrength").value = state.blur; $("blurVal").textContent = state.blur + "px"; }
}
$("fontSel").addEventListener("input", e => { state.font = e.target.value; render(); });
$("contentFontSel")?.addEventListener("input", e => { state.contentFont = e.target.value; render(); });
// Duotone on/off toggle: off = strength 0 (original backdrop), on = restores the
// last nonzero strength. The panel below (presets + strength) is only shown while on.
let duoLastStrength = 100;
function syncDuotoneUI() {
  const on = state.duotone > 0;
  if (on) duoLastStrength = state.duotone;
  const toggle = $("duotoneToggle");
  if (toggle) toggle.setAttribute("aria-checked", on ? "true" : "false");
  const panel = $("duotonePanel");
  if (panel) panel.hidden = !on;
  const shown = on ? state.duotone : duoLastStrength;
  if ($("filterStrength")) $("filterStrength").value = shown;
  if ($("filterVal")) $("filterVal").textContent = shown + "%";
}
$("duotoneToggle")?.addEventListener("click", () => {
  if (state.duotone > 0) {
    duoLastStrength = state.duotone;
    state.duotone = 0;
  } else {
    state.duotone = Math.max(1, duoLastStrength || 100);
  }
  syncDuotoneUI();
  render();
});
let duoDebounce = 0;
$("filterStrength")?.addEventListener("input", e => {
  state.duotone = Math.max(1, parseInt(e.target.value, 10) || 1);
  duoLastStrength = state.duotone;
  $("filterVal").textContent = state.duotone + "%";
  clearTimeout(duoDebounce);
  duoDebounce = setTimeout(render, 70); // debounce: duotone is recomputed per pixel
});
syncDuotoneUI();
$("blurStrength")?.addEventListener("input", e => {
  state.blur = parseInt(e.target.value, 10) || 0;
  $("blurVal").textContent = state.blur + "px";
  applyBlurVars();
});
$("bgPosX")?.addEventListener("input", e => {
  state.bgX = parseInt(e.target.value, 10) || 0;
  $("bgPosXVal").textContent = state.bgX + "%";
  applyBgPosVars();
});
$("bgPosY")?.addEventListener("input", e => {
  state.bgY = parseInt(e.target.value, 10) || 0;
  $("bgPosYVal").textContent = state.bgY + "%";
  applyBgPosVars();
});
$("bgZoom")?.addEventListener("input", e => {
  state.bgZoom = Math.max(1, (parseInt(e.target.value, 10) || 100) / 100);
  $("bgZoomVal").textContent = bgZoomLabel(state.bgZoom);
  applyBgPosVars();
});
$("bgPosReset")?.addEventListener("click", () => {
  const pos = defaultBgPos(state.tpl);
  state.bgX = pos.x; state.bgY = pos.y; state.bgZoom = 1;
  syncBgPosUI();
  applyBgPosVars();
});
$("bgPosBtn")?.addEventListener("click", () => {
  const panel = $("bgPosPanel"), btn = $("bgPosBtn");
  if (!panel) return;
  panel.hidden = !panel.hidden;
  btn.setAttribute("aria-expanded", panel.hidden ? "false" : "true");
  if (!panel.hidden) syncBgPosUI();
});
$("resetStyle").addEventListener("click", () => { applyDefaults(); render(); });
// Typing triggers a full paginate+render; coalesce bursts (fast typing, paste) into one
// render per frame so long reviews never queue up a backlog of layout work.
let inputRenderRaf = 0;
function queueInputRender() {
  if (inputRenderRaf) return;
  inputRenderRaf = requestAnimationFrame(() => { inputRenderRaf = 0; render(); });
}
["movieTitle","reviewText","rating","posterUrl","username","backdropUrl","director","origin","year","castList"].forEach(id => {
  const el = $(id); if (el) el.addEventListener("input", queueInputRender);
});

const LB_RESERVED = ["film","films","review","reviews","lists","list","members","activity","journal","diary","profile","search","settings","signup","login","letterboxd"];
function cleanUsername(s) {
  const v = String(s || "").trim().replace(/^@/, "");
  return /^[A-Za-z0-9_-]{1,40}$/.test(v) && !LB_RESERVED.includes(v.toLowerCase()) ? v : "";
}
function firstPathUser(href) {
  try { return cleanUsername(new URL(href, "https://letterboxd.com").pathname.split("/").filter(Boolean)[0] || ""); }
  catch (e) { return ""; }
}
function ldAuthorOf(ld) {
  if (!ld) return "";
  if (Array.isArray(ld)) { for (const x of ld) { const a = ldAuthorOf(x); if (a) return a; } return ""; }
  if (ld["@graph"]) { const a = ldAuthorOf(ld["@graph"]); if (a) return a; }
  for (const obj of [ld, ld.review, ld.reviewedItem, ld.itemReviewed, ld.subject]) {
    const a = obj && obj.author;
    if (!a) continue;
    const name = typeof a === "string" ? a : (Array.isArray(a) ? (a[0] && a[0].name) : a.name);
    const u = cleanUsername(name);
    if (u) return u;
  }
  return "";
}
function extractUsername(doc, rawTitle) {
  // 1. JSON-LD author (the review schema carries the member's name)
  for (const s of doc.querySelectorAll('script[type="application/ld+json"]')) {
    const txt = (s.textContent || "").replace(/^\s*\/\*.*?\*\/\s*/s, "").trim();
    const mm = txt.match(/\{[\s\S]*\}/) || txt.match(/\[[\s\S]*\]/);
    if (!mm) continue;
    try { const u = ldAuthorOf(JSON.parse(mm[0])); if (u) return u; } catch (e) { /* ignore parse errors */ }
  }
  // 2. <meta name="author">
  const meta = cleanUsername(doc.querySelector('meta[name="author"]')?.content);
  if (meta) return meta;
  // 3. review title: "username's review of ..." / "Review by username"
  for (const txt of [rawTitle, doc.title]) {
    const t = String(txt || "");
    const m = t.match(/([A-Za-z0-9_-]+)['\u2019]s\s+review\s+of/i) || t.match(/\breview\s+by\s+@?([A-Za-z0-9_-]+)/i);
    const u = m ? cleanUsername(m[1]) : "";
    if (u) return u;
  }
  // 4. data attributes / profile links in the markup
  const attrU = cleanUsername(doc.querySelector('[data-username]')?.getAttribute("data-username")
                            || doc.querySelector('[data-owner]')?.getAttribute("data-owner"));
  if (attrU) return attrU;
  for (const sel of ['a.avatar[href]', 'a.name[href]', '.person-summary a[href]', 'a[href][rel="author"]']) {
    const el = doc.querySelector(sel);
    if (el) { const u = firstPathUser(el.getAttribute("href")); if (u) return u; }
  }
  // 5. canonical / og:url of the fetched page (also resolves boxd.it short links)
  return firstPathUser(doc.querySelector('link[rel="canonical"]')?.href
                    || doc.querySelector('meta[property="og:url"]')?.content || "");
}

/* ---------- username mode: pick a film from recent Letterboxd activity ---------- */
// The username flow reads the user's public Letterboxd RSS feed (through the same
// proxy as review links). Each film entry carries the title, year, rating, poster
// and full review text, so picking one fills the card without a second page fetch.
const LB_RSS_NS = "https://letterboxd.com";
const TMDB_RSS_NS = "https://themoviedb.org";
const activity = { user: "", entries: [], selectedIndex: -1 };

function rssNsText(item, ns, name) {
  const el = item.getElementsByTagNameNS(ns, name)[0];
  return el ? (el.textContent || "").trim() : "";
}
function rssChildText(item, tag) {
  const el = item.getElementsByTagName(tag)[0];
  return el ? (el.textContent || "").trim() : "";
}
function decodeEntities(s) {
  const t = document.createElement("textarea");
  t.innerHTML = s;
  return t.value;
}
function rssReviewText(descriptionHtml) {
  let s = String(descriptionHtml || "").replace(/<img\b[^>]*>/gi, "");
  s = s.replace(/<\/p\s*>|<br\s*\/?>/gi, "\n");
  s = s.replace(/<[^>]+>/g, "");
  s = decodeEntities(s);
  return s.split(/\n+/).map(line => line.trim())
    .filter(line => line && !/^(Watched|Rewatched) on\b/i.test(line))
    .join("\n");
}
function parseActivityItem(item) {
  const title = rssNsText(item, LB_RSS_NS, "filmTitle");
  if (!title) return null; // lists and other non-film items in the feed
  const description = rssChildText(item, "description");
  const posterMatch = description.match(/<img\b[^>]*\bsrc=["']([^"']+)["']/i);
  const poster = posterMatch ? decodeEntities(posterMatch[1]) : "";
  const rating = parseFloat(rssNsText(item, LB_RSS_NS, "memberRating")) || 0;
  let date = rssNsText(item, LB_RSS_NS, "watchedDate");
  if (!date) {
    const pub = rssChildText(item, "pubDate");
    const d = pub ? new Date(pub) : null;
    if (d && !isNaN(d.getTime())) date = d.toISOString().slice(0, 10);
  }
  return {
    title,
    year: rssNsText(item, LB_RSS_NS, "filmYear"),
    rating,
    poster,
    date,
    review: rssReviewText(description),
    tmdbId: rssNsText(item, TMDB_RSS_NS, "movieId").replace(/[^0-9]/g, ""),
  };
}
function setInputMode(mode) {
  const isUser = mode !== "link";
  const userBtn = $("modeUserBtn"), linkBtn = $("modeLinkBtn");
  if (userBtn) { userBtn.classList.toggle("active", isUser); userBtn.setAttribute("aria-pressed", isUser ? "true" : "false"); }
  if (linkBtn) { linkBtn.classList.toggle("active", !isUser); linkBtn.setAttribute("aria-pressed", !isUser ? "true" : "false"); }
  const up = $("inputUserPanel"), lp = $("inputLinkPanel");
  if (up) up.hidden = !isUser;
  if (lp) lp.hidden = isUser;
  const status = $("fetchStatus");
  if (status) { status.textContent = ""; status.className = "status"; }
}
function cssSafeUrl(url) {
  // percent-encode characters that could terminate the CSS url('...') string
  return String(url || "").replace(/['"()\\\s]/g,
    ch => "%" + ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0"));
}
function activityMeta(e) {
  const bits = [];
  if (e.year) bits.push(e.year);
  if (e.rating) bits.push("\u2605 " + e.rating);
  if (e.date) bits.push(e.date);
  return bits.join(" \u00b7 ");
}
function renderActivity(entries, user) {
  const list = $("activityList");
  if (!list) return;
  list.innerHTML = '<div class="activity-head"><span>Recent activity</span><span>@' + esc(user) + '</span></div>'
    + entries.map((e, i) => {
      const poster = e.poster
        ? ' style="background-image:url(\'' + esc(cssSafeUrl(e.poster)) + '\')"'
        : "";
      const label = "Use " + e.title + (e.year ? " (" + e.year + ")" : "");
      return '<button type="button" class="activity-item" data-index="' + i + '" aria-label="' + esc(label) + '">'
        + '<span class="act-thumb" aria-hidden="true"' + poster + '></span>'
        + '<span class="act-text"><span class="act-title">' + esc(e.title) + '</span>'
        + '<span class="act-meta">' + esc(activityMeta(e)) + '</span></span></button>';
    }).join("");
  list.hidden = false;
}
function resetActivityList() {
  const list = $("activityList");
  if (list) { list.hidden = true; list.innerHTML = ""; }
  activity.entries = [];
  activity.selectedIndex = -1;
}
let userBusy = false;
async function fetchUserActivity() {
  if (userBusy) return;
  const status = $("fetchStatus");
  const user = cleanUsername($("lbUser").value);
  if (!user) {
    status.textContent = "Enter a Letterboxd username first (letters, numbers, _ or -).";
    status.className = "status err";
    return;
  }
  userBusy = true;
  const btn = $("userBtn");
  if (btn) { btn.disabled = true; btn.setAttribute("aria-busy", "true"); }
  status.textContent = "Loading @" + user + "'s recent activity...";
  status.className = "status";
  try {
    let res;
    try {
      res = await fetch("/api/proxy?url=" + encodeURIComponent("https://letterboxd.com/" + user + "/rss/"));
    } catch (e) {
      status.textContent = "Could not reach Letterboxd - check your connection and try again.";
      status.className = "status err";
      return;
    }
    if (!res.ok) {
      if (res.status === 429) status.textContent = "Too many requests - wait a moment and try again.";
      else if (res.status === 404) status.textContent = "No Letterboxd account found for @" + user + ".";
      else if (res.status === 403 || res.status === 503) status.textContent = "Letterboxd blocked the request (HTTP " + res.status + "). Try again in a moment.";
      else status.textContent = "Could not load @" + user + "'s activity (HTTP " + res.status + ").";
      status.className = "status err";
      resetActivityList();
      return;
    }
    const xml = await res.text();
    if (/<title>\s*Just a moment/i.test(xml) || xml.includes("cf-chl-")) {
      status.textContent = "Letterboxd blocked the request with a browser check. Try again in a moment.";
      status.className = "status err";
      resetActivityList();
      return;
    }
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    if (doc.querySelector("parsererror")) {
      status.textContent = "Could not read @" + user + "'s activity feed. Try again in a moment.";
      status.className = "status err";
      resetActivityList();
      return;
    }
    const entries = [...doc.getElementsByTagName("item")].map(parseActivityItem).filter(Boolean);
    if (!entries.length) {
      resetActivityList();
      status.textContent = "@" + user + " has no recent film activity to show.";
      status.className = "status err";
      return;
    }
    activity.user = user;
    activity.entries = entries;
    activity.selectedIndex = -1;
    renderActivity(entries, user);
    status.textContent = "Showing @" + user + "'s latest activity (" + entries.length + "). Pick a film to preview it.";
    status.className = "status";
  } catch (err) {
    status.textContent = "Could not load @" + user + "'s activity. Try again in a moment.";
    status.className = "status err";
  } finally {
    userBusy = false;
    if (btn) { btn.disabled = false; btn.removeAttribute("aria-busy"); }
  }
}
async function selectActivityEntry(index) {
  const entry = activity.entries[index];
  if (!entry) return;
  activity.selectedIndex = index;
  const list = $("activityList");
  if (list) list.querySelectorAll(".activity-item").forEach((b) => {
    b.classList.toggle("active", Number(b.dataset.index) === index);
  });
  // start from a clean slate so details from a previously picked film never leak in
  $("movieTitle").value = entry.title;
  $("year").value = entry.year || "";
  $("rating").value = entry.rating || "";
  $("reviewText").value = entry.review || "";
  $("username").value = activity.user;
  $("posterUrl").value = entry.poster || "";
  $("backdropUrl").value = "";
  $("director").value = "";
  $("origin").value = "";
  $("castList").value = "";
  state.backdrops = []; state.backdropIndex = 0;
  state.posters = []; state.posterIndex = 0;
  render(); // show the Letterboxd entry right away; TMDB fills in backdrops and credits
  // Prefer the exact TMDB id carried by the feed; fall back to a title+year search.
  if (entry.tmdbId) {
    await fetchTMDB({ id: entry.tmdbId, title: entry.title, year: entry.year });
  } else {
    await fetchTMDB({ title: entry.title, year: entry.year });
  }
}
$("modeUserBtn")?.addEventListener("click", () => setInputMode("user"));
$("modeLinkBtn")?.addEventListener("click", () => setInputMode("link"));
$("userBtn")?.addEventListener("click", fetchUserActivity);
$("lbUser")?.addEventListener("keydown", (e) => {
  if (e.key === "Enter") { e.preventDefault(); fetchUserActivity(); }
});
$("activityList")?.addEventListener("click", (e) => {
  const btn = e.target.closest && e.target.closest(".activity-item");
  if (!btn) return;
  const index = Number(btn.dataset.index);
  if (Number.isInteger(index)) selectActivityEntry(index);
});

// One fetch at a time: a double click must not send duplicate upstream requests.
let fetchBusy = false;
async function fetchLetterboxd() {
  if (fetchBusy) return;
  fetchBusy = true;
  const btn = $("fetchBtn");
  if (btn) { btn.disabled = true; btn.setAttribute("aria-busy", "true"); }
  try {
    await runLetterboxdFetch();
  } finally {
    fetchBusy = false;
    if (btn) { btn.disabled = false; btn.removeAttribute("aria-busy"); }
  }
}
async function runLetterboxdFetch() {
  const url = $("lbUrl").value.trim();
  const status = $("fetchStatus");
  if (!url) { status.textContent = "Paste a Letterboxd review link first."; status.className = "status err"; return; }
  if (!/^https?:\/\/((www\.)?letterboxd\.com|boxd\.it)(\/|$)/i.test(url)) {
    status.textContent = "Paste a Letterboxd link (letterboxd.com or boxd.it)."; status.className = "status err"; return;
  }
  status.textContent = "Fetching Letterboxd..."; status.className = "status";
  let title = "";
  let year = "";
  let html = "";
  try {
    // fetch through our same-origin proxy (the browser cannot read letterboxd.com directly: no CORS)
    const proxyUrl = "/api/proxy?url=" + encodeURIComponent(url);
    let res;
    try {
      res = await fetch(proxyUrl);
    } catch (e) {
      // proxy server unreachable (e.g. opened as a local file): fall back to a direct fetch
      try { res = await fetch(url); }
      catch (e2) {
        status.textContent = "Could not reach Letterboxd - check your connection or paste the review manually below.";
        status.className = "status err";
        return;
      }
    }
    if (!res.ok) {
      if (res.status === 429) {
        status.textContent = "Too many requests - wait a moment and try again.";
      } else if (res.status === 403 || res.status === 503) {
        status.textContent = "Letterboxd blocked the request (HTTP " + res.status + "). Try again or paste the review manually below.";
      } else {
        status.textContent = "Could not fetch that Letterboxd page (HTTP " + res.status + "). Paste the review manually below.";
      }
      status.className = "status err";
      return;
    }
    html = await res.text();
    if (/<title>\s*Just a moment/i.test(html) || html.includes("cf-chl-")) {
      status.textContent = "Letterboxd blocked the request with a browser check. Try again or paste the review manually below.";
      status.className = "status err";
      return;
    }
    const doc = new DOMParser().parseFromString(html, "text/html");
    const rawTitle = doc.querySelector("meta[property='og:title']")?.content || "";
    const poster = doc.querySelector("meta[property='og:image']")?.content || "";
    // JSON-LD is the reliable source: full reviewBody, reviewRating.ratingValue,
    // itemReviewed.name, director and year (may be wrapped in CDATA comments)
    let review = doc.querySelector("meta[property='og:description']")?.content || "";
    let ldReview = null;
    for (const s of doc.querySelectorAll('script[type="application/ld+json"]')) {
      const raw = (s.textContent || "")
        .replace(/\/\*\s*<!\[CDATA\[\s*\*\//g, "")
        .replace(/\/\*\s*\]\]>\s*\*\//g, "")
        .trim();
      const a = raw.indexOf("{"), b = raw.lastIndexOf("}");
      if (a < 0 || b < a) continue;
      try {
        const ld = JSON.parse(raw.slice(a, b + 1));
        const list = Array.isArray(ld) ? ld : [ld];
        // a review page has reviewBody; a rating-only diary entry may only have
        // itemReviewed + reviewRating (no text), so accept either shape
        const found = list.find(x => x && x.reviewBody)
          || list.find(x => x && x["@type"] === "Review" && x.itemReviewed)
          || list.find(x => x && x.itemReviewed);
        if (found) { ldReview = found; break; }
      } catch (e) { /* ignore parse errors */ }
    }
    // Film pages, lists and profiles also carry JSON-LD but no Review/itemReviewed.
    // Reject them instead of turning their page description (e.g. a synopsis) into a review.
    const ogType = doc.querySelector("meta[property='og:type']")?.content || "";
    if (!ldReview && ogType !== "letterboxd:review") {
      status.textContent = "That link is not a Letterboxd review. Open the review, copy its link (or the boxd.it share link) and try again.";
      status.className = "status err";
      return;
    }
    // start from a clean slate so details from a previously fetched film never leak in
    $("director").value = ""; $("origin").value = ""; $("year").value = "";
    $("castList").value = ""; $("posterUrl").value = ""; $("backdropUrl").value = "";
    $("username").value = "";
    state.backdrops = []; state.backdropIndex = 0;
    state.posters = []; state.posterIndex = 0;
    title = rawTitle;
    let ratingVal = 0;
    // og:title forms: "A ★★★★ review of Film (Year)",
    // "A ★★½ diary entry for Film (Year)", etc. (rating-only entries have no review text)
    const m = rawTitle.match(/(?:review of|diary entry for)\s+(.+)$/i);
    if (m) title = m[1].trim();
    // og:title reliably ends with the film's release year ("... review of
    // Resurrection (2025)"). JSON-LD's dateCreated is NOT always the release
    // year, so it is only a fallback when og:title has no "(YYYY)".
    const titleYear = title.match(/\((\d{4})\)\s*$/);
    if (titleYear) year = titleYear[1];
    if (ldReview) {
      if (ldReview.reviewBody) review = String(ldReview.reviewBody).trim();
      // rating number (e.g. 4 or 3.5); 0.5 = half star
      const rr = ldReview.reviewRating;
      const rv = parseFloat(rr && typeof rr === "object" ? rr.ratingValue : rr);
      if (rv) ratingVal = rv;
      const item = ldReview.itemReviewed || {};
      if (item.name) title = String(item.name);
      if (item.director) {
        const dir = Array.isArray(item.director) ? item.director[0] : item.director;
        if (dir && dir.name) $("director").value = dir.name;
        else if (typeof dir === "string") $("director").value = dir;
      }
      if (!year && item.dateCreated) {
        const y = String(item.dateCreated).match(/\d{4}/);
        if (y) year = y[0];
      }
    }
    // fallback: stars shown in og:title, e.g. "A ★★★★ review of ..." or "★★★★½"
    if (!ratingVal && rawTitle) {
      const sm = rawTitle.match(/^[\sA-Za-z]*((?:[\u2605\u2606\u00BD\u25D0\u2B50]\s*)+)/);
      if (sm) {
        const full = (sm[1].match(/\u2605/g) || []).length;
        const half = /[\u00BD\u25D0\u2B50]/.test(sm[1]) ? 0.5 : 0;
        ratingVal = Math.min(5, full + half) || 0;
      }
    }
    // strip leading stars/emoji and a trailing (year) so TMDB search matches
    title = title.replace(/^([\u2605\u2606\u00BD\u25D0\u2B50]\s*)+/g, "").trim();
    const ym = title.match(/^(.*?)\s*\(\d{4}\)\s*$/);
    if (ym) title = ym[1].trim();
    // username comes from the fetched page itself, never from the pasted link
    const user = extractUsername(doc, rawTitle);
    if (title) $("movieTitle").value = title;
    $("year").value = year;
    // rating-only entries have no review text: clear any text left from a previous fetch
    $("reviewText").value = review || "";
    if (poster) $("posterUrl").value = poster;
    $("rating").value = ratingVal || "";
    if (user) $("username").value = user;
  } catch (err) {
    status.textContent = "Letterboxd fetch failed - paste the review manually below.";
    status.className = "status err";
    return;
  }
  // chain into TMDB using the movie title and release year
  if (title) {
    await fetchTMDB({ title, year });
  } else {
    status.textContent = "Fetched OK";
    render();
  }
}
$("fetchBtn").addEventListener("click", fetchLetterboxd);
async function urlToDataUrl(url) {
  if (/^data:/i.test(url)) return url; // already inlined (e.g. duotone output)
  // Remote images follow the same order as loadCorsImage: direct for TMDB (with
  // no-store, avoiding the cached CSS-background response), proxy first for every
  // other host, each falling back to the other so the export still gets the image
  // when CORS or the CDN fails.
  const direct = () => fetch(url, { mode: "cors", cache: "no-store" });
  const viaProxy = () => fetch("/api/proxy?url=" + encodeURIComponent(url));
  const attempts = /^https?:/i.test(url)
    ? (DIRECT_CORS_IMG.test(url) ? [direct, viaProxy] : [viaProxy, direct])
    : [() => fetch(url, { mode: "cors", cache: "force-cache" })];
  for (const attempt of attempts) {
    try {
      const res = await attempt();
      if (!res.ok) continue;
      const blob = await res.blob();
      const data = await new Promise((resolve) => {
        const fr = new FileReader();
        fr.onload = () => resolve(fr.result);
        fr.onerror = () => resolve(null);
        fr.readAsDataURL(blob);
      });
      if (data) return data;
    } catch (e) { /* try the next source */ }
  }
  return null;
}
const bgUrlOf = (el) => {
  const m = el && el.style.backgroundImage.match(/url\(["']?(.*?)["']?\)/);
  return m ? m[1] : "";
};
// html2canvas ignores CSS filters, so bake the backdrop's blur/filter, cover-fit and
// zoom into a canvas bitmap for the export. Mirrors .sc-bg CSS (cover, position, scale).
async function bakeBackdrop(dataUrl, filterCss, scale, posX, posY, originX, originY) {
  const img = await loadPlainImage(dataUrl);
  if (!img || !img.naturalWidth) return "";
  const W = 1080, H = 1920;
  const c = document.createElement("canvas");
  c.width = W; c.height = H;
  const ctx = c.getContext("2d");
  const cover = Math.max(W / img.naturalWidth, H / img.naturalHeight);
  const dw = img.naturalWidth * cover, dh = img.naturalHeight * cover;
  const dx = (W - dw) * posX, dy = (H - dh) * posY;
  const ox = Number.isFinite(originX) ? originX : W / 2;
  const oy = Number.isFinite(originY) ? originY : H / 2;
  ctx.filter = filterCss && filterCss !== "none" ? filterCss : "none";
  // scale (blur compensation * crop zoom) around the same transform-origin the CSS uses
  ctx.translate(ox, oy);
  ctx.scale(scale || 1, scale || 1);
  ctx.translate(-ox, -oy);
  ctx.drawImage(img, dx, dy, dw, dh);
  return c.toDataURL("image/jpeg", 0.92);
}
function saveBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.download = filename;
  a.href = url;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
/* ---------- export: one PNG per card, no archive to unpack ---------- */
// Web Share API with files: opens the phone's native share sheet so a card can go
// straight to Photos, Messages, Instagram, etc. Hidden where files can't be shared.
let shareCache = null; // { signature, indices, files } so a retry skips re-rendering
function detectShareSupport() {
  const none = { single: false, multiple: false };
  try {
    if (typeof navigator === "undefined" || typeof navigator.share !== "function"
      || typeof navigator.canShare !== "function" || typeof File !== "function") return none;
    const probe = () => new File([new Blob(["card"], { type: "image/png" })], "card.png", { type: "image/png" });
    if (!navigator.canShare({ files: [probe()] })) return none;
    return { single: true, multiple: !!navigator.canShare({ files: [probe(), probe()] }) };
  } catch (err) {
    return none;
  }
}
let shareSupport = detectShareSupport();
function shareLabel(total) {
  if (total > 1) return shareSupport.multiple ? "Share " + total + " images" : "Share this image";
  return "Share image";
}
function activeCardIndex() {
  const stack = $("storyStack"), stage = stack && stack.parentElement && stack.parentElement.parentElement;
  const total = stack ? stack.children.length : 0;
  if (total > 1 && stage && carouselPitch) {
    return Math.max(0, Math.min(total - 1, Math.round(stage.scrollLeft / carouselPitch)));
  }
  return 0;
}
function shareIndices(total) {
  if (total <= 1) return [0];
  if (shareSupport.multiple) return Array.from({ length: total }, (_, i) => i);
  // single-file share sheets get the card currently in view
  return [activeCardIndex()];
}
function sameIndices(a, b) {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}
// everything that changes the rendered pixels; an unrelated re-render (webfont
// loading, carousel pose) keeps the signature, so cached share files stay valid
function shareSignature() {
  const s = state;
  return JSON.stringify([
    getData(), s.tpl, s.font, s.contentFont, s.accent, s.bg, s.text,
    s.duotone, s.blur, s.bgX, s.bgY, s.bgZoom || 1
  ]);
}
function finishExport() {
  setExportBusy(false);
  if (pendingRender) {
    pendingRender = false;
    previewDeferred = false; // render() rescales anyway
    exportSettled = true;
    render();
  } else if (previewDeferred) {
    previewDeferred = false;
    queuePreviewScale();
  }
}
function setExportStatus(message, isError) {
  const el = $("exportStatus");
  if (!el) return;
  el.textContent = message || "";
  el.className = "status" + (isError ? " err" : "");
}
function setExportBusy(busy) {
  exportBusy = busy;
  const btn = $("downloadBtn"), shareBtn = $("shareBtn");
  if (btn) btn.disabled = busy;
  if (shareBtn) shareBtn.disabled = busy;
  document.querySelectorAll("#cardDownloadsList .card-dl-btn").forEach(b => { b.disabled = busy; });
}
function updateExportUI(total) {
  const btn = $("downloadBtn"), shareBtn = $("shareBtn"), wrap = $("cardDownloads"), list = $("cardDownloadsList");
  if (btn) {
    btn.innerHTML = total > 1
      ? "Download " + total + " PNGs &middot; 1080&times;1920"
      : "Download PNG &middot; 1080&times;1920";
    btn.disabled = exportBusy;
  }
  if (shareBtn) {
    shareBtn.hidden = !shareSupport.single;
    shareBtn.disabled = exportBusy;
    shareBtn.innerHTML = shareLabel(total);
  }
  if (wrap) wrap.hidden = total < 2;
  if (list) {
    if (list.children.length !== total) {
      let html = "";
      for (let i = 0; i < total; i++) {
        html += '<button type="button" class="card-dl-btn" data-index="' + i + '" aria-label="Download card ' + (i + 1) + ' as PNG">'
              + '<span>Card ' + String(i + 1).padStart(2, "0") + '</span>'
              + '<span class="card-dl-tag" aria-hidden="true">PNG &darr;</span></button>';
      }
      list.innerHTML = html;
    }
    list.querySelectorAll(".card-dl-btn").forEach(b => { b.disabled = exportBusy; });
  }
}

// Our own already-loaded stylesheets. html2canvas clones the page into a hidden iframe
// and leaves <link rel="stylesheet"> pointing at the network: if that re-fetch fails or
// stalls (flaky mobile connection, offline, cache disabled) the clone renders unstyled,
// the canvas comes out 0px wide and encoding fails. Inline our rules into the clone so
// it never depends on the network for layout.
let localCssText = null;
function localCss() {
  if (localCssText !== null) return localCssText;
  const parts = [];
  for (const sheet of document.styleSheets) {
    const href = sheet.href || "";
    // cross-origin sheets (Google Fonts) cannot be read and are left to the browser
    if (href && !href.startsWith(location.origin + "/")) continue;
    try {
      for (const rule of sheet.cssRules) parts.push(rule.cssText);
    } catch (err) { /* unreadable sheet: keep its <link> */ }
  }
  localCssText = parts.join("\n");
  return localCssText;
}
function hardenClone(doc) {
  const css = localCss();
  if (!css || !doc) return;
  let injected = false;
  doc.querySelectorAll('link[rel="stylesheet"]').forEach(link => {
    const href = link.getAttribute("href") || "";
    if (href && /^(https?:)?\/\//i.test(href) && !href.startsWith(location.origin + "/")) return;
    if (injected) { link.remove(); return; }
    const style = doc.createElement("style");
    style.textContent = css;
    link.parentNode.replaceChild(style, link);
    injected = true;
  });
  if (!injected && doc.head) {
    const style = doc.createElement("style");
    style.textContent = css;
    doc.head.appendChild(style);
  }
}
function canvasToBlob(canvas) {
  return new Promise((resolve) => {
    try { canvas.toBlob(b => resolve(b || null), "image/png"); }
    catch (err) { resolve(null); }
  });
}
function dataUrlToBlob(dataUrl) {
  const comma = String(dataUrl || "").indexOf(",");
  if (comma < 0) return null;
  const mime = (dataUrl.slice(0, comma).match(/^data:([^;]+)/) || [])[1] || "image/png";
  const bin = atob(dataUrl.slice(comma + 1));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}
async function encodeCardPng(canvas) {
  // a zero-width/height canvas means the capture collapsed (e.g. an unstyled clone);
  // encoding it yields null / "data:," so report it as a retryable capture failure
  if (!canvas || canvas.width < 2 || canvas.height < 2) throw new Error("Empty capture");
  let blob = await canvasToBlob(canvas);
  if (blob && blob.size) return blob;
  // some engines (notably mobile Safari under memory pressure) hand back null from
  // toBlob; data-URL encoding is the fallback (throws SecurityError if tainted)
  blob = dataUrlToBlob(canvas.toDataURL("image/png"));
  if (!blob || !blob.size) throw new Error("PNG encoding failed");
  return blob;
}
async function inlineExportUrl(url) {
  const first = await urlToDataUrl(url);
  if (first) return first;
  // one quick retry for a transient network / proxy hiccup
  await wait(150);
  return urlToDataUrl(url);
}
async function renderCardPng(card, stamp, index, total) {
  // html2canvas re-requests remote images with CORS; a cached non-CORS response
  // can make it drop the backdrop/poster. Fetch them ourselves as data URLs and
  // swap them into the cloned card so the export always matches the preview.
  const inlined = new Map();
  const bgEl = card.querySelector(".sc-bg");
  const bgUrl = bgUrlOf(bgEl);
  let bakedBg = false;
  if (bgUrl) {
    const data = await inlineExportUrl(bgUrl);
    if (data) inlined.set(bgUrl, data);
    const bgCs = bgEl ? getComputedStyle(bgEl) : null;
    const filterCss = bgCs ? bgCs.filter : "none";
    const blurPx = parseFloat((filterCss.match(/blur\(([\d.]+)px\)/) || [])[1]) || 0;
    const m = bgCs ? (bgCs.transform || "").match(/matrix\(([^,]+)/) : null;
    const bgScale = m ? parseFloat(m[1]) || 1 : 1;
    const src = inlined.get(bgUrl) || bgUrl;
    // bake whenever the backdrop has a filter or a zoom/scale transform
    if ((blurPx > 0 || bgScale !== 1) && src) {
      const xRaw = (bgCs && bgCs.backgroundPositionX) || "50%";
      const yRaw = (bgCs && bgCs.backgroundPositionY) || "50%";
      const posX = xRaw.endsWith("%") ? parseFloat(xRaw) / 100 : 0.5;
      const posY = yRaw.endsWith("%") ? parseFloat(yRaw) / 100 : 0.5;
      const origin = ((bgCs && bgCs.transformOrigin) || "").split(" ").map(parseFloat);
      const baked = await bakeBackdrop(src, filterCss, bgScale, posX, posY, origin[0], origin[1]);
      if (baked) { inlined.set(bgUrl, baked); bakedBg = true; }
    }
  }
  for (const img of card.querySelectorAll("img")) {
    if (/^https?:/i.test(img.src) && !inlined.has(img.src)) {
      const data = await inlineExportUrl(img.src);
      if (data) inlined.set(img.src, data);
    }
  }
  const name = "reviewstubs-" + stamp + (total > 1 ? "-" + (index + 1) : "") + ".png";
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const canvas = await html2canvas(card, {
        scale: 1920 / (card.offsetHeight || 1920),
        useCORS: true, backgroundColor: null, logging: false,
        onclone: (doc) => {
          hardenClone(doc);
          const cloned = doc.getElementById(card.id);
          if (!cloned) return;
          const cbg = cloned.querySelector(".sc-bg");
          const curl = bgUrlOf(cbg);
          if (cbg) {
            if (curl && inlined.has(curl)) cbg.style.backgroundImage = 'url("' + inlined.get(curl) + '")';
            // an image we could not inline stays remote: a cached non-CORS copy would
            // taint the canvas and kill encoding, so leave it out of the capture
            else if (curl && !/^(data:|blob:)/i.test(curl)) cbg.style.backgroundImage = "none";
            if (bakedBg) { cbg.style.filter = "none"; cbg.style.transform = "none"; }
          }
          cloned.querySelectorAll("img").forEach(img => {
            const src = img.getAttribute("src");
            const data = (src && inlined.get(src)) || inlined.get(img.src);
            if (data) img.setAttribute("src", data);
            else if (src && !/^(data:|blob:)/i.test(src)) img.removeAttribute("src");
          });
        }
      });
      const blob = await encodeCardPng(canvas);
      return { name, blob };
    } catch (err) {
      lastErr = err;
      console.warn("Card capture attempt " + (attempt + 1) + " failed:", err);
      if (attempt === 0) await wait(150);
    }
  }
  throw lastErr || new Error("PNG encoding failed");
}

async function renderCards(indices, stamp) {
  const stack = $("storyStack");
  const cards = [...stack.querySelectorAll(".story")];
  // stop any snap tween/timer so it cannot rewrite the stack transform mid-capture,
  // and bake its position into scrollLeft before the poses are recorded
  cancelCarouselSnap();
  const stackPrevTransform = stack.style.transform;
  // carousel mode poses each card with its own inline transform/opacity; html2canvas
  // captures those as-is, so a side card comes out rotated, shrunk and clipped.
  // Save the poses, flatten every card to its native 1080x1920 frame for the capture.
  const poses = cards.map(card => ({
    card,
    transform: card.style.transform,
    opacity: card.style.opacity,
    zIndex: card.style.zIndex,
    pointerEvents: card.style.pointerEvents
  }));
  const outputs = [];
  // export at native size: undo the preview-only shrink while capturing
  stack.style.transform = "none";
  for (const p of poses) {
    p.card.style.transform = "none";
    p.card.style.opacity = "1";
    p.card.style.zIndex = "";
    p.card.style.pointerEvents = "";
  }
  try {
    for (let n = 0; n < indices.length; n++) {
      const i = indices[n];
      setExportStatus(indices.length > 1
        ? "Rendering " + (n + 1) + " of " + indices.length + "..."
        : "Rendering card " + (i + 1) + "...");
      outputs.push(await renderCardPng(cards[i], stamp, i, cards.length));
    }
  } finally {
    for (const p of poses) {
      p.card.style.transform = p.transform;
      p.card.style.opacity = p.opacity;
      p.card.style.zIndex = p.zIndex;
      p.card.style.pointerEvents = p.pointerEvents;
    }
    stack.style.transform = stackPrevTransform;
    applyPreviewScale();
  }
  return outputs;
}
const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));

async function exportOne(index) {
  if (exportBusy) return;
  setExportBusy(true);
  try {
    const [out] = await renderCards([index], Date.now());
    saveBlob(out.blob, out.name);
    setExportStatus("Card " + (index + 1) + " saved as PNG.");
  } catch (err) {
    console.error("Card export failed:", err);
    setExportStatus("Could not save this card. Please try again.", true);
  } finally {
    finishExport();
  }
}

$("downloadBtn").addEventListener("click", async () => {
  if (exportBusy) return;
  setExportBusy(true);
  try {
    const cards = [...$("storyStack").querySelectorAll(".story")];
    const outputs = await renderCards(cards.map((_, i) => i), Date.now());
    // Each card is its own PNG. Small gaps give browsers time to queue every file;
    // if a phone only keeps the first one, the per-card buttons cover the rest.
    for (let i = 0; i < outputs.length; i++) {
      saveBlob(outputs[i].blob, outputs[i].name);
      if (i < outputs.length - 1) {
        setExportStatus("Saving " + (i + 1) + " of " + outputs.length + "...");
        await wait(450);
      }
    }
    setExportStatus(outputs.length > 1
      ? "Saved " + outputs.length + " separate PNGs. If your browser only kept the first, tap the card buttons below."
      : "PNG saved.");
  } catch (err) {
    console.error("Export failed:", err);
    setExportStatus("Export failed. Please try again.", true);
  } finally {
    finishExport();
  }
});
$("cardDownloadsList").addEventListener("click", (e) => {
  const btn = e.target.closest && e.target.closest(".card-dl-btn");
  if (!btn) return;
  exportOne(Number(btn.dataset.index));
});
$("shareBtn").addEventListener("click", async () => {
  if (exportBusy || !shareSupport.single) return;
  const stack = $("storyStack");
  const total = stack ? stack.querySelectorAll(".story").length : 0;
  if (!total) return;
  const indices = shareIndices(total);
  const signature = shareSignature();
  const title = "ReviewStubs \u2014 " + getData().title;
  const cached = shareCache && shareCache.signature === signature && sameIndices(shareCache.indices, indices);
  setExportBusy(true);
  let files = cached ? cached.files : null;
  if (!files) {
    try {
      const outputs = await renderCards(indices, Date.now());
      files = outputs.map(o => new File([o.blob], o.name, { type: "image/png" }));
      shareCache = { signature, indices, files };
    } catch (err) {
      console.error("Share render failed:", err);
      setExportStatus("Could not prepare the image for sharing. Try downloading instead.", true);
      finishExport();
      return;
    }
  }
  try {
    // No awaits between a cache hit and navigator.share, so a retry still counts
    // as a fresh tap when the first attempt's user activation had expired.
    await navigator.share({ files, title });
    setExportStatus(files.length > 1 ? "Shared " + files.length + " images." : "Image shared.");
  } catch (err) {
    if (err && err.name === "AbortError") {
      // the share sheet was dismissed - not an error
      if (!pendingRender) setExportStatus("");
    } else if (err && err.name === "NotAllowedError") {
      setExportStatus("Tap Share again to open the share sheet.");
    } else {
      console.error("Share failed:", err);
      setExportStatus("Could not share. Try downloading instead.", true);
    }
  } finally {
    finishExport();
  }
});
// Newest TMDB lookup wins: an older slow response must not overwrite a later pick.
let tmdbSeq = 0;
async function fetchTMDB(options = {}) {
  const status = $("fetchStatus");
  const seq = ++tmdbSeq;
  let tmdbUrl;
  if (options.id) {
    // exact TMDB movie id from a Letterboxd activity entry: no title search needed
    tmdbUrl = "/api/tmdb?id=" + encodeURIComponent(options.id);
  } else {
    const title = (options.title || $("movieTitle").value.trim());
    if (!title) { status.textContent = "Add a movie title first."; status.className = "status err"; return; }
    // Send the release year too: a title-only search for a common name like
    // "Resurrection" returns whichever film TMDB ranks first, not the one reviewed.
    const rawYear = String(options.year != null ? options.year : $("year").value).trim();
    const year = /^\d{4}$/.test(rawYear) ? rawYear : "";
    // v=3 busts browser + Vercel edge caches from the old title-only lookups
    tmdbUrl = "/api/tmdb?title=" + encodeURIComponent(title) + "&v=3";
    if (year) tmdbUrl += "&year=" + year;
  }
  status.textContent = "Searching TMDB..."; status.className = "status";
  try {
    const res = await fetch(tmdbUrl);
    if (seq !== tmdbSeq) return;
    // an id removed from TMDB falls back to the title+year search
    if (options.id && res.status === 404) {
      const fallbackTitle = options.title || $("movieTitle").value.trim();
      if (fallbackTitle) {
        await fetchTMDB({ title: fallbackTitle, year: options.year || $("year").value });
        return;
      }
    }
    // The review fields are already filled by the Letterboxd step; render them even
    // when the TMDB lookup fails so the preview never shows stale content.
    if (res.status === 404) { status.textContent = "No TMDB match found."; status.className = "status err"; render(); return; }
    if (res.status === 429) { status.textContent = "Too many requests - wait a moment and try again."; status.className = "status err"; render(); return; }
    if (!res.ok) { status.textContent = "TMDB lookup failed. Please try again."; status.className = "status err"; render(); return; }
    const d = await res.json();
    if (seq !== tmdbSeq) return;
    // backdrop choices: TMDB images list, or the single default backdrop
    state.backdrops = (d.backdrops && d.backdrops.length) ? d.backdrops : (d.backdrop ? [d.backdrop] : []);
    state.backdropIndex = 0;
    $("backdropUrl").value = state.backdrops[0] || d.backdrop || "";
    if (d.director) $("director").value = d.director;
    if (d.origin) $("origin").value = d.origin;
    if (d.year) $("year").value = d.year;
    if (d.cast && d.cast.length) $("castList").value = d.cast.join(", ");
    // poster choices: TMDB poster list, or the single default poster
    state.posters = (d.posters && d.posters.length) ? d.posters : (d.poster ? [d.poster] : []);
    state.posterIndex = 0;
    if (state.posters[0] || d.poster) $("posterUrl").value = state.posters[0] || d.poster;
    status.textContent = "TMDB loaded OK";
    render();
  } catch (err) {
    if (seq !== tmdbSeq) return;
    status.textContent = "TMDB fetch failed. Please try again.";
    status.className = "status err";
    render();
  }
}
/* ---------- UI theme: dark by default, light on demand. Card output is untouched. ---------- */
const THEME_KEY = "reviewstubs-ui-theme";
function applyTheme(theme) {
  const light = theme === "light";
  document.documentElement.dataset.theme = light ? "light" : "dark";
  const btn = $("themeToggle"), text = $("themeToggleText"), meta = $("themeColorMeta");
  const next = light ? "dark" : "light";
  const label = "Switch to " + next + " mode";
  if (btn) { btn.setAttribute("aria-label", label); btn.title = label; }
  if (text) text.textContent = light ? "Dark" : "Light";
  if (meta) meta.setAttribute("content", light ? "#fbfbf8" : "#0a0a0a");
}
function initTheme() {
  let saved = "dark";
  try { saved = localStorage.getItem(THEME_KEY) === "light" ? "light" : "dark"; } catch (err) {}
  applyTheme(saved);
}
$("themeToggle")?.addEventListener("click", () => {
  const next = document.documentElement.dataset.theme === "light" ? "dark" : "light";
  applyTheme(next);
  try { localStorage.setItem(THEME_KEY, next); } catch (err) {}
});
initTheme();
render();
// mobile/portrait: start with the Review sheet open so the Letterboxd link field is visible
if (mobileToolMq.matches) setActiveTool("input");
// webfonts change text metrics: re-paginate once they are ready / finish loading.
// A short delayed fallback catches mobile browsers that apply the loaded font
// without firing loadingdone, so a card can never stay clipped after a font swap.
function repaginateOnFonts() {
  render();
  setTimeout(() => { if (reviewOverflows($("storyStack"))) render(); }, 1200);
}
if (document.fonts && document.fonts.ready) {
  document.fonts.ready.then(repaginateOnFonts);
  if (document.fonts.addEventListener) document.fonts.addEventListener("loadingdone", repaginateOnFonts);
}
// terminal clock in the top bar
(() => {
  const el = $("uiClock");
  if (!el) return;
  const tick = () => { el.textContent = new Date().toLocaleTimeString("en-GB", { hour12: false }); };
  tick();
  setInterval(tick, 1000);
})();
// movie-quote ticker in the spec strip: fades to the next quote every few seconds
const MOVIE_QUOTES = [
  { text: "Here's looking at you, kid.", film: "Casablanca", year: 1942 },
  { text: "May the Force be with you.", film: "Star Wars", year: 1977 },
  { text: "I'm gonna make him an offer he can't refuse.", film: "The Godfather", year: 1972 },
  { text: "Life is like a box of chocolates. You never know what you're gonna get.", film: "Forrest Gump", year: 1994 },
  { text: "You're gonna need a bigger boat.", film: "Jaws", year: 1975 },
  { text: "Roads? Where we're going, we don't need roads.", film: "Back to the Future", year: 1985 },
  { text: "I'll be back.", film: "The Terminator", year: 1984 },
  { text: "You can't handle the truth!", film: "A Few Good Men", year: 1992 },
  { text: "Frankly, my dear, I don't give a damn.", film: "Gone with the Wind", year: 1939 },
  { text: "To infinity and beyond!", film: "Toy Story", year: 1995 }
];
(() => {
  const box = $("specbarQuote"), textEl = $("specbarQuoteText"), byEl = $("specbarQuoteBy");
  if (!box || !textEl || !byEl) return;
  let i = Math.floor(Math.random() * MOVIE_QUOTES.length);
  const paint = () => {
    const q = MOVIE_QUOTES[i];
    textEl.textContent = "\u201C" + q.text + "\u201D";
    byEl.textContent = "\u2014 " + q.film + " (" + q.year + ")";
  };
  const calm = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  paint();
  setInterval(() => {
    if (document.hidden) return;
    i = (i + 1) % MOVIE_QUOTES.length;
    if (calm) { paint(); return; }
    box.classList.add("is-out");
    setTimeout(() => { paint(); box.classList.remove("is-out"); }, 300);
  }, 6000);
})();
(() => {
  // TMDB attribution logo: if the self-hosted asset is missing, fall back to a plain text link
  document.querySelectorAll(".attrib-logo").forEach(link => {
    const logo = link.querySelector("img");
    const fallback = link.querySelector(".attrib-logo-fallback");
    if (!logo || !fallback) return;
    const fail = () => { logo.hidden = true; fallback.hidden = false; };
    logo.addEventListener("error", fail);
    if (logo.complete && logo.naturalWidth === 0) fail();
  });
})();
(() => {
  // credits & attribution dialog (topbar "Credits" button, all viewports)
  const dlg = $("creditsDialog"), btn = $("creditsBtn");
  if (!dlg || !btn || typeof dlg.showModal !== "function") return;
  btn.addEventListener("click", () => { if (!dlg.open) dlg.showModal(); });
  $("creditsClose")?.addEventListener("click", () => dlg.close());
  // click on the backdrop (the dialog element itself, outside the inner content) closes it
  dlg.addEventListener("click", (e) => { if (e.target === dlg) dlg.close(); });
})();
