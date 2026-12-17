/**
 * cinema-stream.js — نسخة مبسّطة ومستقرة لـ Our Cinema
 * ─────────────────────────────────────────────────────────────────────────────
 * أضفه قبل </body> وخلاص:
 *   <script src="cinema-stream.js"></script>
 *
 * - يعرض دائرة تحميل عند التقطيع فقط (ما يوقف الفيديو بنفسه)
 * - إذا انقطع الاتصال يعيد المحاولة من نفس الثانية (بحد أقصى maxRetry)
 * - إذا الصيغة غير مدعومة يقول لك بوضوح بدل ما يعيد التحميل للأبد
 * - يغيّر الرابط؟ يعرف أوتوماتيك (حدث loadstart) بدون مؤقّت مراقبة
 * ─────────────────────────────────────────────────────────────────────────────
 */

(function (global) {
  'use strict';

  function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  function CinemaStream(videoEl, options) {
    if (!videoEl) throw new Error('CinemaStream: يجب تمرير عنصر <video>');
    options = options || {};

    this.video = videoEl;
    this.opt = {
      minBuffer : options.minBuffer != null ? options.minBuffer : 20,
      maxBuffer : options.maxBuffer != null ? options.maxBuffer : 45,
      stallMs   : options.stallMs   != null ? options.stallMs   : 8000,
      maxRetry  : options.maxRetry  != null ? options.maxRetry  : 4,
      showUI    : options.showUI    != null ? options.showUI    : true,
    };

    this._retry      = 0;
    this._reloading  = false;   // true وقت إعادة التحميل من عندنا
    this._stallTimer = null;
    this._retryTimer = null;
    this._onMeta     = null;
    this._tick       = null;

    if (this.opt.showUI) this._buildUI();
    this._bind();
  }

  /* ── الواجهة ─────────────────────────────────────────────────────────── */
  CinemaStream.prototype._buildUI = function () {
    var wrap = this.video.parentElement || document.body;
    if (getComputedStyle(wrap).position === 'static') wrap.style.position = 'relative';

    var ov = document.createElement('div');
    ov.className = 'cs-overlay';
    ov.style.cssText = [
      'display:none', 'position:absolute', 'inset:0',
      'background:rgba(0,0,0,0.6)',
      'align-items:center', 'justify-content:center', 'flex-direction:column',
      'gap:12px', 'z-index:9999', 'pointer-events:none',
      "font-family:'Segoe UI',Arial,sans-serif", 'color:#fff',
      'direction:rtl', 'text-align:center', 'padding:12px',
    ].join(';');

    ov.innerHTML = [
      '<style>',
      '@keyframes cs-spin{to{transform:rotate(360deg)}}',
      '.cs-ring{width:46px;height:46px;border:4px solid rgba(255,255,255,.18);',
      '  border-top-color:#fff;border-radius:50%;animation:cs-spin .75s linear infinite}',
      '.cs-msg{font-size:1rem;font-weight:700;text-shadow:0 2px 8px rgba(0,0,0,.8)}',
      '.cs-info{font-size:.78rem;opacity:.8}',
      '</style>',
      '<div class="cs-ring"></div>',
      '<div class="cs-msg"></div>',
      '<div class="cs-info"></div>',
    ].join('');

    wrap.appendChild(ov);
    this._ov     = ov;
    this._ovRing = ov.querySelector('.cs-ring');
    this._ovMsg  = ov.querySelector('.cs-msg');
    this._ovInfo = ov.querySelector('.cs-info');
  };

  CinemaStream.prototype._showOv = function (msg, info, spinner) {
    if (!this._ov) return;
    this._ov.style.display       = 'flex';
    this._ovRing.style.display   = spinner ? 'block' : 'none';
    this._ovMsg.textContent      = msg  || '';
    this._ovInfo.textContent     = info || '';
  };

  CinemaStream.prototype._hideOv = function () {
    if (this._ov) this._ov.style.display = 'none';
  };

  /* ── الأحداث ─────────────────────────────────────────────────────────── */
  CinemaStream.prototype._bind = function () {
    var v = this.video, self = this;

    v.preload = 'auto';

    // رابط جديد من المستخدم (مش من إعادة التحميل تاعنا) → ابدأ نظيف
    v.addEventListener('loadstart', function () {
      if (self._reloading) return;
      self._retry = 0;
      clearTimeout(self._retryTimer);
      self._clearStall();
      self._hideOv();
    });

    v.addEventListener('loadedmetadata', function () { self._reloading = false; });

    v.addEventListener('waiting', function () {
      if (v.error) return;
      self._showOv('جاري التحميل…', '', true);
      self._armStall();
    });

    v.addEventListener('playing', function () {
      self._retry = 0;
      self._reloading = false;
      self._clearStall();
      self._hideOv();
    });

    ['canplay', 'pause', 'ended', 'emptied'].forEach(function (ev) {
      v.addEventListener(ev, function () {
        self._clearStall();
        if (ev !== 'canplay' || !v.error) self._hideOv();
      });
    });

    v.addEventListener('error', function () { self._onError(); });

    // كل ثانية: ابعث حدث csBuffer فقط (للواجهة إذا تحتاجو)، بدون إيقاف أو تشغيل
    this._tick = setInterval(function () { self._monitor(); }, 1000);
  };

  CinemaStream.prototype._aheadSeconds = function () {
    var v = this.video, t = v.currentTime;
    for (var i = 0; i < v.buffered.length; i++) {
      if (v.buffered.start(i) <= t + 1 && v.buffered.end(i) > t)
        return v.buffered.end(i) - t;
    }
    return 0;
  };

  CinemaStream.prototype._monitor = function () {
    var v = this.video;
    if (!v.getAttribute('src') || v.readyState === 0) return;
    var ahead = this._aheadSeconds();
    var pct = this.opt.maxBuffer > 0
      ? clamp(Math.round((ahead / this.opt.maxBuffer) * 100), 0, 100)
      : 100;
    try {
      v.dispatchEvent(new CustomEvent('csBuffer', {
        detail: { ahead: ahead, pct: pct, minBuffer: this.opt.minBuffer }
      }));
    } catch (e) {}
  };

  /* ── الأخطاء والتوقف ─────────────────────────────────────────────────── */
  CinemaStream.prototype._armStall = function () {
    var self = this, v = this.video;
    this._clearStall();
    this._stallTimer = setTimeout(function () {
      // توقف طويل فعلاً (مش مجرد تحميل عادي)
      if (!v.paused && !v.ended && !v.error && v.readyState < 3) self._retryOrFail();
    }, this.opt.stallMs);
  };

  CinemaStream.prototype._clearStall = function () {
    clearTimeout(this._stallTimer);
    this._stallTimer = null;
  };

  CinemaStream.prototype._onError = function () {
    var v = this.video;
    this._reloading = false;
    this._clearStall();

    var url = v.currentSrc || v.getAttribute('src');
    if (!url) return;                       // الفيديو اتمسح (زر ⌫) — ما في خطأ

    var code = v.error ? v.error.code : 0;

    if (code === 1) return;                 // المستخدم ألغى التحميل
    if (code === 4) {                       // الرابط غلط أو الصيغة غير مدعومة
      this._showOv('تعذّر تشغيل الفيديو',
        'الرابط غير صحيح أو الصيغة غير مدعومة — استعمل mp4 (H.264 + AAC)', false);
      return;
    }
    if (code === 3) {                       // مشكل فك ترميز
      this._showOv('خطأ في فك ترميز الفيديو',
        'جرّب تحويله إلى mp4 (H.264 + AAC)', false);
      return;
    }
    this._retryOrFail();                    // code 2 = انقطاع شبكة
  };

  CinemaStream.prototype._retryOrFail = function () {
    var self = this;
    if (this._retry >= this.opt.maxRetry) {
      this._showOv('⚠ فشل الاتصال',
        'تحقق أن server.py والتانل شغالين، ثم أعد وضع الرابط', false);
      return;
    }
    this._retry++;
    this._showOv('انقطع الاتصال… محاولة ' + this._retry + '/' + this.opt.maxRetry, '', true);

    var wait = Math.min(1000 * Math.pow(2, this._retry - 1), 8000);
    clearTimeout(this._retryTimer);
    this._retryTimer = setTimeout(function () { self._reload(self._retry >= 2); }, wait);
  };

  // إعادة تحميل من نفس الثانية، بنفس الرابط (بدون حذف أي باراميتر)
  CinemaStream.prototype._reload = function (bust) {
    var v = this.video, self = this;
    var url = v.currentSrc || v.getAttribute('src');
    if (!url) return;

    var t = v.currentTime || 0;
    var wasPlaying = !v.paused;

    if (bust) url += (url.indexOf('?') < 0 ? '?' : '&') + '_cs=' + Date.now();

    if (this._onMeta) v.removeEventListener('loadedmetadata', this._onMeta);
    this._onMeta = function () {
      v.removeEventListener('loadedmetadata', self._onMeta);
      self._onMeta = null;
      try { if (t > 0) v.currentTime = t; } catch (e) {}
      if (wasPlaying) v.play().catch(function () {});
    };
    v.addEventListener('loadedmetadata', this._onMeta);

    this._reloading = true;
    v.src = url;                            // تعيين src يعيد التحميل تلقائياً
  };

  CinemaStream.prototype.destroy = function () {
    clearInterval(this._tick);
    clearTimeout(this._retryTimer);
    this._clearStall();
    if (this._ov) this._ov.remove();
  };

  global.CinemaStream = CinemaStream;

  /* ── AUTO-INIT ───────────────────────────────────────────────────────── */
  function autoInit() {
    var video = document.querySelector('video');
    if (!video) return;
    global._cs = new CinemaStream(video);   // متاح في الـ console للتشخيص
    console.log('[CinemaStream] ✓ متصل بالفيديو (نسخة مبسّطة)');
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', autoInit);
  } else {
    autoInit();
  }

})(window);
