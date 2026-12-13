// Checks every service in services.json once and updates data/.
//
//   data/status.json     what the status page and the app's outage banner read
//   data/history.json    per service, per day: checks made and checks that were up
//   data/incidents.json  outages, newest first
//
// An outage opens a GitHub issue in this repo (so the owner gets an email) and
// the issue is closed when the service is back. Without GITHUB_TOKEN (a local
// run) it only writes the files.
//
// One round per call. The every-5-minutes loop lives in
// .github/workflows/checks.yml ("Keep checking"); status.yml rebuilds the page.
//
// Node 20+, no dependencies.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';


const TIMEOUT_MS = 10000;
const SLOW_MS = 3000;
/** Two failed checks in a row before calling it an outage: one dropped request is not news. */
const FAILS_FOR_OUTAGE = 2;
/** Slow the same way: one slow answer from GitHub's far-away runners is not news (20 Nov 2026:
 *  "Emails and timed jobs" showed slow 38 times in 600 checks on single readings, nothing was wrong). */
const SLOWS_FOR_SLOW = 2;
const KEEP_DAYS = 90;

async function once() {
  const cfg = JSON.parse(readFileSync('services.json', 'utf8'));
  const read = (f, d) => (existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : d);
  const prev = read('data/status.json', { services: [] });
  const history = read('data/history.json', {});
  const incidents = read('data/incidents.json', []);
  const now = new Date();
  // A service taken out of services.json leaves the public data too: its history
  // goes now, and the status file is rebuilt from the list below on every run.
  const ids = new Set(cfg.services.map((s) => s.id));
  for (const id of Object.keys(history)) if (!ids.has(id)) delete history[id];
  const day = now.toISOString().slice(0, 10);

  async function check(s) {
    if (s.planned || !s.url) return { state: 'planned', code: null, ms: null, note: s.planned || 'Not set up yet' };
    const t0 = Date.now();
    try {
      const res = await fetch(s.url, {
        method: s.method || 'GET',
        redirect: 'follow',
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { 'user-agent': 'kowntx-status (+https://github.com/KowntX/kowntx-status)', origin: 'https://kowntx-status.github.io', ...(s.headers || {}) },
      });
      const ms = Date.now() - t0;
      // A check added before its server part goes live ("untilLive"): while
      // the address answers 404 it shows as not live yet, without alerts, and
      // it starts counting by itself the first time it answers.
      if (s.untilLive && res.status === 404) return { state: 'planned', code: 404, ms, note: s.untilLive };
      // 404 on a server task means it is not deployed; 5xx means it is broken.
      const up = res.status < 500 && res.status !== 404;
      return { state: up ? (ms > SLOW_MS ? 'slow' : 'up') : 'down', code: res.status, ms, note: up ? null : `Answered ${res.status}` };
    } catch (e) {
      return { state: 'down', code: null, ms: Date.now() - t0, note: e?.name === 'TimeoutError' ? `No answer in ${TIMEOUT_MS / 1000}s` : 'Could not connect' };
    }
  }

  const gh = async (path, method = 'GET', body) => {
    const token = process.env.GITHUB_TOKEN;
    const repo = process.env.GITHUB_REPOSITORY;
    if (!token || !repo) return null;
    const res = await fetch(`https://api.github.com/repos/${repo}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    return res.ok ? res.json() : null;
  };

  const results = await Promise.all(cfg.services.map(async (s) => ({ s, r: await check(s) })));
  const services = [];

  for (const { s, r } of results) {
    const before = prev.services.find((p) => p.id === s.id);
    const fails = r.state === 'down' ? (before?.fails ?? 0) + 1 : 0;
    // Shown as down only once it has failed twice; a first failure shows as "checking".
    const slows = r.state === 'slow' ? (before?.slows ?? 0) + 1 : 0;
    const shown = r.state === 'down' && fails < FAILS_FOR_OUTAGE ? (before?.shown === 'down' ? 'down' : 'up')
      : r.state === 'slow' && slows < SLOWS_FOR_SLOW ? 'up'
      : r.state;

    if (r.state !== 'planned') {
      const h = (history[s.id] ??= {});
      const d = (h[day] ??= { checks: 0, up: 0, ms: 0 });
      d.checks++;
      if (r.state !== 'down') { d.up++; d.ms += r.ms ?? 0; }
      for (const k of Object.keys(h).sort().slice(0, -KEEP_DAYS)) delete h[k];
    }

    let open = incidents.find((i) => i.service === s.id && !i.resolvedAt);
    if (shown === 'down' && !open) {
      open = { id: `${s.id}-${now.getTime()}`, service: s.id, name: s.name, startedAt: now.toISOString(), resolvedAt: null, cause: r.note, issue: null };
      incidents.unshift(open);
      const issue = await gh('/issues', 'POST', {
        title: `${s.name} is down`,
        body: `${s.name} stopped answering at ${now.toUTCString()}.\n\n- URL: ${s.url}\n- What happened: ${r.note}\n\nThis issue closes by itself when it is back.`,
        labels: ['outage'],
      });
      if (issue) open.issue = issue.number;
    } else if (shown !== 'down' && open && r.state !== 'planned') {
      open.resolvedAt = now.toISOString();
      if (open.issue) {
        await gh(`/issues/${open.issue}/comments`, 'POST', { body: `Back up at ${now.toUTCString()}.` });
        await gh(`/issues/${open.issue}`, 'PATCH', { state: 'closed' });
      }
    }

    services.push({ id: s.id, name: s.name, group: s.group, state: r.state, shown, fails, slows, code: r.code, ms: r.ms, note: r.note });
  }

  await mergeDeskIncidents(incidents);

  const live = services.filter((s) => s.shown !== 'planned');
  const overall = live.some((s) => s.shown === 'down') ? (live.every((s) => s.shown === 'down') ? 'major' : 'partial')
    : live.some((s) => s.shown === 'slow') ? 'degraded' : 'operational';

  writeFileSync('data/status.json', JSON.stringify({ checkedAt: now.toISOString(), overall, title: cfg.title, note: cfg.note, services }, null, 2) + '\n');
  writeFileSync('data/history.json', JSON.stringify(history) + '\n');
  writeFileSync('data/incidents.json', JSON.stringify(incidents.slice(0, 200), null, 2) + '\n');
  await beat(services, overall);
  console.log(overall, services.map((s) => `${s.id}:${s.shown}${s.code ? `(${s.code}, ${s.ms}ms)` : ''}`).join(' '));
}

// Pegasus Iris: incidents the help desk marked public (one problem at many shops)
// show here next to the outages this checker finds. Only the desk's public line
// is read: iris_incidents() never returns shop names, ids or counts. If the call
// fails, the last copy in incidents.json stays as it was.
async function mergeDeskIncidents(incidents) {
  let rows;
  try {
    const res = await fetch('https://kpmqbrcguqeyouylykzo.supabase.co/rest/v1/rpc/iris_incidents', {
      method: 'POST',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { apikey: 'sb_publishable_nE6Sw0Om1QCquZK1PKgn-g_k5N5Ast2', 'content-type': 'application/json' },
      body: '{}',
    });
    if (!res.ok) return;
    rows = await res.json();
  } catch { return; }
  if (!Array.isArray(rows)) return;
  for (const r of rows) {
    if (typeof r?.id !== 'string' || typeof r.text !== 'string' || typeof r.started !== 'string') continue;
    const id = `desk-${r.id}`;
    const entry = {
      id, service: 'desk', name: r.text.slice(0, 280), startedAt: r.started,
      resolvedAt: r.state === 'resolved' ? (r.resolved || r.updated) : null,
      cause: null, issue: null,
      workaround: r.state === 'fix_out' ? 'A fix is out. We are checking it works at every shop.' : null,
    };
    const at = incidents.findIndex((i) => i.id === id);
    if (at >= 0) incidents[at] = entry; else incidents.unshift(entry);
  }
  incidents.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
}

// Pegasus Cerberus: tell the help desk this outside watchdog is alive and what
// it saw, so Argus raises "Outside watchdog silent" when these runs stop.
// Needs WATCHDOG_SECRET (the same value as the help-watchdog server function's).
// A failed beat never fails the run: the GitHub issues above still alert.
async function beat(services, overall) {
  const secret = process.env.WATCHDOG_SECRET;
  if (!secret) return;
  try {
    await fetch('https://kpmqbrcguqeyouylykzo.supabase.co/functions/v1/help-watchdog', {
      method: 'POST',
      signal: AbortSignal.timeout(10_000),
      headers: { 'content-type': 'application/json', 'x-watchdog-secret': secret },
      body: JSON.stringify({ overall, services: services.map((s) => ({ id: s.id, shown: s.shown, fails: s.fails ?? 0 })) }),
    });
  } catch { /* the GitHub issue path is the one that must not depend on us */ }
}

await once();
