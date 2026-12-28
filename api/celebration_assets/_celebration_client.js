/* Celeste Daily: monthly milestone screen.
 * Month, target and dates come from the server (celebration.py campaign settings).
 * No sales arithmetic is independently sourced from the browser:
 * all figures come from the authenticated, governed celebration endpoint.
 */
(() => {
  'use strict';

  const API = '/celebration/api/sales';
  const REFRESH_MS = 30000;
  const REQUEST_TIMEOUT_MS = 75000;
  const MAX_CLIENT_SOURCE_AGE_MS = 180000;
  const campaign = document.body.dataset;
  const TARGET = Number(campaign.target);
  const MONTH = campaign.month;
  const EVENT_START = campaign.start;
  const EVENT_LAST_DAY = campaign.lastDay;
  const DEADLINE = Date.parse(campaign.deadline);
  const LIGHT_VALUE = 10000000; // One bulb on the road is Rs. 10 million.
  const ACHIEVEMENT_KEY = 'celeste-celebration-seen-' + campaign.event;
  const moneyFormat = new Intl.NumberFormat('en-LK', {
    minimumFractionDigits: 2, maximumFractionDigits: 2,
  });
  const percentFormat = new Intl.NumberFormat('en-LK', {
    minimumFractionDigits: 2, maximumFractionDigits: 2,
  });
  const $ = (id) => document.getElementById(id);
  const el = {
    monthly: $('monthly-total'), cents: $('monthly-cents'), total: document.querySelector('.total'),
    today: $('today-sales'), todayOrders: $('today-orders'),
    remaining: $('remaining-value'), remainingLabel: $('remaining-label'), remainingFoot: $('remaining-foot'),
    progress: $('progress-percent'), scene: $('scene'), status: $('live-status'),
    statusLabel: $('status-label'), meta: $('total-meta'), lastSync: $('last-sync'),
    countdown: $('countdown'), historySync: $('history-sync'),
    overlay: $('celebration-overlay'), notice: $('notice'), noticeText: $('notice-text'),
    loginLink: $('login-link'), returnButton: $('return-button'),
    soundButton: $('sound-button'), canvas: $('fx-canvas'), changeChip: $('sales-change-chip'),
  };

  let lastSnapshot = null;
  let displayedMonthly = null;
  let numberAnimation = 0;
  let pollTimer = 0;
  let serverNowAtReceipt = null;
  let receivedAt = null;
  let disconnected = false;
  let soundEnabled = false;
  let audioContext = null;
  let lastCashPlayedAt = 0;
  let cashNoiseBuffer = null;
  let stopped = false;
  let changeTimer = 0;
  let glowTimer = 0;
  let sparks = [];
  let effectFrame = 0;
  let effectUntil = 0;
  let celebrationTimer = 0;
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  function setStatus(label, state) {
    el.statusLabel.textContent = label;
    el.status.dataset.state = state;
  }

  function showNotice(message, allowLogin = false) {
    el.noticeText.textContent = message;
    el.loginLink.hidden = !allowLogin;
    el.notice.hidden = false;
  }

  function clearNotice() { el.notice.hidden = true; el.loginLink.hidden = true; }

  function currentServerNow() {
    return serverNowAtReceipt === null ? null : serverNowAtReceipt + (Date.now() - receivedAt);
  }

  function safeNumber(n) { return typeof n === 'number' && Number.isFinite(n) && n >= 0; }

  function fmtMoney(value) { return 'Rs. ' + moneyFormat.format(value); }

  function fmtTime(iso) {
    return new Intl.DateTimeFormat('en-LK', {
      timeZone: 'Asia/Colombo', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true,
    }).format(new Date(iso));
  }

  function paintMonthly(value) {
    const [whole, cents] = moneyFormat.format(value).split('.');
    el.monthly.textContent = whole;
    el.cents.textContent = '.' + cents;
  }

  function animateMonthly(value) {
    cancelAnimationFrame(numberAnimation);
    if (reduceMotion || displayedMonthly === null) { displayedMonthly = value; paintMonthly(value); return; }
    const from = displayedMonthly;
    const start = performance.now();
    function frame(now) {
      const t = Math.min(1, Math.max(0, (now - start) / 1050));
      displayedMonthly = t < 1 ? from + (value - from) * (1 - Math.pow(1 - t, 4)) : value;
      paintMonthly(displayedMonthly);
      if (t < 1) numberAnimation = requestAnimationFrame(frame);
    }
    numberAnimation = requestAnimationFrame(frame);
  }

  function updateCountdown() {
    const deadline = DEADLINE;
    const now = currentServerNow();
    if (now === null) return;
    const remaining = Math.max(0, deadline - now);
    const days = Math.floor(remaining / 86400000);
    const pad = (n) => String(n).padStart(2, '0');
    const clock = `${pad(Math.floor(remaining / 3600000) % 24)}:${pad(Math.floor(remaining / 60000) % 60)}:${pad(Math.floor(remaining / 1000) % 60)}`;
    el.countdown.textContent = (days ? `${days} day${days === 1 ? '' : 's'} ` : '') + clock;
    if (remaining === 0 && lastSnapshot) {
      setStatus('Month ended', 'error');
      el.meta.textContent = `${MONTH} has ended. This is the last verified figure.`;
      return;
    }
    if (lastSnapshot && now - Date.parse(lastSnapshot.live_read_at) > MAX_CLIENT_SOURCE_AGE_MS) {
      if (!disconnected) {
        disconnected = true;
        setStatus('Data delayed', 'error');
        el.meta.textContent = 'at the last verified update';
        showNotice('Live data is delayed. These are the last verified figures.');
      }
    }
  }

  function clearPrivateData() {
    lastSnapshot = null;
    displayedMonthly = null;
    cancelAnimationFrame(numberAnimation);
    serverNowAtReceipt = null;
    receivedAt = null;
    el.monthly.textContent = '—';
    el.cents.textContent = '';
    el.today.textContent = '—';
    el.todayOrders.textContent = 'Uber and PickMe';
    el.remaining.textContent = '—';
    el.progress.textContent = '—';
    el.countdown.textContent = '—';
    drawScene();
    el.lastSync.textContent = 'No live data';
    el.historySync.textContent = '';
    el.meta.textContent = 'Sign in to see live sales';
    window.clearTimeout(changeTimer);
    window.clearTimeout(glowTimer);
    el.changeChip.hidden = true;
    el.total.classList.remove('bump');
    el.scene.classList.remove('wave');
  }

  function validateSnapshot(data) {
    if (!data || data.event !== campaign.event || data.status !== 'LIVE') return false;
    if (typeof data.business_date !== 'string' || data.business_date < EVENT_START || data.business_date > EVENT_LAST_DAY) return false;
    if (typeof data.server_time !== 'string' || data.server_time.slice(0, 10) !== data.business_date) return false;
    for (const k of ['monthly_sales', 'today_sales', 'historical_sales', 'target', 'remaining', 'above_target', 'progress_percent']) {
      if (!safeNumber(data[k])) return false;
    }
    if (data.target !== TARGET || Math.abs((data.historical_sales + data.today_sales) - data.monthly_sales) > 0.015) return false;
    if (typeof data.target_achieved !== 'boolean' || data.target_achieved !== (data.monthly_sales >= data.target)) return false;
    const expectedHistory = data.business_date === EVENT_START ? null : (() => {
      const day = new Date(data.business_date + 'T12:00:00Z');
      day.setUTCDate(day.getUTCDate() - 1);
      return day.toISOString().slice(0, 10);
    })();
    if (data.history_through !== expectedHistory) return false;
    if (data.business_date === EVENT_START && data.historical_sales !== 0) return false;
    const source = Date.parse(data.live_read_at);
    const history = Date.parse(data.history_verified_at);
    const server = Date.parse(data.server_time);
    if (!Number.isFinite(source) || !Number.isFinite(history) || !Number.isFinite(server)) return false;
    if (server - source > MAX_CLIENT_SOURCE_AGE_MS || source - server > 60000) return false;
    if (server - history > 1200000 || history - server > 60000) return false;
    return true;
  }

  function seenAchievement() {
    try { return window.localStorage.getItem(ACHIEVEMENT_KEY) === 'yes'; }
    catch (_) { return window.__milestoneSeen === true; }
  }
  function markAchievementSeen() {
    window.__milestoneSeen = true;
    try { window.localStorage.setItem(ACHIEVEMENT_KEY, 'yes'); }
    catch (_) { /* private mode: suppress repeats for this tab */ }
  }

  function flashVerifiedChange(amount) {
    // Never announce fake increments while the number is just animating.
    // This is called once per distinct, successfully validated backend snapshot.
    window.clearTimeout(changeTimer);
    window.clearTimeout(glowTimer);
    const increase = amount > 0;
    el.changeChip.textContent = increase ? '+ ' + fmtMoney(amount) + ' just now' : 'Adjusted by ' + fmtMoney(Math.abs(amount));
    el.changeChip.classList.toggle('adjustment', !increase);
    el.changeChip.hidden = false;
    changeTimer = window.setTimeout(() => { el.changeChip.hidden = true; }, 10000);
    if (!increase) return;
    el.total.classList.remove('bump');
    el.scene.classList.remove('wave');
    void el.total.offsetWidth; // Restart the animation for back-to-back updates.
    el.total.classList.add('bump');
    el.scene.classList.add('wave');
    glowTimer = window.setTimeout(() => {
      el.total.classList.remove('bump');
      el.scene.classList.remove('wave');
    }, 2600);
    playSaleSound();
  }

  function displaySnapshot(data) {
    const first = lastSnapshot === null;
    const previousToday = lastSnapshot && lastSnapshot.business_date === data.business_date ? lastSnapshot.today_sales : null;
    const previousHistory = lastSnapshot && lastSnapshot.business_date === data.business_date ? lastSnapshot.historical_sales : null;
    lastSnapshot = data;
    disconnected = false;
    serverNowAtReceipt = Date.parse(data.server_time);
    receivedAt = Date.now();
    clearNotice();
    setStatus('Live', 'live');
    animateMonthly(data.monthly_sales);
    el.today.textContent = fmtMoney(data.today_sales);
    if (previousToday !== null) {
      const centsChanged = Math.round(data.today_sales * 100) - Math.round(previousToday * 100);
      if (centsChanged !== 0) flashVerifiedChange(centsChanged / 100);
    }
    // Historical corrections change the monthly total without a sale sound.
    const reverified = previousHistory !== null && Math.round(data.historical_sales * 100) !== Math.round(previousHistory * 100);
    el.meta.textContent = reverified ? `of ${campaign.target / 1e6} million, earlier days rechecked` : `of ${campaign.target / 1e6} million`;
    // Never round up to 100% before the goal is truly reached.
    const shown = data.target_achieved ? data.progress_percent : Math.min(99.99, data.progress_percent);
    el.progress.textContent = percentFormat.format(shown) + '%';
    if (Number.isInteger(data.order_count_today)) {
      el.todayOrders.textContent = data.order_count_today.toLocaleString('en-LK') + ' orders on Uber and PickMe';
    }
    el.lastSync.textContent = 'Today updated ' + fmtTime(data.live_read_at);
    el.historySync.textContent = 'Earlier days checked ' + fmtTime(data.history_verified_at);
    updateScene(data.monthly_sales);
    if (data.target_achieved) {
      el.remainingLabel.textContent = 'Past our goal by';
      el.remaining.textContent = fmtMoney(data.above_target);
      el.remainingFoot.textContent = 'Goal reached. Keep going!';
      if (!seenAchievement()) {
        markAchievementSeen();
        window.setTimeout(startCelebration, first ? 2200 : 1700); // Let the rider reach the star first.
      }
    } else {
      el.remainingLabel.textContent = 'Left to go';
      el.remaining.textContent = fmtMoney(data.remaining);
      el.remainingFoot.textContent = 'Every order moves us forward';
    }
    updateCountdown();
  }

  async function poll() {
    const startedAt = Date.now();
    const abort = new AbortController();
    const timeout = window.setTimeout(() => abort.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await fetch(API, {
        method: 'GET', credentials: 'same-origin', cache: 'no-store',
        headers: { Accept: 'application/json' }, signal: abort.signal,
      });
      if (response.status === 401 || response.status === 403) {
        if (!el.overlay.hidden) stopCelebration();
        clearPrivateData();
        stopped = true;
        setStatus('Signed out', 'error');
        showNotice('Your sign-in has expired.', true);
        return; // Do not continuously hammer the protected endpoint.
      }
      if (response.status === 409) {
        if (!el.overlay.hidden) stopCelebration();
        stopped = true;
        setStatus('Month ended', 'error');
        showNotice(`The ${MONTH} campaign has ended.`);
        return;
      }
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const data = await response.json();
      if (!validateSnapshot(data)) throw new Error('Invalid or stale governed response');
      displaySnapshot(data);
    } catch (err) {
      disconnected = true;
      if (lastSnapshot) {
        setStatus('Reconnecting', 'error');
        el.meta.textContent = 'at the last verified update';
        showNotice('Live data is not available right now. These are the last verified figures.');
      } else {
        setStatus('Connecting', 'error');
        showNotice('Waiting for live sales. Trying again automatically.');
      }
    } finally {
      clearTimeout(timeout);
      if (!stopped) {
        pollTimer = window.setTimeout(poll, Math.max(0, REFRESH_MS - (Date.now() - startedAt)));
      }
    }
  }


  /* ---------- The road scene ---------- */
  const lights = Math.ceil(TARGET / LIGHT_VALUE);
  const perSwag = lights % 7 === 0 ? 7 : 5;
  const GOLD = '#d9b45b';
  const FIREWORKS = [GOLD, '#ffffff'];
  let road = null;

  function drawScene() {
    const w = Math.max(320, el.scene.clientWidth);
    const h = Math.max(180, el.scene.clientHeight);
    const small = w < 760;
    const ground = h * (small ? 0.76 : 0.74);
    const x0 = w * 0.045;
    const x1 = w * (small ? 0.86 : 0.915);
    const step = (x1 - x0) / lights;
    const top = h * 0.24;
    const r = Math.min(step * 0.27, h * 0.034);
    const k = Math.min(h / 330, w / 900); // Rider scale.
    let seed = 28;
    const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
    let out = `<svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true"><defs>
      <radialGradient id="halo"><stop offset="0" stop-color="#d9b45b" stop-opacity=".75"/><stop offset="1" stop-color="#d9b45b" stop-opacity="0"/></radialGradient>
      <linearGradient id="beam"><stop offset="0" stop-color="#fff" stop-opacity=".6"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient></defs>`;
    // City skyline, two depths.
    [[0.22, 0.5, 0.2], [0.55, 0.36, 0.1]].forEach(([line, high, low], layer) => {
      let x = -10;
      while (x < w) {
        const bw = h * (0.12 + rnd() * 0.17);
        const bh = h * (low + rnd() * (high - low));
        out += `<rect x="${x}" y="${ground - bh}" width="${bw + 1}" height="${bh + 4}" fill="#000" stroke="#fff" stroke-opacity="${line}" stroke-width="${Math.max(1, h * 0.004)}"/>`;
        if (layer === 1) {
          const u = h * 0.028;
          for (let wy = ground - bh + u; wy < ground - u * 1.6; wy += u * 1.7) {
            for (let wx = x + u; wx < x + bw - u; wx += u * 1.6) {
              if (rnd() > 0.6) out += `<rect x="${wx}" y="${wy}" width="${u * 0.6}" height="${u * 0.8}" fill="#d9b45b" opacity="${(0.45 + rnd() * 0.45).toFixed(2)}"/>`;
            }
          }
        }
        x += bw;
      }
    });
    // Road.
    out += `<rect x="-5" y="${ground}" width="${w + 10}" height="${h - ground + 5}" fill="#000"/><rect y="${ground}" width="${w}" height="${Math.max(2, h * 0.009)}" fill="#fff"/>`;
    const laneY = ground + (h - ground) * 0.42;
    out += `<line class="dashes" x1="0" x2="${w + 80}" y1="${laneY}" y2="${laneY}" stroke="#fff" stroke-width="${Math.max(2, h * 0.011)}" stroke-dasharray="44 36"/>`;
    // Poles, wires and one bulb per Rs. 10 million.
    const sag = h * 0.12;
    let wires = '';
    let bulbs = '';
    for (let a = 0; a < lights; a += perSwag) {
      const b = Math.min(lights, a + perSwag);
      const xa = x0 + a * step;
      const xb = x0 + b * step;
      wires += `<path d="M${xa} ${top}Q${(xa + xb) / 2} ${top + sag * 2} ${xb} ${top}" fill="none" stroke="#fff" stroke-width="${Math.max(1.5, h * 0.007)}"/>`;
      wires += `<rect x="${xa - h * 0.006}" y="${top - h * 0.02}" width="${h * 0.012}" height="${ground - top + h * 0.02}" fill="#fff"/>`;
      if (a > 0) wires += `<text x="${xa}" y="${top - h * 0.05}" text-anchor="middle" font-size="${h * (small ? 0.06 : 0.062)}">${a * LIGHT_VALUE / 1e6}M</text>`;
      for (let i = a; i < b; i++) {
        const t = (i + 0.5 - a) / (b - a);
        const bx = x0 + (i + 0.5) * step;
        const by = top + 4 * sag * t * (1 - t) + r * 1.35;
        bulbs += `<g class="bulb" style="--i:${i}"><rect x="${bx - r * 0.4}" y="${by - r * 1.6}" width="${r * 0.8}" height="${r * 0.8}" fill="#fff"/><circle cx="${bx}" cy="${by}" r="${r}" fill="#000" stroke="#fff" stroke-width="1.5"/><g class="glow" opacity="0"><circle cx="${bx}" cy="${by}" r="${r * 2.5}" fill="${GOLD}" opacity=".25"/><circle cx="${bx}" cy="${by}" r="${r}" fill="${GOLD}"/><circle cx="${bx - r * 0.3}" cy="${by - r * 0.3}" r="${r * 0.28}" fill="#fff"/></g></g>`;
      }
    }
    // Star lantern at the goal.
    const sr = h * 0.135;
    let star = '';
    for (let i = 0; i < 16; i++) {
      const q = i % 2 ? sr * 0.66 : sr;
      star += `${x1 + q * Math.sin(i * Math.PI / 8)},${top - q * Math.cos(i * Math.PI / 8)} `;
    }
    out += wires + `<rect x="${x1 - h * 0.009}" y="${top}" width="${h * 0.018}" height="${ground - top}" fill="#fff"/>` + bulbs;
    out += `<g id="goal"><circle cx="${x1}" cy="${top}" r="${sr * 2.3}" fill="url(#halo)" class="goal-halo" opacity=".45"/><polygon points="${star}" fill="${GOLD}"/><circle cx="${x1}" cy="${top}" r="${sr * 0.68}" fill="#fff"/><text x="${x1}" y="${top + sr * 0.15}" text-anchor="middle" font-size="${sr * 0.42}" style="fill:#000">${TARGET / 1e6}M</text></g>`;
    // Delivery rider. Origin is the ground point under the scooter's front wheel.
    out += `<g class="rider" id="rider"><g transform="translate(0 ${ground + (h - ground) * 0.3}) scale(${k})">
      <ellipse cx="-50" cy="2" rx="76" ry="5" fill="#000" opacity=".4"/>
      <polygon points="8,-54 150,-34 150,0 8,-46" fill="url(#beam)"/>
      <g class="rider-bob">
        <rect x="-122" y="-104" width="50" height="48" rx="5" fill="#fff" stroke="#000" stroke-width="2"/><image href="/celebration/emblem.png" x="-114" y="-97" width="34" height="34"/>
        <path d="M-120 -48H-62L-48 -24H-22L-6 -70H4L0 -46Q8 -34 4 -20H-20L-26 -13H-104Q-124 -22 -120 -48Z" fill="${GOLD}"/>
        <path d="M-104 -57H-58Q-50 -57 -52 -48H-108Z" fill="#fff" stroke="#000" stroke-width="2"/>
        <path d="M-76 -58Q-44 -64 -40 -52L-38 -22H-26" fill="none" stroke="#fff" stroke-width="17" stroke-linecap="round" stroke-linejoin="round"/><path d="M-76 -58Q-44 -64 -40 -52L-38 -22H-26" fill="none" stroke="#000" stroke-width="13" stroke-linecap="round" stroke-linejoin="round"/>
        <path d="M-74 -56L-62 -98" stroke="#000" stroke-width="29" stroke-linecap="round"/><path d="M-74 -56L-62 -98" stroke="#fff" stroke-width="25" stroke-linecap="round"/>
        <path d="M-60 -94L-36 -74L-8 -78" fill="none" stroke="#000" stroke-width="14" stroke-linecap="round" stroke-linejoin="round"/><path d="M-60 -94L-36 -74L-8 -78" fill="none" stroke="#fff" stroke-width="10" stroke-linecap="round" stroke-linejoin="round"/>
        <path d="M-14 -80L2 -76" stroke="${GOLD}" stroke-width="6" stroke-linecap="round"/>
        <circle cx="-53" cy="-122" r="15" fill="#fff" stroke="#000" stroke-width="2"/><path d="M-71 -119A18 19 0 0 1 -35 -125L-33 -120L-58 -117L-60 -108Q-70 -110 -71 -119Z" fill="${GOLD}" stroke="#000" stroke-width="2"/>
        <circle cx="4" cy="-52" r="5" fill="#fff"/>
      </g>
      ${[-100, 0].map((cx) => `<g class="wheel"><circle cx="${cx}" cy="-13" r="14" fill="#000" stroke="#fff" stroke-width="3"/><path d="M${cx - 9} -13H${cx + 9}M${cx} -22V-4" stroke="#fff" stroke-width="2"/></g>`).join('')}
    </g></g></svg>`;
    el.scene.innerHTML = out;
    road = { x0, x1, rider: $('rider'), bulbs: [...el.scene.querySelectorAll('.bulb')], halo: el.scene.querySelector('.goal-halo') };
    updateScene(lastSnapshot ? lastSnapshot.monthly_sales : 0);
  }

  function updateScene(sales) {
    if (!road) return;
    const share = Math.min(1, sales / TARGET);
    road.rider.style.transform = `translateX(${road.x0 + (road.x1 - road.x0) * share}px)`;
    road.bulbs.forEach((bulb, i) => {
      const part = Math.max(0, Math.min(1, (sales - i * LIGHT_VALUE) / LIGHT_VALUE));
      bulb.classList.toggle('lit', part === 1);
      bulb.classList.toggle('next', part > 0 && part < 1);
      bulb.querySelector('.glow').setAttribute('opacity', part === 1 ? 1 : (part * 0.65).toFixed(3));
    });
    road.halo.setAttribute('opacity', share === 1 ? 1 : 0.45);
    el.scene.setAttribute('aria-valuenow', (share * 100).toFixed(2));
  }

  /* ---------- Sound: made in the browser, no audio files ---------- */
  function bell(frequency, at, volume, length) {
    [[1, 1], [2.76, 0.35], [5.4, 0.12]].forEach(([ratio, level]) => {
      const osc = audioContext.createOscillator();
      const gain = audioContext.createGain();
      osc.frequency.value = frequency * ratio;
      gain.gain.setValueAtTime(0.0001, at);
      gain.gain.exponentialRampToValueAtTime(volume * level, at + 0.006);
      gain.gain.exponentialRampToValueAtTime(0.0001, at + length / ratio ** 0.5);
      osc.connect(gain);
      gain.connect(audioContext.destination);
      osc.start(at);
      osc.stop(at + length + 0.02);
    });
  }

  function playSaleSound(preview = false) {
    // Cash-register "cha-ching". Only a verified increase or the sound button plays it.
    if (!soundEnabled || !audioContext || audioContext.state !== 'running') return;
    if (!preview && Date.now() - lastCashPlayedAt < 2900) return;
    lastCashPlayedAt = Date.now();
    const now = audioContext.currentTime + 0.02;
    if (!cashNoiseBuffer) {
      cashNoiseBuffer = audioContext.createBuffer(1, Math.ceil(audioContext.sampleRate * 0.09), audioContext.sampleRate);
      const signal = cashNoiseBuffer.getChannelData(0);
      for (let i = 0; i < signal.length; i++) signal[i] = (Math.random() * 2 - 1) * (1 - i / signal.length) ** 2;
    }
    [0, 0.1].forEach((delay) => {
      const drawer = audioContext.createBufferSource();
      const filter = audioContext.createBiquadFilter();
      const gain = audioContext.createGain();
      drawer.buffer = cashNoiseBuffer;
      filter.type = 'bandpass';
      filter.frequency.value = 3200;
      gain.gain.value = 0.5;
      drawer.connect(filter);
      filter.connect(gain);
      gain.connect(audioContext.destination);
      drawer.start(now + delay);
    });
    bell(1318.5, now + 0.13, 0.22, 0.9);
    bell(1760, now + 0.25, 0.22, 1.3);
  }

  function playMilestoneSound() {
    if (!soundEnabled || !audioContext || audioContext.state !== 'running') return;
    const now = audioContext.currentTime + 0.05;
    [523.25, 659.25, 783.99, 1046.5, 783.99, 1046.5, 1318.5].forEach((note, i) => bell(note, now + i * 0.16, 0.2, 1.6));
  }

  /* ---------- Fireworks for the goal ---------- */
  const ctx = el.canvas.getContext('2d');
  function resizeCanvas() {
    const ratio = Math.min(1.5, window.devicePixelRatio || 1);
    el.canvas.width = Math.round(window.innerWidth * ratio);
    el.canvas.height = Math.round(window.innerHeight * ratio);
    if (ctx) ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  }

  function firework() {
    if (!ctx || sparks.length > 420) return;
    const x = window.innerWidth * (0.08 + Math.random() * 0.84);
    const y = window.innerHeight * (0.08 + Math.random() * 0.4);
    const color = FIREWORKS[Math.floor(Math.random() * FIREWORKS.length)];
    const size = Math.min(window.innerWidth, window.innerHeight) * (0.006 + Math.random() * 0.005);
    for (let i = 0; i < 64; i++) {
      const angle = (i / 32) * Math.PI * 2;
      const speed = size * (i < 32 ? 1 : 0.55) * (0.92 + Math.random() * 0.16);
      sparks.push({ x, y, vx: Math.cos(angle) * speed, vy: Math.sin(angle) * speed, color, life: 1, decay: 0.009 + Math.random() * 0.006 });
    }
  }

  function tickFx() {
    ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
    ctx.lineCap = 'round';
    ctx.lineWidth = Math.max(2, window.innerWidth / 700);
    sparks = sparks.filter((p) => p.life > 0);
    for (const p of sparks) {
      p.x += p.vx; p.y += p.vy; p.vx *= 0.972; p.vy = p.vy * 0.972 + 0.035; p.life -= p.decay;
      ctx.globalAlpha = Math.max(0, p.life);
      ctx.strokeStyle = p.color;
      ctx.beginPath();
      ctx.moveTo(p.x, p.y);
      ctx.lineTo(p.x - p.vx * 5, p.y - p.vy * 5);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
    if (sparks.length || performance.now() < effectUntil) effectFrame = requestAnimationFrame(tickFx);
    else effectFrame = 0;
  }

  function stopCelebration() {
    window.clearInterval(celebrationTimer);
    celebrationTimer = 0;
    effectUntil = 0;
    sparks = [];
    cancelAnimationFrame(effectFrame);
    effectFrame = 0;
    if (ctx) ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
    document.body.classList.remove('is-celebrating');
    el.overlay.hidden = true;
  }

  function startCelebration() {
    if (!lastSnapshot || !lastSnapshot.target_achieved || !el.overlay.hidden) return;
    el.overlay.hidden = false;
    document.body.classList.add('is-celebrating');
    el.returnButton.focus({ preventScroll: true });
    playMilestoneSound();
    if (reduceMotion || !ctx) return;
    const startedAt = performance.now();
    const launch = () => {
      if (document.hidden) return;
      // Big opening for 30 seconds, then a calmer show until someone closes it.
      if (performance.now() - startedAt > 30000 && Math.random() > 0.3) return;
      firework();
      effectUntil = performance.now() + 1000;
      if (!effectFrame) effectFrame = requestAnimationFrame(tickFx);
    };
    launch(); launch(); launch();
    celebrationTimer = window.setInterval(launch, 650);
  }

  el.returnButton.addEventListener('click', stopCelebration);
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !el.overlay.hidden) stopCelebration();
  });
  // After the goal is reached, click the star to replay the celebration.
  el.scene.addEventListener('click', (event) => { if (event.target.closest('#goal')) startCelebration(); });
  el.soundButton.addEventListener('click', async () => {
    soundEnabled = !soundEnabled;
    el.soundButton.setAttribute('aria-pressed', String(soundEnabled));
    el.soundButton.textContent = soundEnabled ? 'Sound is on' : 'Turn sound on';
    if (!soundEnabled) return;
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      audioContext = audioContext || new AudioCtx();
      await audioContext.resume();
      playSaleSound(true);
    } catch (_) { /* The screen works the same without sound. */ }
  });
  window.addEventListener('resize', () => { resizeCanvas(); drawScene(); }, { passive: true });

  resizeCanvas();
  drawScene();
  window.setInterval(updateCountdown, 1000);
  poll();
})();
