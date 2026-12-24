
const $ = (id) => document.getElementById(id);
const state = {
  tpl: "cinematic",
  font: "'EB Garamond', serif",
  accent: "#f0c24b", bg: "#12100e", text: "#f2ede4",
  backdrops: [], backdropIndex: 0,
  duotone: 100, // background filter strength, 0-100
  blur: 0,      // background blur radius in CSS px, 0-100
  defaults: {
    cinematic: { font:"'EB Garamond', serif",   accent:"#f0c24b", bg:"#12100e", text:"#f2ede4", duotone:100, blur:0 },
    editorial: { font:"'EB Garamond', serif",    accent:"#c8442e", bg:"#f2ede4", text:"#1c1a17", duotone:100, blur:0 },
    noir:      { font:"'Inter', sans-serif",          accent:"#f0c24b", bg:"#000000", text:"#eeeeee", duotone:100, blur:36 },
    poster:    { font:"'EB Garamond', serif",    accent:"#f0c24b", bg:"#12100e", text:"#f2ede4", duotone:100, blur:36 },
    editorial2:{ font:"'EB Garamond', serif",   accent:"#f4f1ea", bg:"#0a1a2e", text:"#f4f1ea", duotone:100, blur:0 },
    classic:   { font:"'EB Garamond', serif",   accent:"#f0c24b", bg:"#12100e", text:"#f2ede4", duotone:100, blur:0 }
  }
};
const esc = (s) => String(s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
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
    review: $("reviewText").value.trim() || "Your review will appear here...",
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
function footHtml(d, hideStars) {
  const user = d.username ? esc(d.username) + " // Letterboxd" : "Letterboxd";
  const starHtml = hideStars ? "" : '<span class="sc-stars">' + stars(d.rating) + '</span>';
  return '<div class="sc-foot">' + starHtml + '<span>' + user + '</span></div>';
}

function pickBackdrop(d) {
  // the backdrop input always holds the currently chosen image (manual or picked)
  return d.backdrop || "";
}
function bgLayer(d) {
  const url = pickBackdrop(d);
  if (!url) return "";
  return '<div class="sc-bg" style="background-image:url(\''+esc(url)+'\')"></div>';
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
    const res = await fetch(viaProxy ? "/api/proxy?url=" + encodeURIComponent(url) : url,
      viaProxy ? {} : { mode: "cors", cache: "force-cache" });
    if (!res.ok) return "";
    // force an image mime type: /proxy always labels its body text/html
    return URL.createObjectURL(new Blob([await res.arrayBuffer()], { type: "image/jpeg" }));
  } catch (e) { return ""; }
}
function loadCorsImage(url) {
  if (duoImgCache.has(url)) return duoImgCache.get(url);
  const p = (async () => {
    if (/^(data:|blob:)/i.test(url)) return loadPlainImage(url);
    // local /proxy first (works for any host, no CORS noise), then direct fetch/plain image
    for (const viaProxy of [true, false]) {
      const objUrl = await fetchBlobUrl(url, viaProxy);
      const img = await loadPlainImage(objUrl || (viaProxy ? "data:," : url));
      if (objUrl) URL.revokeObjectURL(objUrl);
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
  if (strength <= 0) return; // 0% = untouched original backdrop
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
      return;
    }
    data = duotoneCanvas(img, state.bg, state.accent, strength).toDataURL("image/jpeg", 0.9);
    duoOutCache.set(key, data);
    if (duoOutCache.size > 24) duoOutCache.delete(duoOutCache.keys().next().value);
  }
  if (seq !== renderSeq) return;
  stackBgs().forEach(bg => { bg.style.backgroundImage = 'url("' + data + '")'; });
}

/* ---------- review pagination: fixed font size, overflow spills onto a new card ---------- */
// These templates keep the reviewer's paragraph breaks; the rest flow as one block.
const PARAGRAPH_TEMPLATES = new Set(["editorial2", "cinematic", "editorial", "noir", "poster", "classic"]);
function splitReviewWords(review, tpl) {
  const raw = String(review || "").trim();
  if (!raw) return [];
  const blocks = PARAGRAPH_TEMPLATES.has(tpl)
    ? raw.split(/\n+/).map(s => s.trim()).filter(Boolean) : [raw];
  return blocks.map(b => b.split(/\s+/).filter(Boolean)).filter(b => b.length);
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
    const words = paras[p];
    const take = Math.min(left, words.length - w);
    if (take > 0) parts.push(esc(words.slice(w, w + take).join(" ")));
    left -= take; w += take;
    if (w >= words.length) { p++; w = 0; }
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
  let top = "", zone = "", shade = "", extra = "", foot = null;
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
      foot = '<div class="sc-foot sc-foot-classic"><span>Letterboxd'
           + (d.username ? ' // ' + esc(d.username) : '') + '</span></div>';
    }
    zone = (first ? '<h3>Review</h3>' : '') + chunkHtml;
  }
  // continuation cards: same backdrop/duotone/frame, but the review fills the whole card
  // from top to bottom (no 40% zone, no title/meta/footer, only review text)
  if (!first) {
    return bgLayer(d) + shade
         + '<div class="sc-review-zone"><div class="sc-review">' + zone + '</div></div>';
  }
  // footer is a direct child of the review zone so flexbox pins it to the card bottom
  return bgLayer(d) + shade
       + extra
       + '<div class="sc-content">' + top + '</div>'
       + '<div class="sc-review-zone"><div class="sc-review">' + zone + '</div>'
       + (foot !== null ? foot
          : (tpl !== "editorial2" && tpl !== "noir" && tpl !== "poster" ? footHtml(d, tpl === "cinematic" || tpl === "editorial") : '')) + '</div>';
}
const BLUR_SCALE_PER_PX = 0.012; // scale the bg up so blur never exposes soft/empty edges
function blurScale(px) { return 1 + Math.max(0, px || 0) * BLUR_SCALE_PER_PX; }
function styleCardVars(el) {
  el.style.setProperty("--card-font", state.font);
  el.style.setProperty("--card-accent", state.accent);
  el.style.setProperty("--card-bg", state.bg);
  el.style.setProperty("--card-text", state.text);
  el.style.setProperty("--card-accent-rgb", hexToRgb(state.accent));
  el.style.setProperty("--card-bg-rgb", hexToRgb(state.bg));
  el.style.setProperty("--card-text-rgb", hexToRgb(state.text));
  const blur = Math.max(0, state.blur || 0);
  el.style.setProperty("--card-blur", blur + "px");
  el.style.setProperty("--card-blur-scale", blurScale(blur).toFixed(3));
}
// Blur doesn't affect layout/pagination, so the slider can update live without a full render.
function applyBlurVars() {
  const blur = Math.max(0, state.blur || 0);
  const px = blur + "px", scale = blurScale(blur).toFixed(3);
  document.querySelectorAll("#storyStack .story-inner, #measureInner").forEach(el => {
    el.style.setProperty("--card-blur", px);
    el.style.setProperty("--card-blur-scale", scale);
  });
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
function fitsChunk(d, pageIndex, chunkHtml) {
  const mc = $("storyMeasure"), mi = $("measureInner");
  mc.className = "story story-measure tpl-" + state.tpl + (pageIndex > 0 ? " is-continued" : "");
  mi.innerHTML = cardInnerHtml(d, pageIndex, chunkHtml, true);
  styleCardVars(mi);
  fitCardTitle(mc);
  fitPosterTitle(mc);
  const rev = mi.querySelector(".sc-review");
  // scrollHeight = full content height, clientHeight = height the fixed 40% zone gives it
  return !!rev && rev.scrollHeight <= rev.clientHeight + 1;
}
function paginate(d) {
  const paras = splitReviewWords(d.review, state.tpl);
  if (!paras.length) return [""];
  const pages = [];
  let pos = { p: 0, w: 0 };
  let index = 0;
  while (remainingWords(paras, pos) > 0 && index < 40) {
    const total = remainingWords(paras, pos);
    let lo = 1, hi = total, best = 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const chunk = takeWords(paras, pos, mid);
      if (fitsChunk(d, index, chunk.html)) { best = mid; lo = mid + 1; }
      else hi = mid - 1;
    }
    const chunk = takeWords(paras, pos, best);
    pages.push(chunk.html);
    pos = chunk.end;
    index++;
  }
  return pages.length ? pages : [""];
}

function render() {
  const seq = ++renderSeq;
  const d = getData();
  const stack = $("storyStack");
  const chunks = paginate(d);
  const total = chunks.length;
  stack.innerHTML = chunks.map((chunk, i) =>
    '<div class="story tpl-' + state.tpl + (i > 0 ? ' is-continued' : '') + '" id="storyCard' + i + '" data-page="' + (i + 1) + '">'
    + '<div class="story-inner">' + cardInnerHtml(d, i, chunk, i === total - 1) + '</div></div>'
  ).join("");
  stack.querySelectorAll(".story-inner").forEach(styleCardVars);
  stack.querySelectorAll(".story").forEach(card => { fitCardTitle(card); fitPosterTitle(card); });
  applyPreviewScale();
  updateBackdropUI();
  applyDuotone(pickBackdrop(d), seq);
}
// preview only: the real cards stay 1080x1920; the stack is visually shrunk to fit the stage
function applyPreviewScale() {
  const stack = $("storyStack"), wrap = stack && stack.parentElement;
  const stage = wrap && wrap.parentElement;
  if (!stack || !wrap || !stage) return;
  const cs = getComputedStyle(stage);
  const px = (v) => parseFloat(v) || 0;
  const padX = px(cs.paddingLeft) + px(cs.paddingRight);
  const padY = px(cs.paddingTop) + px(cs.paddingBottom);
  // bounded = desktop stage is a viewport-height scroll pane; on mobile the page itself scrolls
  const bounded = cs.overflowY === "auto" || cs.overflowY === "scroll";
  // fit to the stage's inner width (leave a little room for the card shadow)
  let scale = Math.max(160, stage.clientWidth - padX - 20) / 1080;
  if (bounded) {
    // desktop: shrink so the first card fits fully in view, no cut-off at the bottom
    const head = stage.querySelector(".stage-head");
    const headH = head ? head.offsetHeight + px(getComputedStyle(head).marginBottom) : 0;
    const availH = Math.max(240, stage.clientHeight - padY - headH - 28);
    scale = Math.min(scale, availH / 1920);
  }
  scale = Math.min(0.62, Math.max(0.14, scale));
  stack.style.transform = "scale(" + scale + ")";
  // extra height under the scaled stack for the card's drop shadow
  const extra = bounded ? 24 : 12;
  wrap.style.height = Math.ceil(stack.offsetHeight * scale + extra) + "px";
}
let previewRaf = 0;
function queuePreviewScale() {
  if (previewRaf) return;
  previewRaf = requestAnimationFrame(() => { previewRaf = 0; applyPreviewScale(); });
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
  bar.hidden = list.length === 0;
  if (!list.length) return;
  const cur = list.indexOf($("backdropUrl").value.trim());
  $("backdropLabel").innerHTML = cur >= 0
    ? "Backdrop <b>" + (cur + 1) + "</b> / " + list.length
    : "Backdrop <b>custom</b>";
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
let backdropWheelAt = 0;
$("storyStack").addEventListener("wheel", (e) => {
  if (!state.backdrops.length) return;
  e.preventDefault();
  const now = Date.now();
  if (now - backdropWheelAt < 300 || Math.abs(e.deltaY) < 1) return;
  backdropWheelAt = now;
  stepBackdrop(e.deltaY > 0 ? 1 : -1);
}, { passive: false });
document.addEventListener("keydown", (e) => {
  if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
  if (!state.backdrops.length) return;
  const t = e.target;
  if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
  e.preventDefault();
  stepBackdrop(e.key === "ArrowRight" ? 1 : -1);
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
function applyDefaults() {
  const def = state.defaults[state.tpl];
  state.font = def.font;
  state.accent = def.accent; state.bg = def.bg; state.text = def.text;
  state.duotone = def.duotone ?? 100;
  state.blur = def.blur ?? 0;
  $("fontSel").value = def.font;
  $("accentColor").value = def.accent;
  $("bgColor").value = def.bg;
  $("textColor").value = def.text;
  if ($("filterStrength")) { $("filterStrength").value = state.duotone; $("filterVal").textContent = state.duotone + "%"; }
  if ($("blurStrength")) { $("blurStrength").value = state.blur; $("blurVal").textContent = state.blur + "px"; }
}
$("fontSel").addEventListener("input", e => { state.font = e.target.value; render(); });
$("accentColor").addEventListener("input", e => { state.accent = e.target.value; render(); });
$("bgColor").addEventListener("input", e => { state.bg = e.target.value; render(); });
$("textColor").addEventListener("input", e => { state.text = e.target.value; render(); });
let duoDebounce = 0;
$("filterStrength")?.addEventListener("input", e => {
  state.duotone = parseInt(e.target.value, 10) || 0;
  $("filterVal").textContent = state.duotone + "%";
  clearTimeout(duoDebounce);
  duoDebounce = setTimeout(render, 70); // debounce: duotone is recomputed per pixel
});
$("blurStrength")?.addEventListener("input", e => {
  state.blur = parseInt(e.target.value, 10) || 0;
  $("blurVal").textContent = state.blur + "px";
  applyBlurVars();
});
$("resetStyle").addEventListener("click", () => { applyDefaults(); render(); });
["movieTitle","reviewText","rating","posterUrl","username","backdropUrl","director","origin","year","castList"].forEach(id => {
  const el = $(id); if (el) el.addEventListener("input", render);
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

async function fetchLetterboxd() {
  const url = $("lbUrl").value.trim();
  const status = $("fetchStatus");
  if (!url) { status.textContent = "Paste a Letterboxd review link first."; status.className = "status err"; return; }
  status.textContent = "Fetching Letterboxd..."; status.className = "status";
  let title = "";
  let html = "";
  try {
    // try the local proxy first (no CORS), fall back to direct fetch
    const proxyUrl = "/api/proxy?url=" + encodeURIComponent(url);
    let res;
    try {
      res = await fetch(proxyUrl);
      if (!res.ok) throw new Error("proxy miss");
    } catch (e) {
      res = await fetch(url);
    }
    html = await res.text();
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
        const found = list.find(x => x && x.reviewBody);
        if (found) { ldReview = found; break; }
      } catch (e) { /* ignore parse errors */ }
    }
    title = rawTitle;
    let ratingVal = 0;
    const m = rawTitle.match(/review of\s+(.+)$/i);
    if (m) title = m[1].trim();
    if (ldReview) {
      review = String(ldReview.reviewBody).trim();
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
      if (item.dateCreated) {
        const y = String(item.dateCreated).match(/\d{4}/);
        if (y) $("year").value = y[0];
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
    if (review) $("reviewText").value = review;
    if (poster) $("posterUrl").value = poster;
    $("rating").value = ratingVal || "";
    if (user) $("username").value = user;
  } catch (err) {
    status.textContent = "Letterboxd fetch failed (CORS) - paste the review manually below.";
    status.className = "status err";
    return;
  }
  // chain into TMDB using the movie title
  if (title) {
    await fetchTMDB(title);
  } else {
    status.textContent = "Fetched OK";
    render();
  }
}
$("fetchBtn").addEventListener("click", fetchLetterboxd);
async function urlToDataUrl(url) {
  if (/^data:/i.test(url)) return url; // already inlined (e.g. duotone output)
  try {
    const res = await fetch(url, { mode: "cors", cache: "no-store" });
    if (!res.ok) return null;
    const blob = await res.blob();
    return await new Promise((resolve) => {
      const fr = new FileReader();
      fr.onload = () => resolve(fr.result);
      fr.onerror = () => resolve(null);
      fr.readAsDataURL(blob);
    });
  } catch (e) { return null; }
}
const bgUrlOf = (el) => {
  const m = el && el.style.backgroundImage.match(/url\(["']?(.*?)["']?\)/);
  return m ? m[1] : "";
};
// html2canvas ignores CSS filters, so bake the backdrop's blur/filter, cover-fit and
// zoom into a canvas bitmap for the export. Mirrors .sc-bg CSS (cover, position, scale).
async function bakeBackdrop(dataUrl, filterCss, scale, posY) {
  const img = await loadPlainImage(dataUrl);
  if (!img || !img.naturalWidth) return "";
  const W = 1080, H = 1920;
  const c = document.createElement("canvas");
  c.width = W; c.height = H;
  const ctx = c.getContext("2d");
  const cover = Math.max(W / img.naturalWidth, H / img.naturalHeight);
  const dw = img.naturalWidth * cover, dh = img.naturalHeight * cover;
  const dx = (W - dw) / 2, dy = (H - dh) * posY;
  ctx.filter = filterCss && filterCss !== "none" ? filterCss : "none";
  ctx.translate(W / 2, H / 2);
  ctx.scale(scale || 1, scale || 1);
  ctx.translate(-W / 2, -H / 2);
  ctx.drawImage(img, dx, dy, dw, dh);
  return c.toDataURL("image/jpeg", 0.92);
}
$("downloadBtn").addEventListener("click", async () => {
  // export every card in the stack (page 1, page 2, ...) as separate PNGs
  const cards = [...$("storyStack").querySelectorAll(".story")];
  const stamp = Date.now();
  // export at native size: undo the preview-only shrink while capturing
  const stackPrevTransform = $("storyStack").style.transform;
  $("storyStack").style.transform = "none";
  for (let i = 0; i < cards.length; i++) {
    const card = cards[i];
    // html2canvas re-requests remote images with CORS; a cached non-CORS response
    // can make it drop the backdrop/poster. Fetch them ourselves as data URLs and
    // swap them into the cloned card so the export always matches the preview.
    const inlined = new Map();
    const bgEl = card.querySelector(".sc-bg");
    const bgUrl = bgUrlOf(bgEl);
    let bakedBg = false;
    if (bgUrl) {
      const data = await urlToDataUrl(bgUrl);
      if (data) inlined.set(bgUrl, data);
      const bgCs = bgEl ? getComputedStyle(bgEl) : null;
      const filterCss = bgCs ? bgCs.filter : "none";
      const blurPx = parseFloat((filterCss.match(/blur\(([\d.]+)px\)/) || [])[1]) || 0;
      const src = inlined.get(bgUrl) || bgUrl;
      if (blurPx > 0 && src) {
        const m = (bgCs.transform || "").match(/matrix\(([^,]+)/);
        const bgScale = m ? parseFloat(m[1]) || 1 : 1;
        const yRaw = bgCs.backgroundPositionY || "50%";
        const posY = yRaw.endsWith("%") ? parseFloat(yRaw) / 100 : 0.5;
        const baked = await bakeBackdrop(src, filterCss, bgScale, posY);
        if (baked) { inlined.set(bgUrl, baked); bakedBg = true; }
      }
    }
    for (const img of card.querySelectorAll("img")) {
      if (/^https?:/i.test(img.src) && !inlined.has(img.src)) {
        const data = await urlToDataUrl(img.src);
        if (data) inlined.set(img.src, data);
      }
    }
    const canvas = await html2canvas(card, {
      scale: 1920 / card.offsetHeight,
      useCORS: true, backgroundColor: null, logging: false,
      onclone: (doc) => {
        const cloned = doc.getElementById(card.id);
        if (!cloned) return;
        const cbg = cloned.querySelector(".sc-bg");
        const curl = bgUrlOf(cbg);
        if (curl && inlined.has(curl)) cbg.style.backgroundImage = 'url("' + inlined.get(curl) + '")';
        if (cbg && bakedBg) { cbg.style.filter = "none"; cbg.style.transform = "none"; }
        cloned.querySelectorAll("img").forEach(img => {
          const src = img.getAttribute("src");
          if (src && inlined.has(src)) img.setAttribute("src", inlined.get(src));
        });
      }
    });
    const a = document.createElement("a");
    a.download = "reviewstubs-" + stamp + (cards.length > 1 ? "-" + (i + 1) : "") + ".png";
    a.href = canvas.toDataURL("image/png");
    a.click();
    await new Promise(r => setTimeout(r, 250)); // let the browser start each download before the next
  }
  $("storyStack").style.transform = stackPrevTransform;
  applyPreviewScale();
});
async function fetchTMDB(forcedTitle) {
  const status = $("fetchStatus");
  const title = (forcedTitle || $("movieTitle").value.trim());
  if (!title) { status.textContent = "Add a movie title first."; status.className = "status err"; return; }
  status.textContent = "Searching TMDB..."; status.className = "status";
  try {
    const res = await fetch("/api/tmdb?title=" + encodeURIComponent(title));
    if (!res.ok) { status.textContent = "No TMDB match found."; status.className = "status err"; return; }
    const d = await res.json();
    // backdrop choices: TMDB images list, or the single default backdrop
    state.backdrops = (d.backdrops && d.backdrops.length) ? d.backdrops : (d.backdrop ? [d.backdrop] : []);
    state.backdropIndex = 0;
    $("backdropUrl").value = state.backdrops[0] || d.backdrop || "";
    if (d.director) $("director").value = d.director;
    if (d.origin) $("origin").value = d.origin;
    if (d.year) $("year").value = d.year;
    if (d.cast && d.cast.length) $("castList").value = d.cast.join(", ");
    if (d.poster) $("posterUrl").value = d.poster;
    status.textContent = "TMDB loaded OK";
    render();
  } catch (err) {
    status.textContent = "TMDB fetch failed: " + err.message;
    status.className = "status err";
  }
}
$("tmdbFetchBtn")?.addEventListener("click", () => fetchTMDB());
render();
// webfonts change text metrics: re-paginate once they are ready / finish loading
if (document.fonts && document.fonts.ready) {
  document.fonts.ready.then(() => render());
  if (document.fonts.addEventListener) document.fonts.addEventListener("loadingdone", () => render());
}
