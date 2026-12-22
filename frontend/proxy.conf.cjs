const { shouldServeSpaShell } = require('./proxy-shell.cjs');

function apiProxy() {
  return {
    target: 'http://127.0.0.1:3000',
    secure: false,
    changeOrigin: true,
    bypass(req) {
      const url = req.originalUrl || req.url || '';
      const accept = req.headers.accept;
      const dest = req.headers['sec-fetch-dest'];
      if (shouldServeSpaShell(url, accept, dest)) return '/index.html';
    },
  };
}

const nest = {
  target: 'http://127.0.0.1:3000',
  secure: false,
  changeOrigin: true,
};

module.exports = {
  '/session': apiProxy(),
  '/catalog': apiProxy(),
  '/keitaro': apiProxy(),
  '/checks': apiProxy(),
  '/reports': apiProxy(),
  '/admin': apiProxy(),
  '/ai': apiProxy(),
  '/health': nest,
  '/preview': nest,
};
