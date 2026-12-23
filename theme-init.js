'use strict';

try {
  const theme = localStorage.getItem('noc-desk-theme');
  document.documentElement.dataset.theme = theme === 'light' ? 'light' : 'dark';
} catch (_) {
  document.documentElement.dataset.theme = 'dark';
}
