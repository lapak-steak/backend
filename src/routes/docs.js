const path = require('node:path');
const express = require('express');
const { apiReference } = require('@scalar/express-api-reference');

const OPENAPI_PATH = path.resolve(__dirname, '../../docs/openapi.yaml');
const SCALAR_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net",
  "style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net https://fonts.googleapis.com",
  "font-src 'self' data: https://fonts.gstatic.com https://cdn.jsdelivr.net",
  "img-src 'self' data: https:",
  "connect-src 'self'",
  "frame-ancestors 'none'",
].join('; ');

function createDocsRouter() {
  const router = express.Router();

  router.get('/openapi.yaml', (req, res) => {
    if (req.method) {
      res.type('application/yaml; charset=utf-8');
      res.sendFile(OPENAPI_PATH);
    }
  });

  router.use(
    '/docs',
    (req, res, next) => {
      if (req.method) {
        res.setHeader('Content-Security-Policy', SCALAR_CSP);
      }
      next();
    },
    apiReference({
      url: '/api/v1/openapi.yaml',
      theme: 'purple',
      pageTitle: 'Lapak Steak API Docs (A26-CS033)',
    }),
  );

  return router;
}

module.exports = {
  createDocsRouter,
  OPENAPI_PATH,
  SCALAR_CSP,
};