/**
 * cinema-stream.js — محرك البث السلس لـ Our Cinema
 * ─────────────────────────────────────────────────────────────────────────────
 * يشتغل أوتوماتيك — بس أضفه قبل </body> وخلاص:
 *   <script src="cinema-stream.js"></script>
 *
 * يبحث عن أول <video> في الصفحة ويتصل فيه تلقائياً.
 * إذا تغيّر الـ src لاحقاً (لما تحط رابط فيديو) يعرف ويشتغل.
 * ─────────────────────────────────────────────────────────────────────────────
 */

(function (global) {
  'use strict';

  function delay(ms) {
    return new Promise(function (r) { setTimeout(r, ms); });
  }

  function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  /* ═══════════════════════════════════════════════════════════════════════════
     CinemaStream — الكلاس الأساسي
  ═══════════════════════════════════════════════════════════════════════════ */
  function CinemaStream(videoEl, options) {
    if (!videoEl) throw new Error('CinemaStream: يجب تمرير عنصر <video>');

    options = options || {};

    this.video = videoEl;
    this.opt = {
      minBuffer : options.minBuffer  != null ? options.minBuffer  : 20,
      maxBuffer : options.maxBuffer  != null ? options.maxBuffer  : 45,
      stallMs   : options.stallMs    != null ? options.stallMs    : 2500,
      maxRetry  : options.maxRetry   != null ? options.maxRetry   : 10,
      showUI    : options.showUI     != null ? options.showUI     : true,
    };

    this._retry      = 0;
    this._autopause  = false;
    this._userPause  = false;
    this._recovering = false;
    this._stallTimer = null;
    this._tick       = null;

    if (this.opt.showUI) this._buildUI();
    this._bind();
  }

  /* ── واجهة البفر ─────────────────────────────────────────────────────── */
  CinemaStream.prototype._buildUI = function () {
    var wrap = this.video.parentElement || document.body;
    var pos  = getComputedStyle(wrap).position;
    if (pos === 'static') wrap.style.position = 'relative';

    var ov = document.createElement('div');
    ov.className = 'cs-overlay';
    ov.style.cssText = [
      'display:none', 'position:absolute', 'inset:0',
      'background:rgba(0,0,0,0.65)',
      'backdrop-filter:blur(2px)', '-webkit-backdrop-filter:blur(2px)',
      'align-items:center', 'justify-content:center', 'flex-direction:column',
      'gap:14px', 'z-index:9999', 'pointer-events:none',
      "font-family:'Segoe UI',Arial,sans-serif", 'color:#fff',
      'direction:rtl', 'text-align:center',
    ].join(';');

    ov.innerHTML = [
      '<style>',
      '@keyframes cs-spin{to{transform:rotate(360deg)}}',
      '@keyframes cs-pulse{0%,100%{opacity:.6}50%{opacity:1}}',
      '.cs-ring{width:52px;height:52px;border:4px solid rgba(255,255,255,.18);',
      '  border-top-color:#fff;border-radius:50%;animation:cs-spin .75s linear infinite}',
      '.cs-msg{font-size:1.05rem;font-weight:700;text-shadow:0 2px 8px rgba(0,0,0,.8)}',
      '.cs-bar-wrap{width:160px;height:4px;background:rgba(255,255,255,.18);border-radius:4px;overflow:hidden}',
      '.cs-bar{height:100%;width:0%;background:#fff;border-radius:4px;transition:width .4s ease}',
      '.cs-info{font-size:.75rem;opacity:.7;background:rgba(0,0,0,.45);',
      '  padding:3px 10px;border-radius:20px;animation:cs-pulse 2s ease-in-out infinite}',
      '</style>',
      '<div class="cs-ring"></div>',
      '<div class="cs-msg">جاري التحضير…</div>',
      '<div class="cs-bar-wrap"><div class="cs-bar"></div></div>',
      '<div class="cs-info"></div>',
    ].join('');

    ov.style.display = 'none';
    wrap.appendChild(ov);

    this._ov     = ov;
    this._ovMsg  = ov.querySelector('.cs-msg');
    this._ovBar  = ov.querySelector('.cs-bar');
    this._ovInfo = ov.querySelector('.cs-info');
  };

  CinemaStream.prototype._showOv = function (msg, pct, info) {
    if (!this._ov) return;
    this._ov.style.display  = 'flex';
    this._ovMsg.textContent = msg  || 'جاري التحضير…';
    this._ovBar.style.width = clamp(pct || 0, 0, 100) + '%';
    this._ovInfo.textContent= info || '';
  };

  CinemaStream.prototype._hideOv = function () {
    if (!this._ov) return;
    this._ov.style.display = 'none';
  };

  /* ── ربط الأحداث ─────────────────────────────────────────────────────── */
  CinemaStream.prototype._bind = function () {
    var v    = this.video;
    var self = this;

    v.preload = 'auto';

    v.addEventListener('pause',   function () { if (!self._autopause) self._userPause = true; });
    v.addEventListener('play',    function () { self._userPause = false; self._autopause = false; });
    v.addEventListener('playing', function () { self._clearStall(); self._retry = 0; self._recovering = false; self._hideOv(); });
    v.addEventListener('waiting', function () { self._onStall('جاري التحضير…'); });
    v.addEventListener('stalled', function () { self._onStall('تأخر في الشبكة…'); });
    v.addEventListener('error',   function () { self._onError(); });
    v.addEventListener('ended',   function () { self._clearStall(); self._hideOv(); });
    v.addEventListener('emptied', function () {
      self._clearStall(); self._hideOv();
      self._autopause = false; self._retry = 0; self._recovering = false;
    });

    this._tick = setInterval(function () { self._monitor(); }, 1000);
  };

  /* ── حساب ثوان البفر المتاحة ─────────────────────────────────────────── */
  CinemaStream.prototype._aheadSeconds = function () {
    var v = this.video;
    var t = v.currentTime;
    for (var i = 0; i < v.buffered.length; i++) {
      if (v.buffered.start(i) <= t + 1 && v.buffered.end(i) > t)
        return v.buffered.end(i) - t;
    }
    return 0;
  };

  /* ── حلقة المراقبة (كل ثانية) ───────────────────────────────────────── */
  CinemaStream.prototype._monitor = function () {
    var v    = this.video;
    var self = this;
    if (!v.src || v.readyState === 0 || v.ended) return;

    var ahead = this._aheadSeconds();
    var pct   = this.opt.maxBuffer > 0
                  ? Math.round((ahead / this.opt.maxBuffer) * 100)
                  : 100;

    try {
      v.dispatchEvent(new CustomEvent('csBuffer', {
        detail: { ahead: ahead, pct: pct, minBuffer: this.opt.minBuffer }
      }));
    } catch(e) {}

    // بفر منخفض ونحن نشغّل → وقف للتحميل
    if (!v.paused && !v.ended && ahead < this.opt.minBuffer && v.readyState < 4) {
      this._autoPause(ahead, pct);
    }

    // كنا أوقفنا للبفرة وتجمّع كافي → اكمل
    if (this._autopause && !this._userPause && ahead >= this.opt.maxBuffer) {
      this._autoResume();
    }

    // حدّث الـ overlay
    if (this._autopause) {
      this._showOv(
        'نجمع تخزيناً للتشغيل السلس ✦',
        pct,
        Math.round(ahead) + 's جُمع من ' + this.opt.maxBuffer + 's'
      );
    }
  };

  CinemaStream.prototype._autoPause = function (ahead, pct) {
    var v = this.video;
    if (this._autopause || v.paused) return;
    this._autopause = true;
    v.pause();
    this._showOv('نجمع تخزيناً للتشغيل السلس ✦', pct || 0, Math.round(ahead) + 's جُمع');
  };

  CinemaStream.prototype._autoResume = function () {
    this._autopause = false;
    this._hideOv();
    this.video.play().catch(function () {});
  };

  /* ── معالجة التوقف ───────────────────────────────────────────────────── */
  CinemaStream.prototype._onStall = function (msg) {
    var self = this;
    this._clearStall();
    if (!this._autopause) this._showOv(msg, 0, '');
    this._stallTimer = setTimeout(function () { self._recover(); }, this.opt.stallMs);
  };

  CinemaStream.prototype._onError = function () {
    var self = this;
    setTimeout(function () { self._recover(); }, 800);
  };

  /* ── الإعافة (ثلاث مراحل) ───────────────────────────────────────────── */
  CinemaStream.prototype._recover = function () {
    var self = this;
    if (this._recovering) return;
    if (this._retry >= this.opt.maxRetry) {
      this._showOv('⚠ فشل الاتصال — تحقق من السيرفر', 0, 'أعد تشغيل server.py أو أعد الرابط');
      return;
    }
    this._recovering = true;
    this._retry++;

    var v          = this.video;
    var t          = v.currentTime;
    var wasPlaying = !v.paused && !this._userPause;
    var attempt    = this._retry;

    // مرحلة 1 (1-3): micro-seek
    if (attempt <= 3) {
      try { v.currentTime = t + 0.1; } catch(e) {}
      delay(900).then(function () { self._recovering = false; });
      return;
    }

    // مرحلة 2 (4-6): soft-reload
    if (attempt <= 6) {
      var src = v.src;
      v.load(); v.src = src; v.currentTime = t;
      if (wasPlaying) v.play().catch(function(){});
      delay(2000).then(function () { self._recovering = false; });
      return;
    }

    // مرحلة 3 (7+): hard-reload مع cache-bust
    var wait = Math.min(1000 * Math.pow(2, attempt - 7), 20000);
    delay(wait).then(function () {
      var base = v.src.split('?')[0];
      v.src = base + '?_cs=' + Date.now();
      v.currentTime = t;
      if (wasPlaying) v.play().catch(function(){});
      delay(2000).then(function () { self._recovering = false; });
    });
  };

  CinemaStream.prototype._clearStall = function () {
    clearTimeout(this._stallTimer);
    this._stallTimer = null;
  };

  CinemaStream.prototype.destroy = function () {
    clearInterval(this._tick);
    this._clearStall();
    if (this._ov) this._ov.remove();
  };

  global.CinemaStream = CinemaStream;

  /* ═══════════════════════════════════════════════════════════════════════════
     AUTO-INIT — يبحث عن الـ <video> ويتصل فيه تلقائياً
     أنت ما تحتاج تكتب أي سطر JS إضافي
  ═══════════════════════════════════════════════════════════════════════════ */
  function autoInit() {
    var video = document.querySelector('video');
    if (!video) return;

    // شغّل المحرك
    var cs = new CinemaStream(video);
    global._cs = cs;  // متاح في الـ console للتشخيص

    // إذا الـ src تغيّر لاحقاً (لما يحطون رابط فيديو) → reset العداد
    var lastSrc = video.src;
    setInterval(function () {
      var cur = video.src;
      if (cur !== lastSrc) {
        lastSrc = cur;
        cs._retry      = 0;
        cs._recovering = false;
        cs._autopause  = false;
        cs._userPause  = false;
        cs._hideOv();
      }
    }, 500);

    console.log('[CinemaStream] ✓ متصل بالفيديو — minBuffer:', cs.opt.minBuffer + 's, maxBuffer:', cs.opt.maxBuffer + 's');
  }

  // شغّل بعد تحميل الصفحة
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', autoInit);
  } else {
    // الصفحة جاهزة أصلاً (script محمّل في الآخر)
    autoInit();
  }

})(window);
