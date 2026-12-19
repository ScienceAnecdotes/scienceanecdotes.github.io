/* ==========================================================================
   Science Anecdotes: submissions and admin area.
   Loaded by index.html after the main script (it needs window.SA).
   Public visitors never need anything in here to read the site.
   ========================================================================== */
(function () {
  'use strict';
  const SA = window.SA;

  // If Firebase could not start, keep the buttons from doing nothing silently.
  if (!SA || !SA.db || !SA.auth) {
    ['#submit-work-btn', '#my-subs-btn'].forEach(function (s) {
      const b = document.querySelector(s);
      if (b) b.addEventListener('click', function () { alert('Submissions are unavailable right now. Please try again later.'); });
    });
    return;
  }

  const { firebase, auth, db, esc } = SA;
  const ADMIN_EMAIL = 'science.anecdotes.lb@gmail.com';
  const CHUNK = 700000;                 // base64 characters per database document
  const MAX_PDF = 3 * 1024 * 1024;      // 3 MB
  const MAX_TEX = 600 * 1024;           // 600 KB
  const MAX_SLOTS = 20;                 // submissions per account
  const FIELD_OPTIONS = ['Math', 'Physics', 'Chemistry', 'Astronomy', 'Biology', 'Philosophy', 'Science'].map(function (x) { return [x, x]; });
  const LEVEL_OPTIONS = [['School Education.', 'School Education'], ['High-school Education.', 'High-school Education'], ['College Degree.', 'College Degree']];
  const RESERVED = ['index', '404', 'pdfs', 'guidelines', 'templates', 'entries', 'admin', 'favicon', 'assets', 'admin-js'];
  const STATUS = {
    pending: ['Waiting for review', 'b-wait'], returned: ['Needs changes', 'b-ret'], published: ['Published', 'b-ok'],
    rejected: ['Not accepted', 'b-no'], draft: ['Draft', 'b-draft'], hidden: ['Hidden', 'b-hid']
  };
  const $ = function (sel, root) { return (root || document).querySelector(sel); };

  /* === HEADER-PARSE START === */
var MONTHS = ['january','february','march','april','may','june','july','august','september','october','november','december'];
var DATE_RE = /([A-Za-z]+)\.?\s+(\d{1,2})\s*,?\s*(\d{4})/;

function parseDateText(s){
  var m = DATE_RE.exec(s || '');
  if (!m) return null;
  var mi = MONTHS.indexOf(m[1].toLowerCase());
  if (mi < 0) return null;
  var d = +m[2], y = +m[3];
  if (d < 1 || d > 31) return null;
  return { iso: y + '-' + String(mi + 1).padStart(2, '0') + '-' + String(d).padStart(2, '0'), text: m[0] };
}

// Group PDF.js text items into visual rows (top to bottom), each a single string.
function itemsToRows(items){
  var rows = [];
  items.forEach(function(it){
    if (!it.str || !it.str.trim()) return;
    var y = it.transform[5], x = it.transform[4];
    var row = rows.find(function(r){ return Math.abs(r.y - y) <= 3; });
    if (!row){ row = { y: y, parts: [] }; rows.push(row); }
    row.parts.push({ x: x, s: it.str });
  });
  rows.sort(function(a, b){ return b.y - a.y; });
  return rows.map(function(r){
    r.parts.sort(function(a, b){ return a.x - b.x; });
    return r.parts.map(function(p){ return p.s; }).join(' ').replace(/\s+/g, ' ').trim();
  });
}

// rows: array of strings from the top of page 1. Returns {section,title,author,dateIso,dateText} or {error}.
function parseHeaderRows(rows){
  var i0 = -1, kind = '';
  for (var i = 0; i < Math.min(rows.length, 6); i++){
    var m = /Daily\s+Science\s+(Anecdote|Article)s?/i.exec(rows[i]);
    if (m){ i0 = i; kind = m[1].toLowerCase(); break; }
  }
  if (i0 < 0) return { error: 'The header line "Daily Science Anecdote" or "Daily Science Article" is missing.' };
  var i1 = -1;
  for (var j = i0 + 1; j < Math.min(rows.length, i0 + 4); j++){
    if (/^Topic\s*:/i.test(rows[j])){ i1 = j; break; }
  }
  if (i1 < 0) return { error: 'The "Topic: your title" line is missing under the header.' };
  var i2 = -1;
  for (var k = i1 + 1; k < Math.min(rows.length, i1 + 6); k++){
    if (/^by\s+/i.test(rows[k])){ i2 = k; break; }
  }
  if (i2 < 0) return { error: 'The "by Author Name" line is missing.' };
  // Join a wrapped title; "Every-" + "one" becomes "Everyone" (hyphen at a line break before a lowercase word).
  var title = rows.slice(i1, i2).reduce(function(acc, r){
    if (!acc) return r;
    return /[A-Za-z]-$/.test(acc) && /^[a-z]/.test(r) ? acc.slice(0, -1) + r : acc + ' ' + r;
  }, '').replace(/^Topic\s*:\s*/i, '').trim();
  var byRow = rows[i2];
  var date = parseDateText(byRow) || parseDateText(rows.slice(i0, i2 + 2).join(' '));
  if (!date) return { error: 'The date (for example September 11, 2026) is missing next to the author name.' };
  var author = byRow.replace(date.text, '').replace(/^by\s+/i, '').trim();
  if (!title || !author) return { error: 'The title or the author name is empty.' };
  if (/^the title$/i.test(title) || /^author$/i.test(author)) return { error: 'The template still has its placeholder title or author name.' };
  return { section: kind, title: title, author: author, dateIso: date.iso, dateText: date.text };
}

function texArg(text, name){
  var re = new RegExp('\\\\newcommand\\s*\\{\\\\' + name + '\\}\\s*\\{((?:[^{}]|\\{[^{}]*\\})*)\\}');
  var m = re.exec(text);
  return m ? m[1].replace(/\\([&%_#$])/g, '$1').replace(/\s+/g, ' ').trim() : '';
}

function parseTexHeader(text){
  var m = /Daily\s+Science\s+(Anecdote|Article)s?/i.exec(text);
  if (!m) return { error: 'The header "Daily Science Anecdote" or "Daily Science Article" is missing from the .tex file.' };
  var title = texArg(text, 'docTopic'), author = texArg(text, 'docAuthor'), dateText = texArg(text, 'docDate');
  if (!title || !author || !dateText) return { error: 'The \\docTopic, \\docAuthor and \\docDate lines are missing from the .tex file.' };
  var date = parseDateText(dateText);
  if (!date) return { error: 'The \\docDate line should look like September 11, 2026.' };
  if (/^the title$/i.test(title) || /^author$/i.test(author)) return { error: 'The template still has its placeholder title or author name.' };
  return { section: m[1].toLowerCase(), title: title, author: author, dateIso: date.iso, dateText: date.text };
}
/* === HEADER-PARSE END === */

  /* ---------------------------------------------------------------- styles */
  const css = `
  #sheet-view{flex:1 0 auto;}
  .wf-body{max-width:720px;}
  .wf-intro{font-size:14px;line-height:1.55;margin:0 0 20px;opacity:.9;}
  .wf-row{margin:0 0 18px;}
  .wf-label{display:block;font-weight:700;font-size:13.5px;margin:0 0 6px;color:var(--dark-blue);}
  .wf-hint{display:block;font-size:12px;opacity:.7;margin-top:5px;line-height:1.4;}
  .wf-input,.wf-select,.wf-text{width:100%;padding:11px 14px;border:1.5px solid var(--light-blue);border-radius:10px;background:var(--white);color:var(--dark-blue);font-size:14.5px;font-family:inherit;letter-spacing:inherit;}
  .wf-input:focus,.wf-select:focus,.wf-text:focus{border-color:var(--blue);outline:none;}
  .wf-text{min-height:104px;resize:vertical;line-height:1.45;}
  .wf-other{margin-top:8px;}
  .wf-two{display:grid;grid-template-columns:1fr;gap:14px;}
  @media (min-width:640px){.wf-two{grid-template-columns:1fr 1fr;}}
  .wf-seg{display:flex;gap:10px;}
  .wf-seg button{flex:1;padding:13px;border-radius:10px;border:1.5px solid var(--dark-blue);background:var(--white);color:var(--dark-blue);font-weight:700;font-size:14.5px;cursor:pointer;}
  .wf-seg button:hover{border-color:var(--blue);color:var(--blue);}
  .wf-seg button.is-active{background:var(--dark-blue);border-color:var(--dark-blue);color:var(--white);}
  .wf-drop{border:2px dashed var(--blue);border-radius:14px;background:var(--white);padding:30px 16px;text-align:center;cursor:pointer;display:flex;flex-direction:column;gap:5px;color:var(--dark-blue);}
  .wf-drop strong{font-size:15px;}
  .wf-drop span{font-size:12.5px;opacity:.75;}
  .wf-drop:hover,.wf-drop.is-over,.wf-drop:focus-visible{background:var(--light-blue);}
  .wf-filestatus{font-size:13px;margin-top:9px;line-height:1.45;}
  .wf-ok{color:#1d7a4d;} .wf-bad{color:#b3261e;}
  .wf-private{border-left:3px solid var(--blue);padding:2px 0 2px 14px;margin:6px 0 18px;}
  .wf-private-h{font-size:12.5px;font-weight:700;color:var(--blue);margin:0 0 12px;}
  .wf-check{display:flex;gap:10px;align-items:flex-start;font-size:13.5px;line-height:1.45;margin:4px 0 6px;}
  .wf-check input{margin-top:3px;}
  .wf-error{background:#fdecea;color:#8a1c14;padding:12px 14px;border-radius:10px;font-size:13.5px;line-height:1.5;margin:14px 0;}
  .wf-error ul{margin:0;padding-left:18px;}
  .wf-actions{display:flex;gap:12px;flex-wrap:wrap;margin:22px 0 10px;}
  .wf-actions .send-btn{flex:1 1 170px;padding:14px;font-size:15px;}
  .wf-actions .send-btn.is-ghost{background:var(--white);color:var(--dark-blue);border:1.5px solid var(--dark-blue);}
  .wf-actions .send-btn.is-ghost:hover{background:var(--light-blue);}
  .wf-actions .send-btn.is-danger{background:#b3261e;}
  .wf-actions .send-btn:disabled{opacity:.55;cursor:default;}
  .hero-btn{background:var(--white);color:var(--dark-blue);border:none;border-radius:12px;padding:16px 38px;font-family:var(--spartan);letter-spacing:-0.05em;font-weight:700;font-size:clamp(20px,4.4vw,28px);cursor:pointer;}
  .hero-btn:hover{background:var(--light-blue);}
  .badge{display:inline-block;font-size:11.5px;font-weight:700;padding:3px 10px;border-radius:999px;white-space:nowrap;}
  .b-wait{background:#fff4d6;color:#7a5a00;} .b-ret{background:#ffe5d6;color:#8a3b00;} .b-ok{background:#dff4e8;color:#145c37;}
  .b-no{background:#fdecea;color:#8a1c14;} .b-draft{background:var(--light-blue);color:var(--dark-blue);} .b-hid{background:#e8e8ee;color:#444;}
  .adm-wrap{max-width:860px;margin:0 auto;padding:22px 16px 34px;}
  .adm-top{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:14px;}
  .adm-top .home-h{margin:0;}
  .adm-btns{display:flex;gap:10px;}
  .adm-btns .send-btn{padding:10px 22px;font-size:14px;flex:none;}
  .adm-tabs{margin:6px 0 16px;justify-content:flex-start;}
  .adm-card{background:var(--white);border:1.5px solid var(--light-blue);border-radius:14px;padding:16px 18px;margin-bottom:16px;font-size:14px;line-height:1.55;}
  .adm-row{background:var(--white);border:1.5px solid var(--light-blue);border-radius:14px;padding:14px 16px;margin-bottom:12px;display:grid;grid-template-columns:1fr auto;gap:6px 12px;align-items:start;}
  .adm-title{font-weight:700;font-size:15.5px;line-height:1.35;}
  .adm-meta{font-size:12.5px;opacity:.75;line-height:1.5;margin-top:2px;}
  .adm-acts{grid-column:1/-1;display:flex;gap:8px;flex-wrap:wrap;margin-top:6px;}
  .adm-btn{background:var(--white);border:1.5px solid var(--dark-blue);color:var(--dark-blue);border-radius:999px;padding:6px 15px;font-size:12.5px;font-weight:700;cursor:pointer;}
  .adm-btn:hover{border-color:var(--blue);color:var(--blue);}
  .adm-btn.is-danger{border-color:#b3261e;color:#b3261e;}
  .adm-btn:disabled{opacity:.5;cursor:default;}
  .rv-head{display:flex;gap:12px;align-items:center;flex-wrap:wrap;margin-bottom:12px;}
  .rv-row{display:grid;grid-template-columns:130px 1fr;gap:10px;padding:7px 0;border-bottom:1px solid var(--light-blue);font-size:14px;line-height:1.5;}
  .rv-k{font-weight:700;} .rv-v{word-break:break-word;} .rv-empty{opacity:.5;}
  .sa-toast{position:fixed;left:50%;bottom:26px;transform:translate(-50%,20px);background:var(--dark-blue);color:var(--white);padding:12px 20px;border-radius:12px;font-size:14px;opacity:0;transition:all .25s ease;z-index:50;max-width:90%;text-align:center;}
  .sa-toast.is-in{opacity:1;transform:translate(-50%,0);}
  .ms-card{background:var(--white);border:1.5px solid var(--light-blue);border-radius:14px;padding:15px 18px;margin-bottom:12px;}
  `;
  const styleEl = document.createElement('style');
  styleEl.textContent = css;
  document.head.appendChild(styleEl);

  /* --------------------------------------------------------------- helpers */
  function todayIso() {
    const d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }
  function fmtTime(ms) {
    return ms ? new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : '';
  }
  function slugify(s) {
    return String(s || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/['’]/g, '')
      .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80).replace(/-+$/, '');
  }
  function validSlug(s) { return /^[a-z0-9]+(-[a-z0-9]+)*$/.test(s) && s.length <= 80 && RESERVED.indexOf(s) < 0; }
  function linesOf(text) { return String(text || '').split(/\r?\n/).map(function (x) { return x.trim(); }).filter(Boolean); }
  function bytesToB64(bytes) {
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  }
  function chunkB64(b64) {
    const out = [];
    for (let i = 0; i < b64.length; i += CHUNK) out.push(b64.slice(i, i + CHUNK));
    return out;
  }
  function toast(msg) {
    const t = document.createElement('div');
    t.className = 'sa-toast';
    t.textContent = msg;
    document.body.appendChild(t);
    setTimeout(function () { t.classList.add('is-in'); }, 10);
    setTimeout(function () { t.classList.remove('is-in'); setTimeout(function () { t.remove(); }, 300); }, 4200);
  }
  function friendly(err) {
    if (err && err.code === 'permission-denied') return 'Permission denied. Make sure you are signed in with the right Google account.';
    if (err && err.code === 'unavailable') return 'Could not reach the server. Check your connection and try again.';
    return (err && err.message) || String(err);
  }
  function summary(w) {
    return { id: w.id, n: w.n || 0, section: w.section, title: w.title, date: w.date, teaser: w.teaser, author: w.author, field: w.field || '', instagram: w.instagram || '', level: w.level || '' };
  }

  /* -------------------------------------------------------- full-page sheet */
  const sheet = document.createElement('div');
  sheet.id = 'sheet-view';
  sheet.hidden = true;
  sheet.innerHTML = '<div class="detail-top"><button class="back-btn back-btn--flat" id="sheet-back" aria-label="Go back">&lt;</button><div class="detail-title" id="sheet-title"></div></div><div class="detail-body wf-body" id="sheet-body"></div>';
  document.body.insertBefore(sheet, $('.footer'));
  const sheetTitle = $('#sheet-title'), sheetBody = $('#sheet-body');
  let stack = [];

  function showOnly(el) {
    [SA.views.app, SA.views.detail, SA.views.policy, SA.views.guide, sheet].forEach(function (v) { v.hidden = v !== el; });
    window.scrollTo(0, 0);
  }
  async function renderTop() {
    const top = stack[stack.length - 1];
    sheetTitle.textContent = top.title;
    sheetBody.innerHTML = '<div class="pdf-status">Loading…</div>';
    showOnly(sheet);
    try { await top.build(sheetBody); }
    catch (err) { console.error(err); sheetBody.innerHTML = '<div class="wf-error">' + esc(friendly(err)) + '</div>'; }
  }
  async function pushSheet(title, build) { stack.push({ title: title, build: build }); await renderTop(); }
  function popSheet() { stack.pop(); if (stack.length) renderTop(); else closeSheet(); }
  function closeSheet() {
    stack = [];
    showOnly(SA.views.app);
    if (SA.getTab() === 'admin') SA.renderAdmin();
  }
  // After saving or publishing, land on the Admin tab so the result is visible.
  function finishToAdmin() { stack = []; showOnly(SA.views.app); SA.goTab('admin'); }
  $('#sheet-back').addEventListener('click', popSheet);

  // The footer's policy link opens the policy page; bring the sheet (and any
  // half-filled form) back when the visitor presses back from it.
  let sheetWasOpen = false;
  document.addEventListener('click', function (e) {
    if (e.target.closest('.policy-link') && !sheet.hidden) { sheetWasOpen = true; sheet.hidden = true; }
  }, true);
  $('#policy-back-btn').addEventListener('click', function () {
    if (sheetWasOpen) { sheetWasOpen = false; showOnly(sheet); }
  });

  /* ------------------------------------------------------------------ auth */
  let user = null, admin = false;
  const adminTab = $('.tab[data-tab="admin"]');
  const heroTitle = $('#share-hero-title'), newPostBtn = $('#new-post-btn'), authLine = $('#auth-line');

  function isAdminUser(u) { return !!u && u.emailVerified === true && String(u.email || '').toLowerCase() === ADMIN_EMAIL; }

  function renderAuthUi() {
    admin = isAdminUser(user);
    adminTab.hidden = !admin;
    heroTitle.hidden = admin;
    newPostBtn.hidden = !admin;
    authLine.innerHTML = user
      ? 'Signed in as <strong>' + esc(user.email) + '</strong> &middot; <a href="#" class="inline-link" id="signout-link">Sign out</a>'
      : 'You will be asked to sign in with Google when you submit. <a href="#" class="inline-link" id="signin-link">Sign in now</a>';
    if (!admin && SA.getTab() === 'admin') SA.goTab('home');
  }
  auth.onAuthStateChanged(function (u) { user = u; renderAuthUi(); });

  async function ensureSignedIn() {
    if (auth.currentUser) return auth.currentUser;
    try { await auth.signInWithPopup(new firebase.auth.GoogleAuthProvider()); }
    catch (err) {
      if (err && (err.code === 'auth/popup-closed-by-user' || err.code === 'auth/cancelled-popup-request')) return null;
      alert('Could not sign in here. If you opened this page from WhatsApp or another app, open it in your regular browser (menu, then Open in browser) and try again.');
      return null;
    }
    return auth.currentUser;
  }
  authLine.addEventListener('click', function (e) {
    if (e.target.id === 'signout-link') { e.preventDefault(); auth.signOut(); }
    if (e.target.id === 'signin-link') { e.preventDefault(); ensureSignedIn(); }
  });
  $('#submit-work-btn').addEventListener('click', async function () {
    const u = await ensureSignedIn();
    if (u) pushSheet('Submit your work', function (b) { return buildForm(b, { mode: 'author-new' }); });
  });
  $('#my-subs-btn').addEventListener('click', async function () {
    const u = await ensureSignedIn();
    if (u) pushSheet('My submissions', buildMySubs);
  });
  newPostBtn.addEventListener('click', function () {
    pushSheet('New post', function (b) { return buildForm(b, { mode: 'admin-new' }); });
  });

  /* ----------------------------------------------------- file reading/parsing */
  async function parsePdfHeader(bytes) {
    if (!window.pdfjsLib) throw new Error('The PDF reader did not load. Refresh the page and try again.');
    const doc = await pdfjsLib.getDocument({ data: bytes.slice() }).promise;
    const page = await doc.getPage(1);
    const tc = await page.getTextContent();
    const res = parseHeaderRows(itemsToRows(tc.items));
    res.pages = doc.numPages;
    return res;
  }

  /* ------------------------------------------------------------------ form */
  function dropdownHtml(id, placeholder, options, current, otherLabel, maxLen) {
    const known = options.find(function (o) { return o[0].toLowerCase() === String(current || '').toLowerCase(); });
    const sel = known ? known[0] : (current ? '__other' : '');
    const custom = (!known && current) ? current : '';
    return '<select class="wf-select" id="' + id + '"><option value="">' + placeholder + '</option>' +
      options.map(function (o) { return '<option value="' + esc(o[0]) + '"' + (o[0] === sel ? ' selected' : '') + '>' + esc(o[1]) + '</option>'; }).join('') +
      '<option value="__other"' + (sel === '__other' ? ' selected' : '') + '>' + otherLabel + '</option></select>' +
      '<input class="wf-input wf-other" id="' + id + '-other" type="text" maxlength="' + maxLen + '" placeholder="Type it here" value="' + esc(custom) + '"' + (sel === '__other' ? '' : ' hidden') + '>';
  }

  function initialValues(mode, rec) {
    const v = { section: '', title: '', teaser: '', field: '', level: '', author: '', instagram: '', refs: '', reviewerName: '', reviewerField: '', reviewerEmail: '', age: '', country: '', background: '', id: '', date: todayIso() };
    if (!rec) return v;
    if (mode === 'admin-work') {
      v.section = rec.section || ''; v.title = rec.title || ''; v.teaser = rec.teaser || ''; v.field = rec.field || ''; v.level = rec.level || '';
      v.author = rec.author || ''; v.instagram = rec.instagram || ''; v.refs = (rec.refs || []).join('\n');
      v.reviewerName = (rec.reviewer && rec.reviewer.name) || ''; v.reviewerField = (rec.reviewer && rec.reviewer.field) || '';
      v.id = rec.id; v.date = rec.date || todayIso();
    } else {
      ['section', 'title', 'teaser', 'field', 'level', 'author', 'instagram', 'refs', 'reviewerName', 'reviewerField', 'reviewerEmail', 'age', 'country', 'background'].forEach(function (k) { v[k] = rec[k] || ''; });
      v.id = slugify(rec.title);
    }
    return v;
  }

  function currentFileText(mode, rec) {
    if (!rec) return '';
    if (mode === 'admin-work') {
      if (rec.pdf) return 'Current PDF: <code>' + esc(rec.pdf) + '</code> (stored in your repository). Drop a new PDF to replace it.';
      if (rec.pdfChunks) return 'Current PDF: ' + esc(rec.pdfName || 'uploaded file') + '. Drop a new PDF to replace it.';
      return 'No PDF attached yet.';
    }
    const bits = [];
    if (rec.pdfChunks) bits.push('PDF ' + esc(rec.pdfName));
    if (rec.texChunks) bits.push('LaTeX ' + esc(rec.texName));
    return bits.length ? 'Current file: ' + bits.join(' and ') + '. Drop a new file to replace it.' : 'No file yet.';
  }

  async function buildForm(body, ctx) {
    const m = ctx.mode, rec = ctx.rec || null;
    const isAuthor = m === 'author-new' || m === 'author-resubmit';
    const isAdminMode = !isAuthor;
    const priv = isAuthor || m === 'admin-sub';       // fields that stay private
    const acceptTex = m !== 'admin-new' && m !== 'admin-work';
    const v = initialValues(m, rec);
    const state = { section: v.section, pdf: null, tex: null, detected: null };
    let idTouched = !!rec && m === 'admin-work' && !/^draft-/.test(rec.id);
    const idLocked = m === 'admin-work' && rec.status !== 'draft';

    const intro = {
      'author-new': 'Upload your work as a PDF or a LaTeX (.tex) file. Its first lines must be the template header (Daily Science Anecdote or Article, Topic, the author name and the date), because we read the type, title, author and date from it. The templates are recommended but you do not have to use them.',
      'author-resubmit': 'We sent this back with a note' + (rec && rec.note ? ': <strong>' + esc(rec.note) + '</strong>' : '.') + ' Fix what was asked, replace the file if needed, and resubmit.',
      'admin-new': 'Write a new post. Save it as a draft any time and continue later, or publish it.',
      'admin-work': 'Editing <strong>' + esc(rec && rec.title) + '</strong> &middot; status: ' + esc(rec ? (STATUS[rec.status] || [rec.status])[0] : '') + '.',
      'admin-sub': 'Editing a submission from <strong>' + esc(rec && rec.email) + '</strong>. Fields marked private are never published.'
    }[m];

    body.innerHTML =
      '<p class="wf-intro">' + intro + '</p>' +
      '<div class="wf-row"><div class="wf-label">Type</div><div class="wf-seg" id="wf-section"><button type="button" data-v="anecdote">Anecdote</button><button type="button" data-v="article">Article</button></div></div>' +
      '<div class="wf-row"><div class="wf-label">' + (acceptTex ? 'Your file (PDF or LaTeX .tex)' : 'PDF') + '</div>' +
        '<div class="wf-drop" id="wf-drop" tabindex="0" role="button"><strong>Drop your ' + (acceptTex ? 'PDF or .tex file' : 'PDF') + ' here</strong><span>or click to choose a file</span></div>' +
        '<input type="file" id="wf-file" accept=".pdf,application/pdf' + (acceptTex ? ',.tex' : '') + '" hidden>' +
        '<div class="wf-filestatus" id="wf-filestatus">' + currentFileText(m, rec) + '</div></div>' +
      '<div class="wf-row"><div class="wf-label">Title</div><input class="wf-input" id="wf-title" maxlength="200" value="' + esc(v.title) + '"></div>' +
      (isAdminMode
        ? '<div class="wf-two"><div class="wf-row"><div class="wf-label">ID (used in the link)</div><input class="wf-input" id="wf-id" maxlength="80" placeholder="the-unique-title" value="' + esc(v.id) + '"' + (idLocked ? ' disabled' : '') + '>' +
          '<span class="wf-hint">' + (idLocked ? 'Fixed once published, so links and likes keep working.' : 'Lowercase letters, numbers and dashes. Becomes scienceanecdotes.github.io/<b>id</b>') + '</span></div>' +
          '<div class="wf-row"><div class="wf-label">Release date</div><input class="wf-input" id="wf-date" type="date" value="' + esc(v.date) + '"></div></div>'
        : '') +
      '<div class="wf-row"><div class="wf-label">Short description</div><textarea class="wf-text" id="wf-teaser" maxlength="1000" placeholder="One or two sentences">' + esc(v.teaser) + '</textarea></div>' +
      '<div class="wf-two"><div class="wf-row"><div class="wf-label">Field</div>' + dropdownHtml('wf-field', 'Choose a field…', FIELD_OPTIONS, v.field, 'Other…', 60) + '</div>' +
      '<div class="wf-row"><div class="wf-label">Background needed before reading</div>' + dropdownHtml('wf-level', 'Choose a level…', LEVEL_OPTIONS, v.level, 'Custom…', 300) + '</div></div>' +
      '<div class="wf-two"><div class="wf-row"><div class="wf-label">Author name</div><input class="wf-input" id="wf-author" maxlength="120" value="' + esc(v.author) + '"></div>' +
      '<div class="wf-row"><div class="wf-label">Instagram username (optional)</div><input class="wf-input" id="wf-insta" maxlength="80" placeholder="without the @" value="' + esc(v.instagram) + '"></div></div>' +
      '<div class="wf-row"><div class="wf-label">References</div><textarea class="wf-text" id="wf-refs" maxlength="8000" placeholder="One reference per line">' + esc(v.refs) + '</textarea><span class="wf-hint">Each line becomes its own bullet on the page.</span></div>' +
      '<div class="wf-two"><div class="wf-row"><div class="wf-label">Reviewer name (optional)</div><input class="wf-input" id="wf-rname" maxlength="120" value="' + esc(v.reviewerName) + '"></div>' +
      '<div class="wf-row"><div class="wf-label">Reviewer specialty</div><input class="wf-input" id="wf-rfield" maxlength="120" placeholder="e.g. Math and Engineering" value="' + esc(v.reviewerField) + '"></div></div>' +
      (priv
        ? '<div class="wf-private"><div class="wf-private-h">Private: never shown on the website</div>' +
          '<div class="wf-row"><div class="wf-label">Reviewer email</div><input class="wf-input" id="wf-remail" type="email" maxlength="200" value="' + esc(v.reviewerEmail) + '"></div>' +
          '<div class="wf-two"><div class="wf-row"><div class="wf-label">Author age</div><input class="wf-input" id="wf-age" inputmode="numeric" maxlength="3" value="' + esc(v.age) + '"></div>' +
          '<div class="wf-row"><div class="wf-label">Country</div><input class="wf-input" id="wf-country" maxlength="80" value="' + esc(v.country) + '"></div></div>' +
          '<div class="wf-row"><div class="wf-label">About the author (short: student, self-taught, field of study)</div><textarea class="wf-text" id="wf-bg" maxlength="600">' + esc(v.background) + '</textarea></div></div>'
        : '') +
      (isAuthor ? '<label class="wf-check"><input type="checkbox" id="wf-terms"><span>I accept the <a href="#" class="policy-link inline-link">Terms of Use &amp; Privacy Policy</a>.</span></label>' : '') +
      '<div class="wf-error" id="wf-error" hidden></div>' +
      '<div class="wf-actions" id="wf-actions"></div>';

    // ---- small DOM helpers
    const el = function (id) { return body.querySelector('#' + id); };
    const val = function (id) { const e = el(id); return e ? e.value.trim() : ''; };
    const pick = function (selId) { const s = val(selId); return s === '__other' ? val(selId + '-other') : s; };

    // ---- type buttons
    const seg = el('wf-section');
    function paintSection() { seg.querySelectorAll('button').forEach(function (b) { const on = b.dataset.v === state.section; b.classList.toggle('is-active', on); b.setAttribute('aria-pressed', on ? 'true' : 'false'); }); }
    seg.addEventListener('click', function (e) { const b = e.target.closest('button'); if (!b) return; state.section = b.dataset.v; paintSection(); });
    paintSection();

    // ---- "other" boxes
    ['wf-field', 'wf-level'].forEach(function (id) {
      el(id).addEventListener('change', function () { el(id + '-other').hidden = el(id).value !== '__other'; });
    });

    // ---- id follows the title until the owner types their own
    if (isAdminMode && !idLocked) {
      el('wf-title').addEventListener('input', function () { if (!idTouched) el('wf-id').value = slugify(el('wf-title').value); });
      el('wf-id').addEventListener('input', function () { idTouched = true; });
      el('wf-id').addEventListener('blur', function () { el('wf-id').value = slugify(el('wf-id').value); });
    }

    // ---- file drop zone
    const drop = el('wf-drop'), fileInput = el('wf-file'), status = el('wf-filestatus');
    function setStatus(html, cls) { status.className = 'wf-filestatus ' + (cls || ''); status.innerHTML = html; }
    drop.addEventListener('click', function () { fileInput.click(); });
    drop.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); } });
    drop.addEventListener('dragover', function (e) { e.preventDefault(); drop.classList.add('is-over'); });
    drop.addEventListener('dragleave', function () { drop.classList.remove('is-over'); });
    drop.addEventListener('drop', function (e) {
      e.preventDefault(); drop.classList.remove('is-over');
      const files = e.dataTransfer && e.dataTransfer.files;
      if (!files || !files.length) return;
      if (files.length > 1) { setStatus('Please drop one file only.', 'wf-bad'); return; }
      handleFile(files[0]);
    });
    fileInput.addEventListener('change', function () { if (fileInput.files[0]) handleFile(fileInput.files[0]); fileInput.value = ''; });

    function autofill(p, overwrite) {
      const set = function (id, value) { const e = el(id); if (e && (overwrite || !e.value.trim())) e.value = value; };
      set('wf-title', p.title); set('wf-author', p.author);
      if (overwrite || !state.section) { state.section = p.section; paintSection(); }
      if (isAdminMode && !idLocked && !idTouched) el('wf-id').value = slugify(el('wf-title').value);
    }

    async function handleFile(file) {
      const name = file.name || 'file';
      const ext = (name.split('.').pop() || '').toLowerCase();
      if (ext !== 'pdf' && !(ext === 'tex' && acceptTex)) { setStatus(acceptTex ? 'Only a PDF or a LaTeX (.tex) file can be uploaded.' : 'Only a PDF can be uploaded here.', 'wf-bad'); return; }
      if (ext === 'pdf' && file.size > MAX_PDF) { setStatus('This PDF is larger than 3 MB. Please compress it and try again.', 'wf-bad'); return; }
      if (ext === 'tex' && file.size > MAX_TEX) { setStatus('This .tex file is larger than 600 KB. If it includes images, please upload the PDF instead.', 'wf-bad'); return; }
      setStatus('Reading ' + esc(name) + '…');
      let bytes;
      try { bytes = new Uint8Array(await file.arrayBuffer()); } catch (_) { setStatus('Could not read that file.', 'wf-bad'); return; }

      let parsed = null, error = '';
      try {
        if (ext === 'pdf') {
          if (String.fromCharCode.apply(null, bytes.subarray(0, 4)) !== '%PDF') throw new Error('This file is not a valid PDF.');
          parsed = await parsePdfHeader(bytes);
        } else {
          parsed = parseTexHeader(new TextDecoder('utf-8').decode(bytes));
        }
        if (parsed.error) { error = parsed.error; parsed = null; }
      } catch (err) { error = (err && err.message) || 'Could not read that file.'; }

      if (error && isAuthor) {
        setStatus('This file cannot be used yet: ' + esc(error) + ' Please start your file from the template header (see the guidelines), then upload it again.', 'wf-bad');
        return;
      }
      state[ext === 'pdf' ? 'pdf' : 'tex'] = { name: name, bytes: bytes };
      if (parsed) {
        state.detected = parsed;
        autofill(parsed, m === 'author-new' || m === 'admin-new');
        setStatus('&#10003; ' + esc(name) + ' accepted. Detected: <strong>' + esc(parsed.section) + '</strong> &middot; &ldquo;' + esc(parsed.title) + '&rdquo; &middot; by ' + esc(parsed.author) + ' &middot; ' + esc(parsed.dateText) +
          (parsed.pages ? ' &middot; ' + parsed.pages + ' page' + (parsed.pages > 1 ? 's' : '') : ''), 'wf-ok');
      } else {
        setStatus('&#10003; ' + esc(name) + ' attached. ' + (error ? '(Header not recognised: ' + esc(error) + ' You can still use it.)' : ''), 'wf-ok');
      }
    }

    // ---- read + validate
    function read() {
      return {
        section: state.section, title: val('wf-title'), teaser: val('wf-teaser'), field: pick('wf-field'), level: pick('wf-level'),
        author: val('wf-author'),
        instagram: val('wf-insta').replace(/^https?:\/\/(www\.)?instagram\.com\//i, '').replace(/^@+/, '').replace(/[\/?].*$/, ''),
        refs: linesOf(el('wf-refs').value).join('\n'),
        reviewerName: val('wf-rname'), reviewerField: val('wf-rfield'), reviewerEmail: val('wf-remail'),
        age: val('wf-age'), country: val('wf-country'), background: val('wf-bg'),
        id: val('wf-id'), date: val('wf-date')
      };
    }
    function hasPdfForPublish() {
      if (state.pdf) return true;
      if (!rec) return false;
      return !!(rec.pdf || rec.pdfChunks > 0);
    }
    function validate(action, vv) {
      const e = [];
      const strict = isAuthor || action === 'publish' || (action === 'save' && rec && rec.status === 'published');
      if (!vv.title) e.push('Title is required.');
      [[vv.title, 200, 'Title'], [vv.teaser, 1000, 'Short description'], [vv.author, 120, 'Author name'], [vv.refs, 8000, 'References'],
        [vv.background, 600, 'About the author'], [vv.country, 80, 'Country'], [vv.instagram, 80, 'Instagram'], [vv.level, 300, 'Background level'], [vv.field, 60, 'Field']
      ].forEach(function (c) { if (c[0].length > c[1]) e.push(c[2] + ' is too long (maximum ' + c[1] + ' characters).'); });
      if (strict) {
        if (!vv.section) e.push('Pick a type: Anecdote or Article.');
        if (!vv.teaser) e.push('Short description is required.');
        if (!vv.author) e.push('Author name is required.');
        if (!vv.field) e.push('Choose a field (or type your own under Other).');
        if (!vv.level) e.push('Choose the background level (or type your own under Custom).');
      }
      if (isAuthor) {
        if (!vv.refs) e.push('Add at least one reference.');
        if (!/^\d{1,3}$/.test(vv.age)) e.push('Age should be a number.');
        if (!vv.country) e.push('Country is required.');
        if (!vv.background) e.push('Write a short line about the author.');
        if (!el('wf-terms').checked) e.push('Please accept the Terms of Use & Privacy Policy.');
        const any = vv.reviewerName || vv.reviewerField || vv.reviewerEmail;
        if (any && !(vv.reviewerName && vv.reviewerField && vv.reviewerEmail)) e.push('Fill in the reviewer name, specialty and email, or leave all three empty.');
        if (vv.reviewerEmail && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(vv.reviewerEmail)) e.push('The reviewer email does not look right.');
        const hasFile = state.pdf || state.tex || (rec && (rec.pdfChunks > 0 || rec.texChunks > 0));
        if (!hasFile) e.push('Upload your PDF or LaTeX file.');
        if (state.detected && vv.section && state.detected.section !== vv.section) e.push('You picked ' + vv.section + ' but the file header says ' + state.detected.section + '. Change one of them.');
      } else if (vv.reviewerName && !vv.reviewerField) {
        e.push('Add the reviewer specialty (it is shown next to the reviewer name).');
      }
      if (isAdminMode) {
        if (vv.id && !validSlug(vv.id)) e.push('The ID can only use lowercase letters, numbers and dashes, and cannot be a reserved word.');
        if (action === 'publish') {
          if (!vv.id) e.push('The ID is required to publish.');
          if (!/^\d{4}-\d{2}-\d{2}$/.test(vv.date)) e.push('Pick a release date.');
          if (!hasPdfForPublish()) e.push(m === 'admin-sub' ? 'Attach the compiled PDF in the box above before publishing (download the .tex from the review page, compile it, then drop the PDF here).' : 'Attach a PDF before publishing.');
        }
      }
      return e;
    }

    // ---- actions
    const errBox = el('wf-error');
    function showErrors(list) {
      errBox.hidden = !list.length;
      errBox.innerHTML = list.length === 1 ? esc(list[0]) : '<ul>' + list.map(function (x) { return '<li>' + esc(x) + '</li>'; }).join('') + '</ul>';
      if (list.length) errBox.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    const buttons = {
      'author-new': [['submit', 'Submit for review']],
      'author-resubmit': [['submit', 'Resubmit for review']],
      'admin-new': [['draft', 'Save draft'], ['publish', 'Publish']],
      'admin-sub': [['subsave', 'Save edits'], ['publish', 'Publish']]
    }[m] || (rec && rec.status === 'published' ? [['save', 'Save changes']] : rec && rec.status === 'draft' ? [['draft', 'Save draft'], ['publish', 'Publish']] : [['save', 'Save'], ['publish', 'Publish']]);
    const actions = el('wf-actions');
    buttons.forEach(function (b, i) {
      const btn = document.createElement('button');
      btn.type = 'button'; btn.className = 'send-btn' + (i > 0 && b[0] !== 'publish' ? ' is-ghost' : (b[0] === 'draft' || b[0] === 'subsave' ? ' is-ghost' : ''));
      btn.dataset.action = b[0]; btn.textContent = b[1];
      actions.appendChild(btn);
    });
    const allBtns = function () { return actions.querySelectorAll('button'); };
    function busy(on) { allBtns().forEach(function (b) { b.disabled = on; }); }

    actions.addEventListener('click', async function (e) {
      const b = e.target.closest('button'); if (!b) return;
      const action = b.dataset.action;
      const vv = read();
      const errs = validate(action, vv);
      showErrors(errs);
      if (errs.length) return;
      busy(true);
      try { await perform(action, vv); }
      catch (err) { console.error(err); showErrors([friendly(err)]); busy(false); }
    });

    async function perform(action, vv) {
      if (isAuthor) {
        await authorSubmit(rec, vv, state);
        toast(m === 'author-new' ? 'Submitted. We read submissions at least once a day.' : 'Resubmitted. Thank you!');
        stack = [];
        await pushSheet('My submissions', buildMySubs);
        return;
      }
      if (m === 'admin-sub') {
        await adminSubSave(rec, vv, state);
        adminDirty = true;
        if (action === 'subsave') { toast('Saved.'); popSheet(); return; }
        const subRef = db.collection('submissions').doc(rec.id);
        const fresh = (await subRef.get()).data();
        const parts = await SA.readChunkStrings(subRef.collection('files'), 'pdf', fresh.pdfVer, fresh.pdfChunks);
        await checkIdFree(vv.id, null);
        await saveWork({ id: vv.id, v: vv, rec: null, status: 'published', newPdf: { name: fresh.pdfName, size: fresh.pdfSize, parts: parts }, submissionId: rec.id });
        await SA.reloadCatalog();
        toast('Published as #' + (lastPublishedN || '') + '.');
        finishToAdmin();
        return;
      }
      // admin-new / admin-work
      const status = action === 'publish' ? 'published' : (rec ? rec.status : 'draft');
      const id = vv.id || slugify(vv.title) || ('draft-' + Date.now().toString(36));
      await checkIdFree(id, rec);
      const newPdf = state.pdf ? { name: state.pdf.name, size: state.pdf.bytes.length, parts: chunkB64(bytesToB64(state.pdf.bytes)) } : null;
      await saveWork({ id: id, v: vv, rec: rec, status: status, newPdf: newPdf });
      adminDirty = true;
      await SA.reloadCatalog();
      toast(action === 'publish' ? 'Published.' : (action === 'draft' ? 'Draft saved.' : 'Saved.'));
      finishToAdmin();
    }
  }

  /* ------------------------------------------- author: submit / resubmit */
  function fileMeta(batch, ref, role, prev, nf, meta) {
    const ver0 = prev ? (prev[role + 'Ver'] || 0) : 0;
    if (nf) {
      const ver = ver0 + 1;
      if (ver > 9) throw new Error('This file has been replaced too many times. Please contact us.');
      const parts = chunkB64(bytesToB64(nf.bytes));
      parts.forEach(function (p, k) { batch.set(ref.collection('files').doc(role + '_' + ver + '_' + k), { data: p }); });
      meta[role + 'Name'] = nf.name.slice(-150); meta[role + 'Size'] = nf.bytes.length; meta[role + 'Chunks'] = parts.length; meta[role + 'Ver'] = ver;
    } else if (prev) {
      meta[role + 'Name'] = prev[role + 'Name'] || ''; meta[role + 'Size'] = prev[role + 'Size'] || 0; meta[role + 'Chunks'] = prev[role + 'Chunks'] || 0; meta[role + 'Ver'] = ver0;
    } else {
      meta[role + 'Name'] = ''; meta[role + 'Size'] = 0; meta[role + 'Chunks'] = 0; meta[role + 'Ver'] = 0;
    }
  }
  function submissionFields(v) {
    return { section: v.section, title: v.title, teaser: v.teaser, author: v.author, age: v.age, country: v.country, field: v.field, instagram: v.instagram,
      level: v.level, refs: v.refs, reviewerName: v.reviewerName, reviewerField: v.reviewerField, reviewerEmail: v.reviewerEmail, background: v.background };
  }

  async function authorSubmit(prev, v, state) {
    const u = auth.currentUser;
    if (!u) throw new Error('Please sign in again.');
    let subId;
    if (prev) subId = prev.id;
    else {
      const snap = await db.collection('submissions').where('uid', '==', u.uid).get();
      const used = {};
      snap.docs.forEach(function (d) { used[d.id] = true; });
      for (let s = 1; s <= MAX_SLOTS; s++) { if (!used[u.uid + '_' + s]) { subId = u.uid + '_' + s; break; } }
      if (!subId) throw new Error('You have reached the limit of ' + MAX_SLOTS + ' submissions. Please contact us.');
    }
    const ref = db.collection('submissions').doc(subId);
    const batch = db.batch();
    const meta = {};
    fileMeta(batch, ref, 'pdf', prev, state.pdf, meta);
    fileMeta(batch, ref, 'tex', prev, state.tex, meta);
    const fields = Object.assign(submissionFields(v), meta, {
      docDate: state.detected ? state.detected.dateIso : ((prev && prev.docDate) || ''),
      status: 'pending', updatedAt: Date.now()
    });
    if (prev) batch.update(ref, fields);
    else batch.set(ref, Object.assign({ uid: u.uid, email: u.email, createdAt: Date.now() }, fields));
    await batch.commit();
  }

  async function adminSubSave(sub, v, state) {
    const ref = db.collection('submissions').doc(sub.id);
    const batch = db.batch();
    const meta = {};
    fileMeta(batch, ref, 'pdf', sub, state.pdf, meta);
    fileMeta(batch, ref, 'tex', sub, state.tex, meta);
    batch.update(ref, Object.assign(submissionFields(v), meta, { updatedAt: Date.now() }));
    await batch.commit();
  }

  /* ------------------------------------------------ author: my submissions */
  async function buildMySubs(body) {
    const u = auth.currentUser;
    if (!u) throw new Error('Please sign in first.');
    const snap = await db.collection('submissions').where('uid', '==', u.uid).get();
    const list = snap.docs.map(function (d) { return Object.assign({}, d.data(), { id: d.id }); }).sort(function (a, b) { return (b.createdAt || 0) - (a.createdAt || 0); });
    const card = function (s) {
      const st = STATUS[s.status] || [s.status, ''];
      return '<div class="ms-card"><div class="adm-title">' + esc(s.title) + '</div>' +
        '<div class="adm-meta">' + SA.typeLabel(s.section) + ' &middot; sent ' + fmtTime(s.createdAt) + '</div>' +
        '<p style="margin:10px 0 0"><span class="badge ' + st[1] + '">' + st[0] + '</span></p>' +
        ((s.status === 'returned' || s.status === 'rejected') && s.note ? '<div class="d-notice">' + esc(s.note) + '</div>' : '') +
        (s.status === 'returned' ? '<div class="wf-actions"><button class="send-btn" data-act="edit" data-id="' + esc(s.id) + '">Edit and resubmit</button></div>' : '') +
        (s.status === 'published' && s.workId ? '<div class="wf-actions"><button class="send-btn is-ghost" data-act="view" data-work="' + esc(s.workId) + '">View it on the site</button></div>' : '') +
        '</div>';
    };
    body.innerHTML = '<p class="fine-print">Signed in as ' + esc(u.email) + '.</p>' +
      (list.length ? list.map(card).join('') : '<p class="empty-state">You have not submitted anything yet.</p>') +
      '<div class="wf-actions"><button class="send-btn" data-act="new">Submit new work</button></div>';
    body.onclick = function (e) {
      const b = e.target.closest('[data-act]'); if (!b) return;
      if (b.dataset.act === 'new') pushSheet('Submit your work', function (x) { return buildForm(x, { mode: 'author-new' }); });
      if (b.dataset.act === 'edit') {
        const s = list.find(function (x) { return x.id === b.dataset.id; });
        pushSheet('Edit and resubmit', function (x) { return buildForm(x, { mode: 'author-resubmit', rec: s }); });
      }
      if (b.dataset.act === 'view') { closeSheet(); SA.openWork(b.dataset.work); }
    };
  }

  /* ---------------------------------------------- admin: data and publishing */
  let adminData = null, adminDirty = true, adminTabKey = 'review', lastPublishedN = 0;

  async function loadAdminData(force) {
    if (adminData && !force && !adminDirty) return adminData;
    const res = await Promise.all([
      db.collection('works').get(),
      db.collection('submissions').get(),
      db.collection('catalog').doc('public').get({ source: 'server' })
    ]);
    adminData = {
      works: res[0].docs.map(function (d) { return Object.assign({}, d.data(), { id: d.id }); }),
      subs: res[1].docs.map(function (d) { return Object.assign({}, d.data(), { id: d.id }); }),
      cat: res[2].exists ? res[2].data() : null
    };
    adminDirty = false;
    return adminData;
  }

  async function checkIdFree(id, rec) {
    if (rec && rec.id === id) return;
    if (!validSlug(id)) throw new Error('"' + id + '" is not a valid ID.');
    const s = await db.collection('works').doc(id).get();
    if (s.exists) throw new Error('The ID "' + id + '" is already used by another post. Choose a different one.');
  }

  // One function creates, edits, publishes, hides and renames posts, so the
  // post, its PDF pieces and the public catalog always change together.
  async function saveWork(o) {
    const id = o.id, rec = o.rec, v = o.v, status = o.status, pub = status === 'published';
    const catRef = db.collection('catalog').doc('public');
    const catSnap = await catRef.get({ source: 'server' });
    const cat = catSnap.exists ? catSnap.data() : { items: [], nextN: 1 };
    cat.items = cat.items || [];
    const batch = db.batch();
    const workRef = db.collection('works').doc(id);
    const renamed = !!rec && rec.id !== id;
    if (renamed && rec.status !== 'draft') throw new Error('The ID of a published post cannot change.');

    let pdfMeta = rec ? { pdf: rec.pdf || '', pdfVer: rec.pdfVer || 0, pdfChunks: rec.pdfChunks || 0, pdfName: rec.pdfName || '', pdfSize: rec.pdfSize || 0 }
                      : { pdf: '', pdfVer: 0, pdfChunks: 0, pdfName: '', pdfSize: 0 };
    let parts = null;
    if (o.newPdf) parts = o.newPdf.parts;
    else if (renamed && pdfMeta.pdfChunks) parts = await SA.readChunkStrings(db.collection('works').doc(rec.id).collection('files'), 'pdf', pdfMeta.pdfVer, pdfMeta.pdfChunks);

    if (parts) {
      if (rec && !renamed) for (let k = 0; k < (rec.pdfChunks || 0); k++) batch.delete(workRef.collection('files').doc('pdf_' + rec.pdfVer + '_' + k));
      const ver = (rec && !renamed ? (rec.pdfVer || 0) : 0) + 1;
      parts.forEach(function (p, k) { batch.set(workRef.collection('files').doc('pdf_' + ver + '_' + k), { data: p, pub: pub }); });
      pdfMeta = { pdf: '', pdfVer: ver, pdfChunks: parts.length, pdfName: (o.newPdf && o.newPdf.name) || pdfMeta.pdfName, pdfSize: (o.newPdf && o.newPdf.size) || pdfMeta.pdfSize };
    } else if (rec && rec.pdfChunks && ((rec.status === 'published') !== pub)) {
      for (let k = 0; k < rec.pdfChunks; k++) batch.update(workRef.collection('files').doc('pdf_' + rec.pdfVer + '_' + k), { pub: pub });
    }
    if (renamed) {
      for (let k = 0; k < (rec.pdfChunks || 0); k++) batch.delete(db.collection('works').doc(rec.id).collection('files').doc('pdf_' + rec.pdfVer + '_' + k));
      batch.delete(db.collection('works').doc(rec.id));
    }

    let n = rec && rec.n ? rec.n : 0;
    if (pub && !n) {
      const maxN = cat.items.reduce(function (m, i) { return Math.max(m, i.n || 0); }, 0);
      n = Math.max(cat.nextN || 1, maxN + 1);
      cat.nextN = n + 1;
    }
    const now = Date.now();
    const doc = {
      id: id, n: n, status: status, section: v.section || '', title: v.title, date: v.date || '', teaser: v.teaser || '', author: v.author || '',
      field: v.field || '', instagram: v.instagram || '', level: v.level || '',
      refs: linesOf(v.refs), reviewer: v.reviewerName ? { name: v.reviewerName, field: v.reviewerField || '' } : null,
      pdf: pdfMeta.pdf, pdfVer: pdfMeta.pdfVer, pdfChunks: pdfMeta.pdfChunks, pdfName: pdfMeta.pdfName, pdfSize: pdfMeta.pdfSize,
      createdAt: (rec && rec.createdAt) || now, updatedAt: now,
      publishedAt: (rec && rec.publishedAt) || (pub ? now : 0)
    };
    batch.set(workRef, doc);

    cat.items = cat.items.filter(function (i) { return i.id !== id && !(renamed && i.id === rec.id); });
    if (pub) cat.items.push(summary(doc));
    if (JSON.stringify(cat.items).length > 900000) throw new Error('The catalog is almost full. Please contact the developer to split it.');
    batch.set(catRef, { items: cat.items, nextN: cat.nextN || (n + 1), updatedAt: now });
    if (o.submissionId && pub) batch.update(db.collection('submissions').doc(o.submissionId), { status: 'published', workId: id, updatedAt: now });
    await batch.commit();
    lastPublishedN = n;
    return doc;
  }

  function valuesFromWork(w) { return initialValues('admin-work', w); }
  async function changeStatus(w, status) { return saveWork({ id: w.id, v: valuesFromWork(w), rec: w, status: status, newPdf: null }); }

  async function deleteWork(w) {
    const catRef = db.collection('catalog').doc('public');
    const catSnap = await catRef.get({ source: 'server' });
    const cat = catSnap.exists ? catSnap.data() : { items: [], nextN: 1 };
    const files = await db.collection('works').doc(w.id).collection('files').get();
    const batch = db.batch();
    files.docs.forEach(function (d) { batch.delete(d.ref); });
    batch.delete(db.collection('works').doc(w.id));
    batch.set(catRef, { items: (cat.items || []).filter(function (i) { return i.id !== w.id; }), nextN: cat.nextN || 1, updatedAt: Date.now() });
    await batch.commit();
  }

  function publishErrors(w) {
    const e = [];
    if (!w.title) e.push('title'); if (!w.section) e.push('type'); if (!w.teaser) e.push('short description'); if (!w.author) e.push('author');
    if (!w.field) e.push('field'); if (!w.level) e.push('background level'); if (!w.date) e.push('release date');
    if (!validSlug(w.id)) e.push('a proper ID (this draft still has a temporary one: open Edit and set it)');
    if (!(w.pdf || w.pdfChunks > 0)) e.push('PDF');
    return e;
  }

  // One-time move of the posts that currently live in entries.json.
  async function importLegacy() {
    const res = await fetch('entries.json?v=' + Date.now());
    if (!res.ok) throw new Error('Could not read entries.json');
    const list = await res.json();
    const sorted = list.map(function (e, i) { return { e: e, i: i }; })
      .sort(function (a, b) { return a.e.date < b.e.date ? -1 : a.e.date > b.e.date ? 1 : a.i - b.i; })
      .map(function (x) { return x.e; });
    const now = Date.now(), batch = db.batch(), items = [];
    sorted.forEach(function (e, i) {
      const doc = {
        id: e.id, n: i + 1, status: 'published', section: e.section === 'article' ? 'article' : 'anecdote', title: e.title, date: e.date, teaser: e.teaser,
        author: e.author, field: e.field || '', instagram: e.instagram || '', level: e.level || '', refs: e.refs || [], reviewer: e.reviewer || null,
        pdf: e.pdf || '', pdfVer: 0, pdfChunks: 0, pdfName: '', pdfSize: 0, createdAt: now, updatedAt: now, publishedAt: now
      };
      batch.set(db.collection('works').doc(e.id), doc);
      items.push(summary(doc));
    });
    batch.set(db.collection('catalog').doc('public'), { items: items, nextN: sorted.length + 1, updatedAt: now });
    await batch.commit();
    return sorted.length;
  }

  /* ----------------------------------------------------------- admin panel */
  function rowHtml(kind, r) {
    const st = STATUS[r.status] || [r.status, ''];
    const bits = [r.section ? SA.typeLabel(r.section) : 'No type yet', r.author ? esc(r.author) : ''];
    let acts;
    if (kind === 'sub') {
      bits.push('sent ' + fmtTime(r.createdAt)); if (r.email) bits.push(esc(r.email));
      acts = '<button class="adm-btn" data-act="open-sub" data-id="' + esc(r.id) + '">Open</button>';
    } else {
      if (r.n) bits.unshift('#' + r.n);
      if (r.date) bits.push(SA.formatDate(r.date));
      acts = '<button class="adm-btn" data-act="preview" data-id="' + esc(r.id) + '">Preview</button>' +
        '<button class="adm-btn" data-act="edit" data-id="' + esc(r.id) + '">Edit</button>' +
        (r.status === 'published' ? '<button class="adm-btn" data-act="hide" data-id="' + esc(r.id) + '">Hide</button>'
          : '<button class="adm-btn" data-act="publish" data-id="' + esc(r.id) + '">' + (r.status === 'hidden' ? 'Show again' : 'Publish') + '</button>') +
        '<button class="adm-btn is-danger" data-act="delete" data-id="' + esc(r.id) + '">Delete</button>';
    }
    return '<div class="adm-row"><div><div class="adm-title">' + esc(r.title || 'Untitled') + '</div><div class="adm-meta">' + bits.filter(Boolean).join(' &middot; ') +
      '</div></div><span class="badge ' + st[1] + '">' + st[0] + '</span><div class="adm-acts">' + acts + '</div></div>';
  }

  function drawAdmin(panel, data) {
    const byNew = function (a, b) { return (b.updatedAt || 0) - (a.updatedAt || 0); };
    const q = {
      review: data.subs.filter(function (s) { return s.status === 'pending' || s.status === 'returned'; }).sort(function (a, b) { return (a.createdAt || 0) - (b.createdAt || 0); }),
      draft: data.works.filter(function (w) { return w.status === 'draft'; }).sort(byNew),
      published: data.works.filter(function (w) { return w.status === 'published'; }).sort(function (a, b) { return (b.n || 0) - (a.n || 0); }),
      hidden: data.works.filter(function (w) { return w.status === 'hidden'; }).sort(byNew),
      rejected: data.subs.filter(function (s) { return s.status === 'rejected'; }).sort(function (a, b) { return (b.updatedAt || 0) - (a.updatedAt || 0); })
    };
    const tabs = [['review', 'Review'], ['draft', 'Drafts'], ['published', 'Published'], ['hidden', 'Hidden'], ['rejected', 'Rejected']];
    const needImport = data.works.length === 0 && !(data.cat && data.cat.items && data.cat.items.length);
    const kind = (adminTabKey === 'review' || adminTabKey === 'rejected') ? 'sub' : 'work';
    const empty = { review: 'Nothing waiting for review.', draft: 'No drafts. Use New Post to start one.', published: 'Nothing published yet.', hidden: 'No hidden posts.', rejected: 'No rejected submissions.' }[adminTabKey];
    panel.innerHTML = '<div class="adm-wrap">' +
      '<div class="adm-top"><h2 class="home-h spartan">Admin</h2><div class="adm-btns"><button class="send-btn" data-act="new">New Post</button><button class="adm-btn" data-act="refresh">Refresh</button></div></div>' +
      (needImport ? '<div class="adm-card"><strong>Move your existing posts into the new system.</strong><br>Your current posts are still served from <code>entries.json</code>. This one-time step copies them into the database (numbered #1 to #n by date), so you can edit, hide or delete them here. Links, PDFs and likes stay exactly as they are.<div class="wf-actions"><button class="send-btn" data-act="import">Import existing posts</button></div></div>' : '') +
      '<div class="search-modes adm-tabs">' + tabs.map(function (t) { return '<button class="search-mode' + (t[0] === adminTabKey ? ' is-active' : '') + '" data-act="tab" data-id="' + t[0] + '">' + t[1] + ' (' + q[t[0]].length + ')</button>'; }).join('') + '</div>' +
      (q[adminTabKey].length ? q[adminTabKey].map(function (r) { return rowHtml(kind, r); }).join('') : '<p class="empty-state">' + empty + '</p>') + '</div>';

    panel.onclick = async function (e) {
      const b = e.target.closest('[data-act]'); if (!b) return;
      const act = b.dataset.act, id = b.dataset.id;
      const work = function () { return data.works.find(function (w) { return w.id === id; }); };
      const run = async function (fn, okMsg) {
        b.disabled = true;
        try { await fn(); adminDirty = true; await SA.reloadCatalog(); if (okMsg) toast(okMsg); await SA.renderAdmin(); }
        catch (err) { console.error(err); b.disabled = false; alert(friendly(err)); }
      };
      if (act === 'tab') { adminTabKey = id; drawAdmin(panel, data); }
      else if (act === 'refresh') { adminDirty = true; SA.renderAdmin(); }
      else if (act === 'new') pushSheet('New post', function (x) { return buildForm(x, { mode: 'admin-new' }); });
      else if (act === 'open-sub') pushSheet('Review submission', function (x) { return buildReview(x, id); });
      else if (act === 'preview') SA.showWork(work(), { preview: true });
      else if (act === 'edit') pushSheet('Edit post', function (x) { return buildForm(x, { mode: 'admin-work', rec: work() }); });
      else if (act === 'hide') run(function () { return changeStatus(work(), 'hidden'); }, 'Hidden from visitors.');
      else if (act === 'publish') {
        const w = work(), missing = publishErrors(w);
        if (missing.length) { alert('Cannot publish yet. Still missing: ' + missing.join(', ') + '. Use Edit to complete it.'); return; }
        run(function () { return changeStatus(w, 'published'); }, 'Published.');
      }
      else if (act === 'delete') {
        const w = work();
        if (!confirm('Delete "' + w.title + '" completely? This cannot be undone. (A PDF stored in the repository folder stays there until you delete it on GitHub.)')) return;
        run(function () { return deleteWork(w); }, 'Deleted.');
      }
      else if (act === 'import') {
        if (!confirm('Copy all posts from entries.json into the database now?')) return;
        run(async function () { const n = await importLegacy(); toast('Imported ' + n + ' posts.'); }, '');
      }
    };
  }

  SA.renderAdmin = async function () {
    const panel = SA.panels.admin;
    panel.innerHTML = '<div class="adm-wrap"><div class="pdf-status">Loading…</div></div>';
    try { drawAdmin(panel, await loadAdminData(true)); }   // always fresh: new submissions may have arrived
    catch (err) { console.error(err); panel.innerHTML = '<div class="adm-wrap"><div class="wf-error">' + esc(friendly(err)) + '</div></div>'; }
  };

  /* ----------------------------------------------- admin: review a submission */
  async function buildReview(body, id) {
    const subRef = db.collection('submissions').doc(id);
    const snap = await subRef.get();
    if (!snap.exists) throw new Error('This submission no longer exists.');
    const s = Object.assign({}, snap.data(), { id: id });
    const st = STATUS[s.status] || [s.status, ''];
    const files = subRef.collection('files');
    const row = function (k, v) { return '<div class="rv-row"><div class="rv-k">' + k + '</div><div class="rv-v">' + (v || '<span class="rv-empty">none</span>') + '</div></div>'; };
    body.innerHTML =
      '<div class="rv-head"><span class="badge ' + st[1] + '">' + st[0] + '</span><span class="adm-meta">Sent ' + fmtTime(s.createdAt) + ' by ' + esc(s.email) + '</span></div>' +
      (s.note ? '<div class="d-notice">Your last note to the author: ' + esc(s.note) + '</div>' : '') +
      '<h3 class="policy-h4">Public details</h3>' +
      row('Type', SA.typeLabel(s.section)) + row('Title', esc(s.title)) + row('Description', esc(s.teaser)) + row('Author', esc(s.author)) +
      row('Instagram', s.instagram ? '@' + esc(s.instagram) : '') + row('Field', esc(s.field)) + row('Background', esc(s.level)) +
      row('References', esc(s.refs).replace(/\n/g, '<br>')) +
      row('Reviewer', s.reviewerName ? esc(s.reviewerName) + ' (' + esc(s.reviewerField) + ')' : '') +
      '<h3 class="policy-h4">Private (never published)</h3>' +
      row('Reviewer email', esc(s.reviewerEmail)) + row('Age', esc(s.age)) + row('Country', esc(s.country)) + row('About the author', esc(s.background)) +
      row('Date in the file', s.docDate ? SA.formatDate(s.docDate) : '') +
      '<h3 class="policy-h4">File</h3>' +
      '<p class="fine-print">' + (s.pdfChunks ? 'PDF: ' + esc(s.pdfName) + ' (' + Math.round(s.pdfSize / 1024) + ' KB)' : 'No PDF.') + ' ' +
        (s.texChunks ? 'LaTeX: ' + esc(s.texName) + ' (' + Math.round(s.texSize / 1024) + ' KB). Compile it, then attach the PDF under Edit and publish.' : '') + '</p>' +
      (s.pdfChunks ? SA.pdfViewerHtml('rv-pdf') : '') +
      '<div class="wf-actions">' +
        (s.pdfChunks ? '<button class="send-btn is-ghost" id="rv-dl-pdf">Download PDF</button>' : '') +
        (s.texChunks ? '<button class="send-btn is-ghost" id="rv-dl-tex">Download .tex</button>' : '') + '</div>' +
      '<h3 class="policy-h4">Decision</h3>' +
      '<textarea class="wf-text" id="rv-note" placeholder="Note to the author (required when returning, optional when rejecting)"></textarea>' +
      '<div class="wf-error" id="rv-error" hidden></div>' +
      '<div class="wf-actions"><button class="send-btn" id="rv-edit">Edit and publish</button><button class="send-btn is-ghost" id="rv-return">Return to author</button>' +
        '<button class="send-btn is-ghost" id="rv-reject">Reject</button><button class="send-btn is-danger" id="rv-delete">Delete</button></div>';

    if (s.pdfChunks) SA.mountPdfViewer('rv-pdf', SA.loadChunkBytes(files, 'pdf', s.pdfVer, s.pdfChunks));
    const dl = function (btnId, role, name, mime) {
      const b = $('#' + btnId, body); if (!b) return;
      b.addEventListener('click', async function () {
        b.disabled = true;
        try { SA.downloadBytes(await SA.loadChunkBytes(files, role, s[role + 'Ver'], s[role + 'Chunks']), name, mime); }
        catch (err) { alert(friendly(err)); }
        b.disabled = false;
      });
    };
    dl('rv-dl-pdf', 'pdf', s.pdfName || 'submission.pdf', 'application/pdf');
    dl('rv-dl-tex', 'tex', s.texName || 'submission.tex', 'text/x-tex');

    const errBox = $('#rv-error', body);
    const decide = async function (status) {
      const note = $('#rv-note', body).value.trim();
      if (status === 'returned' && !note) { errBox.hidden = false; errBox.textContent = 'Write a note so the author knows what to fix.'; return; }
      errBox.hidden = true;
      body.querySelectorAll('button').forEach(function (x) { x.disabled = true; });
      try {
        await subRef.update({ status: status, note: note, updatedAt: Date.now() });
        adminDirty = true;
        toast(status === 'returned' ? 'Sent back to the author.' : 'Marked as not accepted.');
        closeSheet();
      } catch (err) { errBox.hidden = false; errBox.textContent = friendly(err); body.querySelectorAll('button').forEach(function (x) { x.disabled = false; }); }
    };
    $('#rv-return', body).addEventListener('click', function () { decide('returned'); });
    $('#rv-reject', body).addEventListener('click', function () { decide('rejected'); });
    $('#rv-edit', body).addEventListener('click', function () { pushSheet('Edit and publish', function (x) { return buildForm(x, { mode: 'admin-sub', rec: s }); }); });
    $('#rv-delete', body).addEventListener('click', async function () {
      if (!confirm('Delete this submission and its files for good?')) return;
      try {
        const f = await files.get();
        const batch = db.batch();
        f.docs.forEach(function (d) { batch.delete(d.ref); });
        batch.delete(subRef);
        await batch.commit();
        adminDirty = true; toast('Deleted.'); closeSheet();
      } catch (err) { errBox.hidden = false; errBox.textContent = friendly(err); }
    });
  }

})();
