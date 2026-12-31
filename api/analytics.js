// Per-IP brute-force protection for admin sign-in (5 attempts per 15 min per serverless instance)
const failedAttempts = new Map();
const MAX_ATTEMPTS = 5;
const LOCKOUT_MS = 15 * 60 * 1000;

const ALLOWED_ADMIN_EMAILS = new Set(['admin@yoflycrew.com']);

function getClientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) return fwd.split(',')[0].trim();
  return req.socket?.remoteAddress || 'unknown';
}

function isRateLimited(ip) {
  const entry = failedAttempts.get(ip);
  if (!entry) return false;
  if (Date.now() > entry.resetAt) {
    failedAttempts.delete(ip);
    return false;
  }
  return entry.count >= MAX_ATTEMPTS;
}

function recordFailure(ip) {
  const now = Date.now();
  const entry = failedAttempts.get(ip);
  if (!entry || now > entry.resetAt) {
    failedAttempts.set(ip, { count: 1, resetAt: now + LOCKOUT_MS });
  } else {
    entry.count += 1;
  }
}

async function verifyAdminToken(token, supabaseUrl, supabaseAnonKey) {
  if (!token) return null;
  const userRes = await fetch(`${supabaseUrl}/auth/v1/user`, {
    headers: {
      apikey: supabaseAnonKey,
      Authorization: `Bearer ${token}`,
    },
  });
  if (!userRes.ok) return null;
  const user = await userRes.json();
  const email = String(user?.email || '').trim().toLowerCase();
  if (!email) return null;

  if (ALLOWED_ADMIN_EMAILS.has(email)) return user;

  // Also check public.admin_users table using the caller's own JWT (RLS allows admins to read own row)
  const adminCheck = await fetch(
    `${supabaseUrl}/rest/v1/admin_users?select=email&email=eq.${encodeURIComponent(email)}&limit=1`,
    {
      headers: {
        apikey: supabaseAnonKey,
        Authorization: `Bearer ${token}`,
      },
    }
  );
  if (adminCheck.ok) {
    const rows = await adminCheck.json();
    if (Array.isArray(rows) && rows.length > 0) return user;
  }
  return null;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Access-Control-Allow-Origin', 'https://www.yoflycrew.com');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  const SUPABASE_URL = process.env.SUPABASE_URL || 'https://ylmctmaedrcrmhjzymfi.supabase.co';
  const SUPABASE_ANON_KEY =
    process.env.SUPABASE_ANON_KEY ||
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InlsbWN0bWFlZHJjcm1oanp5bWZpIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzQxOTY2MDEsImV4cCI6MjA4OTc3MjYwMX0.ZRiq7ikdr4AtxKUHmfg8DPO1mYQKw5MQ0Ww_n2Oh-MQ';

  const sbHeaders = {
    apikey: SUPABASE_ANON_KEY,
    Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
    'Content-Type': 'application/json',
  };

  // 1. POST: Either admin login (email+password verified via Supabase Auth) OR public website store-click beacon
  if (req.method === 'POST') {
    let body = req.body;
    if (typeof body === 'string') {
      try {
        body = JSON.parse(body);
      } catch {
        body = {};
      }
    }

    // 1a. Admin Login with brute-force lockout
    if (body?.action === 'admin_login') {
      const ip = getClientIp(req);
      if (isRateLimited(ip)) {
        return res.status(429).json({
          error: 'Too many failed attempts. Locked for 15 minutes.',
        });
      }

      const email = String(body?.email || '').trim().toLowerCase();
      const password = String(body?.password || '');
      if (!email || !password) {
        return res.status(400).json({ error: 'Email and password are required.' });
      }

      try {
        const authRes = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
          method: 'POST',
          headers: {
            apikey: SUPABASE_ANON_KEY,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ email, password }),
        });

        if (!authRes.ok) {
          recordFailure(ip);
          return res.status(401).json({ error: 'Invalid admin credentials.' });
        }

        const session = await authRes.json();
        const adminUser = await verifyAdminToken(session?.access_token, SUPABASE_URL, SUPABASE_ANON_KEY);
        if (!adminUser) {
          recordFailure(ip);
          return res.status(403).json({ error: 'This account is not an authorized YoFly Crew admin.' });
        }

        failedAttempts.delete(ip);
        return res.status(200).json({
          ok: true,
          access_token: session.access_token,
          email: adminUser.email,
        });
      } catch {
        return res.status(500).json({ error: 'Authentication service unavailable.' });
      }
    }

    // 1b. Public website store-click beacon
    try {
      const platform = body?.platform === 'ios' ? 'ios' : body?.platform === 'android' ? 'android' : null;
      if (!platform) {
        return res.status(400).json({ error: 'Invalid platform' });
      }
      const source = String(body?.source || 'direct').slice(0, 120);
      const referrer = String(body?.referrer || '').slice(0, 300);
      const page_path = String(body?.page_path || '/').slice(0, 120);

      await fetch(`${SUPABASE_URL}/rest/v1/store_click_events`, {
        method: 'POST',
        headers: { ...sbHeaders, Prefer: 'return=minimal' },
        body: JSON.stringify({ platform, source, referrer, page_path }),
      });

      return res.status(200).json({ ok: true });
    } catch {
      return res.status(200).json({ ok: false });
    }
  }

  // 2. GET: Protected Growth & Platform Analytics (requires valid Supabase Admin Bearer JWT)
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const authHeader = String(req.headers.authorization || '');
  const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const adminUser = await verifyAdminToken(bearerToken, SUPABASE_URL, SUPABASE_ANON_KEY);
  if (!adminUser) {
    return res.status(401).json({ error: 'Unauthorized. Valid admin session required.' });
  }

  let profiles = [];
  let analyticsColumnsReady = true;
  try {
    const fullSelect =
      'id,full_name,airline,role,airline_email,base_airport,verified_crew,is_pro,pro_plan,pro_updated_at,signup_platform,last_platform,app_version,signup_source,last_seen_at,created_at';
    let r = await fetch(
      `${SUPABASE_URL}/rest/v1/profiles?select=${fullSelect}&order=created_at.desc&limit=5000`,
      { headers: sbHeaders }
    );
    if (!r.ok) {
      analyticsColumnsReady = false;
      const baseSelect =
        'id,full_name,airline,role,airline_email,base_airport,verified_crew,is_pro,pro_plan,created_at';
      r = await fetch(
        `${SUPABASE_URL}/rest/v1/profiles?select=${baseSelect}&order=created_at.desc&limit=5000`,
        { headers: sbHeaders }
      );
    }
    if (r.ok) {
      profiles = await r.json();
    }
  } catch (err) {
    console.warn('Analytics profiles fetch error:', err);
  }

  let storeClicks = [];
  try {
    const since30d = new Date(Date.now() - 30 * 86400 * 1000).toISOString();
    const r = await fetch(
      `${SUPABASE_URL}/rest/v1/store_click_events?select=platform,source,referrer,page_path,created_at&created_at=gte.${encodeURIComponent(since30d)}&order=created_at.desc&limit=5000`,
      { headers: sbHeaders }
    );
    if (r.ok) {
      storeClicks = await r.json();
    }
  } catch {
    // Table may not exist yet
  }

  const now = Date.now();
  const windows = {
    '24h': now - 24 * 3600 * 1000,
    '7d': now - 7 * 86400 * 1000,
    '30d': now - 30 * 86400 * 1000,
    all: 0,
  };

  const normalizePlatform = (p) => {
    const v = String(p?.last_platform || p?.signup_platform || '').trim().toLowerCase();
    if (v === 'ios' || v === 'apple') return 'ios';
    if (v === 'android') return 'android';
    return 'unknown';
  };

  const normalizeRole = (r, fullName) => {
    const v = String(r || '').trim().toUpperCase();
    const hasName = Boolean(String(fullName || '').trim());
    if (v === 'FA' || v.includes('FLIGHT ATTENDANT') || v.includes('CABIN')) return 'FA';
    if (v === 'PILOT' || v.includes('CAPTAIN') || v.includes('FIRST OFFICER')) {
      return hasName ? 'PILOT' : 'PENDING';
    }
    return 'PENDING';
  };

  const normalizedUsers = profiles.map((p) => {
    const platform = normalizePlatform(p);
    const roleGroup = normalizeRole(p.role, p.full_name);
    const createdMs = p.created_at ? Date.parse(p.created_at) : 0;
    const lastSeenMs = p.last_seen_at ? Date.parse(p.last_seen_at) : 0;
    return {
      id: p.id,
      full_name: p.full_name || '',
      airline: p.airline || 'Unlisted',
      role: p.role || 'CREW',
      role_group: roleGroup,
      airline_email: p.airline_email || '',
      base_airport: p.base_airport || '',
      verified_crew: Boolean(p.verified_crew),
      is_pro: Boolean(p.is_pro),
      pro_plan: String(p.pro_plan || (p.is_pro ? 'PRO' : 'FREE')).toUpperCase(),
      pro_updated_at: p.pro_updated_at || null,
      platform,
      signup_platform: p.signup_platform || null,
      last_platform: p.last_platform || null,
      app_version: p.app_version || null,
      signup_source:
        p.signup_source ||
        (platform === 'ios'
          ? 'app_store'
          : platform === 'android'
            ? 'google_play'
            : p.verified_crew
              ? 'legacy'
              : 'awaiting_email'),
      created_at: p.created_at || null,
      last_seen_at: p.last_seen_at || null,
      _createdMs: Number.isNaN(createdMs) ? 0 : createdMs,
      _lastSeenMs: Number.isNaN(lastSeenMs) ? 0 : lastSeenMs,
      _proUpdatedMs: p.pro_updated_at
        ? Number.isNaN(Date.parse(p.pro_updated_at))
          ? 0
          : Date.parse(p.pro_updated_at)
        : 0,
    };
  });

  const buildWindowMetrics = (cutoffMs) => {
    const signups = normalizedUsers.filter((u) => u._createdMs >= cutoffMs);
    const active = normalizedUsers.filter((u) => u._lastSeenMs > 0 && u._lastSeenMs >= cutoffMs);
    const clicks = storeClicks.filter((c) => {
      const ms = c.created_at ? Date.parse(c.created_at) : 0;
      return !Number.isNaN(ms) && ms >= cutoffMs;
    });

    const countBy = (arr, fn) => {
      const map = {};
      for (const item of arr) {
        const key = fn(item) || 'Unknown';
        map[key] = (map[key] || 0) + 1;
      }
      return Object.entries(map)
        .map(([label, count]) => ({ label, count }))
        .sort((a, b) => b.count - a.count);
    };

    const paidMonthlyAll = normalizedUsers.filter((u) => u.pro_plan === 'MONTHLY');
    const paidAnnualAll = normalizedUsers.filter((u) => u.pro_plan === 'ANNUAL');
    const paidInWindow = normalizedUsers.filter((u) => {
      if (u.pro_plan !== 'MONTHLY' && u.pro_plan !== 'ANNUAL') return false;
      const ts = u._proUpdatedMs || u._createdMs;
      return ts >= cutoffMs;
    });
    const paidMonthly = paidInWindow.filter((u) => u.pro_plan === 'MONTHLY').length;
    const paidAnnual = paidInWindow.filter((u) => u.pro_plan === 'ANNUAL').length;
    const paidTotal = paidMonthly + paidAnnual;
    const estMrrAll = Number((paidMonthlyAll.length * 9.99 + paidAnnualAll.length * (99 / 12)).toFixed(2));

    return {
      signups: {
        total: signups.length,
        ios: signups.filter((u) => u.platform === 'ios').length,
        android: signups.filter((u) => u.platform === 'android').length,
        unknown: signups.filter((u) => u.platform === 'unknown').length,
      },
      activeUsers: {
        total: active.length,
        ios: active.filter((u) => u.platform === 'ios').length,
        android: active.filter((u) => u.platform === 'android').length,
      },
      proSummary: {
        paidTotal,
        paidMonthly,
        paidAnnual,
        paidAllTime: paidMonthlyAll.length + paidAnnualAll.length,
        lifetimeAllTime: normalizedUsers.filter((u) => u.pro_plan === 'LIFETIME').length,
        freeAllTime: normalizedUsers.filter((u) => !u.is_pro || u.pro_plan === 'FREE').length,
        estimatedMrr: estMrrAll,
      },
      roles: {
        flightAttendants: signups.filter((u) => u.role_group === 'FA').length,
        pilots: signups.filter((u) => u.role_group === 'PILOT').length,
        pending: signups.filter((u) => u.role_group === 'PENDING').length,
      },
      storeClicks: {
        total: clicks.length,
        ios: clicks.filter((c) => c.platform === 'ios').length,
        android: clicks.filter((c) => c.platform === 'android').length,
        sources: countBy(clicks, (c) => c.source || 'direct').slice(0, 8),
      },
      airlines: countBy(signups, (u) => u.airline || 'Unlisted').slice(0, 10),
      sources: countBy(signups, (u) => u.signup_source || 'legacy').slice(0, 8),
      proPlans: countBy(signups, (u) => u.pro_plan || 'FREE'),
    };
  };

  const metrics = {
    '24h': buildWindowMetrics(windows['24h']),
    '7d': buildWindowMetrics(windows['7d']),
    '30d': buildWindowMetrics(windows['30d']),
    all: buildWindowMetrics(windows.all),
  };

  const dailyTrend = [];
  for (let i = 13; i >= 0; i--) {
    const dayStart = new Date();
    dayStart.setUTCHours(0, 0, 0, 0);
    dayStart.setUTCDate(dayStart.getUTCDate() - i);
    const startMs = dayStart.getTime();
    const endMs = startMs + 86400 * 1000;
    const dayUsers = normalizedUsers.filter((u) => u._createdMs >= startMs && u._createdMs < endMs);
    dailyTrend.push({
      date: dayStart.toISOString().slice(0, 10),
      label: dayStart.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }),
      total: dayUsers.length,
      ios: dayUsers.filter((u) => u.platform === 'ios').length,
      android: dayUsers.filter((u) => u.platform === 'android').length,
    });
  }

  return res.status(200).json({
    success: true,
    admin_email: adminUser.email,
    generated_at: new Date().toISOString(),
    analytics_columns_ready: analyticsColumnsReady,
    metrics,
    dailyTrend,
    users: normalizedUsers.map(({ _createdMs, _lastSeenMs, _proUpdatedMs, ...rest }) => rest),
  });
}
