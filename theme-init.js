'use strict';

function systemTheme() {
  try {
    return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  } catch (_) {
    return 'dark';
  }
}

try {
  const savedTheme = localStorage.getItem('noc-desk-theme-mode');
  if (savedTheme === 'light' || savedTheme === 'dark') {
    document.documentElement.dataset.theme = savedTheme;
    document.documentElement.dataset.themePreference = 'user';
  } else {
    document.documentElement.dataset.themePreference = 'system';
    document.documentElement.dataset.theme = systemTheme();
    localStorage.removeItem('noc-desk-theme');
    localStorage.setItem('noc-desk-theme-mode', 'system');
  }
} catch (_) {
  document.documentElement.dataset.themePreference = 'system';
  document.documentElement.dataset.theme = systemTheme();
}

/* Brand intro: plays on first launch and when the app is reopened after
   being closed/backgrounded for at least INTRO_IDLE_MS. A refresh (same
   WebView session) or a return within the idle window skips it and opens
   straight to the last page. Opening from a notification or incoming call
   calls window.__nocSkipBrandIntro() to skip it immediately. */
const INTRO_IDLE_MS = 35 * 60 * 1000;
const LAST_LEFT_KEY = 'noc-desk-last-left-at';
const CLEAN_EXIT_KEY = 'noc-desk-clean-exit';
const SESSION_BOOTED_KEY = 'noc-desk-session-booted';

let brandIntroTimers = [];
let brandIntroHiddenAt = 0;
let brandIntroCompleted = false;

function readLastLeftAt() {
  try {
    return Number(localStorage.getItem(LAST_LEFT_KEY)) || 0;
  } catch (_) {
    return 0;
  }
}

function saveLastLeftAt(orderlyExit) {
  try {
    localStorage.setItem(LAST_LEFT_KEY, String(Date.now()));
    if (orderlyExit) {
      // Orderly background/close recorded: the next cold start applies the
      // idle rule. Absence on the next boot means the app was killed or
      // swiped away, which always replays the intro.
      localStorage.setItem(CLEAN_EXIT_KEY, '1');
    } else {
      localStorage.removeItem(CLEAN_EXIT_KEY);
    }
  } catch (_) { /* storage unavailable */ }
}

function finishBrandIntro(withReveal) {
  brandIntroTimers.forEach((timer) => window.clearTimeout(timer));
  brandIntroTimers = [];
  brandIntroCompleted = true;
  const root = document.documentElement;
  root.classList.remove('brand-intro-play', 'brand-intro-reveal');
  root.classList.add('brand-intro-done');
  if (withReveal) root.classList.add('page-reveal');
}

function playBrandIntro() {
  const root = document.documentElement;
  root.classList.remove('brand-intro-done', 'page-reveal');
  root.classList.add('brand-intro-play');
  brandIntroTimers.push(window.setTimeout(() => {
    root.classList.add('brand-intro-reveal');
  }, 4000));
  brandIntroTimers.push(window.setTimeout(() => {
    finishBrandIntro(true);
  }, 5400));
}

// Called by app.js when the app was opened from a notification or an
// incoming call: drop the intro (and page reveal) and go straight through.
window.__nocSkipBrandIntro = function () {
  if (document.documentElement.classList.contains('brand-intro-play')) {
    finishBrandIntro(false);
  }
};

// Called by app.js after a swipe-from-Recents cold start (native
// onTaskRemoved flag): replay the transition once for this launch.
window.__nocPlayBrandIntro = function () {
  if (brandIntroCompleted || document.documentElement.classList.contains('brand-intro-play')) return false;
  playBrandIntro();
  return true;
};

let playBrandIntroAtBoot = false;
try {
  const booted = sessionStorage.getItem(SESSION_BOOTED_KEY) === '1';
  sessionStorage.setItem(SESSION_BOOTED_KEY, '1');
  const lastLeftAt = readLastLeftAt();
  const cleanExit = localStorage.getItem(CLEAN_EXIT_KEY) === '1';
  localStorage.removeItem(CLEAN_EXIT_KEY);
  playBrandIntroAtBoot = !booted && (!lastLeftAt || Date.now() - lastLeftAt >= INTRO_IDLE_MS || !cleanExit);
} catch (_) {
  playBrandIntroAtBoot = true;
}
if (playBrandIntroAtBoot) playBrandIntro();

// Pull-to-refresh reloads in place and asks for the page reveal transition
// on the reload (sessionStorage survives the reload, unlike the intro).
try {
  if (sessionStorage.getItem('noc-desk-page-reveal-once') === '1') {
    sessionStorage.removeItem('noc-desk-page-reveal-once');
    if (!playBrandIntroAtBoot) {
      window.setTimeout(() => document.documentElement.classList.add('page-reveal'), 0);
    }
  }
} catch (_) { /* no reveal flag */ }

// Remember when the app was last left (backgrounded or closed), so the idle
// rule above works even if Android fully closes the app. A short heartbeat
// while visible bounds the staleness if the process is killed in foreground.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    brandIntroHiddenAt = Date.now();
    saveLastLeftAt(true);
  } else if (document.visibilityState === 'visible') {
    const hiddenFor = brandIntroHiddenAt ? Date.now() - brandIntroHiddenAt : 0;
    brandIntroHiddenAt = 0;
    const inCall = Boolean(window.CallManager && window.CallManager.current);
    const modalOpen = Boolean(document.querySelector('.modal-backdrop:not(.hidden)'));
    if (hiddenFor >= INTRO_IDLE_MS && !inCall && !modalOpen
      && !document.documentElement.classList.contains('brand-intro-play')) {
      playBrandIntro();
    }
  }
});
window.addEventListener('pagehide', () => saveLastLeftAt(true));
window.setInterval(() => {
  if (document.visibilityState === 'visible') saveLastLeftAt(false);
}, 5000);
