import type { Request } from 'express';

export interface LandingSection {
  heading: string;
  text?: string;
  /** Shell commands; {{BASE}} and {{KEY}} are replaced with the demo's URL and key. */
  code?: string;
}

export interface LandingPage {
  title: string;
  tagline: string;
  repo: string;
  sections: LandingSection[];
  /** Extra HTML placed after the sections (already trusted, written by us). */
  extraHtml?: string;
}

const escapeHtml = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** The public URL the visitor used, so the examples can be pasted as they are. */
export function baseUrl(req: Request): string {
  const proto = String(req.headers['x-forwarded-proto'] ?? req.protocol).split(',')[0].trim();
  return `${proto}://${req.get('host') ?? 'localhost'}`;
}

/** A small self-contained HTML page for the root URL of a demo deployment. */
export function renderLanding(page: LandingPage, req: Request): string {
  const base = baseUrl(req);
  const key = process.env.DEMO_API_KEY ?? '<your-api-key>';
  const fill = (s: string) => s.replace(/\{\{BASE\}\}/g, base).replace(/\{\{KEY\}\}/g, key);
  const sections = page.sections
    .map(
      (s) =>
        `<section><h2>${escapeHtml(s.heading)}</h2>${s.text ? `<p>${escapeHtml(fill(s.text))}</p>` : ''}${
          s.code ? `<pre><code>${escapeHtml(fill(s.code))}</code></pre>` : ''
        }</section>`,
    )
    .join('\n');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(page.title)} · live demo</title>
<style>
  :root { color-scheme: light dark; --fg:#1b1f24; --muted:#59636e; --bg:#fff; --code:#f4f6f8; --line:#d8dee4; --accent:#0969da; }
  @media (prefers-color-scheme: dark) { :root { --fg:#e6edf3; --muted:#9198a1; --bg:#0d1117; --code:#161b22; --line:#30363d; --accent:#4493f8; } }
  body { margin:0; background:var(--bg); color:var(--fg); font:16px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif; }
  main { max-width:820px; margin:0 auto; padding:40px 20px 64px; }
  h1 { margin:0 0 6px; font-size:28px; } h2 { font-size:18px; margin:28px 0 8px; }
  p { margin:6px 0; } .muted { color:var(--muted); } a { color:var(--accent); }
  pre { background:var(--code); border:1px solid var(--line); border-radius:8px; padding:12px 14px; overflow-x:auto; font-size:13.5px; }
  .note { border-left:3px solid var(--accent); padding:6px 12px; margin:18px 0; color:var(--muted); }
  input, select, button, textarea { font:inherit; } button { cursor:pointer; }
</style></head>
<body><main>
<h1>${escapeHtml(page.title)}</h1>
<p class="muted">${escapeHtml(page.tagline)}</p>
<p><a href="${escapeHtml(page.repo)}">Source code on GitHub</a> · <a href="/health">Health check</a></p>
<p class="note">This is a free demo deployment. It sleeps when nobody is using it, so the first request can take up to a minute.</p>
${sections}
${page.extraHtml ?? ''}
</main></body></html>`;
}
