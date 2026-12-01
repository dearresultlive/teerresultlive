import type { APIRoute } from 'astro';

export const prerender = false;

export const GET: APIRoute = async () => {
  const baseUrl = 'https://teerresultlive.in';
  const todayIST = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());

  const routes = [
    { path: '/', lastmod: todayIST, changefreq: 'always', priority: '1.0' },
    { path: '/shillong-teer', lastmod: todayIST, changefreq: 'hourly', priority: '0.9' },
    { path: '/khanapara-teer', lastmod: todayIST, changefreq: 'hourly', priority: '0.9' },
    { path: '/juwai-teer', lastmod: todayIST, changefreq: 'hourly', priority: '0.9' },
    { path: '/juwai-morning-teer', lastmod: todayIST, changefreq: 'hourly', priority: '0.9' },
    { path: '/shillong-night-teer', lastmod: todayIST, changefreq: 'hourly', priority: '0.9' },
    { path: '/dream-numbers', lastmod: '2026-12-01', changefreq: 'weekly', priority: '0.9' },
    { path: '/previous-results', lastmod: todayIST, changefreq: 'daily', priority: '0.8' },
    { path: '/about', lastmod: '2026-10-25', changefreq: 'monthly', priority: '0.5' },
    { path: '/privacy-policy', lastmod: '2026-10-25', changefreq: 'monthly', priority: '0.5' },
    { path: '/terms', lastmod: '2026-10-25', changefreq: 'monthly', priority: '0.5' },
    { path: '/disclaimer', lastmod: '2026-10-25', changefreq: 'monthly', priority: '0.5' },
    { path: '/contact', lastmod: '2026-10-25', changefreq: 'monthly', priority: '0.5' }
  ];

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${routes
  .map(
    (r) => `  <url>
    <loc>${baseUrl}${r.path}</loc>
    <lastmod>${r.lastmod}</lastmod>
    <changefreq>${r.changefreq}</changefreq>
    <priority>${r.priority}</priority>
  </url>`
  )
  .join('\n')}
</urlset>`.trim();

  return new Response(xml, {
    status: 200,
    headers: {
      'Content-Type': 'application/xml; charset=utf-8',
      'Cache-Control': 'public, max-age=3600, s-maxage=3600'
    }
  });
};

export const HEAD: APIRoute = async () => {
  return new Response(null, {
    status: 200,
    headers: {
      'Content-Type': 'application/xml; charset=utf-8',
      'Cache-Control': 'public, max-age=3600, s-maxage=3600'
    }
  });
};

export const ALL: APIRoute = GET;
