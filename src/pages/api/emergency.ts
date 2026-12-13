import type { APIRoute } from 'astro';
import { dedupeFetch, edgeCacheHeaders } from '../../lib/cache';
import { BROWSER_UA } from '../../lib/ua';
import { parseChileLocal } from '../../lib/chile-time';

interface ChileanEarthquake {
  Fecha: string;
  Profundidad: string;
  Magnitud: string;
  RefGeografica: string;
  FechaUpdate: string;
}

interface BoostrEarthquake {
  date: string;
  hour: string;
  place: string;
  magnitude: string;
  depth: string;
  latitude: string;
  longitude: string;
  image: string;
  info: string;
}

interface USGSEarthquake {
  id: string;
  properties: {
    mag: number;
    place: string;
    time: number;
    url: string;
  };
  geometry: {
    coordinates: [number, number, number];
  };
}

interface EmergencyItem {
  id: string;
  type: 'earthquake' | 'alert';
  title: string;
  description: string;
  time: number;
  url: string;
  severity: 'low' | 'moderate' | 'high' | 'critical';
  mag?: number;
  place?: string;
  depth?: number;
  lat?: number;
  lon?: number;
}

type EarthquakeSource = 'gael' | 'boostr' | 'usgs';

const MIN_MAGNITUDE = 1.0;

// Alertas SENAPRED no expiran explícitamente en el feed de Telegram, pero una alerta
// de hace 2 días ya no es "vigente". Mostrar solo las últimas 24h evita stale datos previos.
const ALERT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function getSeverity(mag: number): 'low' | 'moderate' | 'high' | 'critical' {
  if (mag >= 6) return 'critical';
  if (mag >= 5) return 'high';
  if (mag >= 4) return 'moderate';
  return 'low';
}

// Gael/Boostr send "Fecha" as Chile local time with no offset; Workers run UTC,
// so a naive parse would shift every sismo by the TZ offset (looks "stale" by ~4h).
// parseChileLocal lives in src/lib/chile-time.ts (shared with the client so both
// attach coordinates by the exact same epoch).

async function fetchGael(): Promise<{ items: EmergencyItem[]; ok: boolean }> {
  try {
    const chileRes = await fetch('https://api.gael.cloud/general/public/sismos', {
      signal: AbortSignal.timeout(10000),
    });
    if (!chileRes.ok) throw new Error(`API returned ${chileRes.status}`);
    const chileData = await chileRes.json() as ChileanEarthquake[];
    const filteredData = chileData.filter(eq => parseFloat(eq.Magnitud) >= MIN_MAGNITUDE);
    filteredData.sort((a, b) => parseChileLocal(b.Fecha) - parseChileLocal(a.Fecha));

    const items: EmergencyItem[] = [];
    for (const eq of filteredData.slice(0, 10)) {
      const mag = parseFloat(eq.Magnitud);
      const depth = parseFloat(eq.Profundidad);
      items.push({
        id: `${eq.Fecha}-${eq.RefGeografica}`,
        type: 'earthquake',
        title: `M ${mag.toFixed(1)} — ${eq.RefGeografica}`,
        description: `${eq.RefGeografica}. Profundidad: ${depth} km.`,
        time: parseChileLocal(eq.Fecha),
        url: '',
        severity: getSeverity(mag),
        mag, place: eq.RefGeografica, depth,
      });
    }
    return { items, ok: true };
  } catch (err) {
    console.error('Emergency: Gael Cloud API fetch failed:', err);
    return { items: [], ok: false };
  }
}

// Gael sends no coordinates; prefer matching CSN's own Boostr records first.
function attachCoordinates(
  targets: EmergencyItem[],
  candidates: Array<{ time: number; mag: number; lat: number; lon: number }>,
): boolean {
  const tolerance = 10 * 60 * 1000;
  let matched = false;
  for (const it of targets) {
    if (it.time == null || it.lat != null) continue;
    const exact = candidates.find((c) => c.time === it.time);
    const near = exact ?? candidates
      .filter((c) => Math.abs(c.time - it.time) <= tolerance)
      .sort((a, b) => {
        const distance = (c: { time: number; mag: number }) =>
          Math.abs(c.time - it.time) + Math.abs(c.mag - (it.mag ?? 0)) * 60_000;
        return distance(a) - distance(b);
      })[0];
    if (near) {
      it.lat = near.lat;
      it.lon = near.lon;
      matched = true;
    }
  }
  return matched;
}

async function fetchBoostr(): Promise<{ items: EmergencyItem[]; ok: boolean }> {
  try {
    const res = await fetch('https://api.boostr.cl/earthquakes/recent.json', {
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`API returned ${res.status}`);
    const json = await res.json();
    if (json.status !== 'success' || !Array.isArray(json.data)) throw new Error('Boostr: invalid response');
    const data = json.data as BoostrEarthquake[];

    const items: EmergencyItem[] = [];
    for (const eq of data) {
      const mag = parseFloat(eq.magnitude);
      if (isNaN(mag) || mag < MIN_MAGNITUDE) continue;
      const depth = parseFloat(eq.depth.replace(' km', ''));
      const time = parseChileLocal(`${eq.date} ${eq.hour}`);
      if (isNaN(time)) continue;
      const lat = parseFloat(eq.latitude);
      const lon = parseFloat(eq.longitude);
      items.push({
        id: `${eq.date}-${eq.hour}-${eq.place}`,
        type: 'earthquake',
        title: `M ${mag.toFixed(1)} — ${eq.place}`,
        description: `${eq.place}. Profundidad: ${depth} km.`,
        time, url: eq.info || '',
        severity: getSeverity(mag),
        mag, place: eq.place, depth,
        ...(isNaN(lat) || isNaN(lon) ? {} : { lat, lon }),
      });
    }
    items.sort((a, b) => b.time - a.time);
    return { items: items.slice(0, 25), ok: true };
  } catch (err) {
    console.error('Emergency: Boostr API fetch failed:', err);
    return { items: [], ok: false };
  }
}

async function fetchUSGS(): Promise<{ items: EmergencyItem[]; ok: boolean }> {
  try {
    const res = await fetch(
      'https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/2.5_day.geojson',
      { signal: AbortSignal.timeout(10000) }
    );
    if (!res.ok) throw new Error(`API returned ${res.status}`);
    const data = await res.json() as { features: Array<{ properties: USGSEarthquake['properties']; geometry: USGSEarthquake['geometry']; id: string }> };
    const items: EmergencyItem[] = data.features
      .filter(f => {
        const place = f.properties.place || '';
        return (f.properties.mag >= MIN_MAGNITUDE) &&
               (place.toLowerCase().includes('chile') || place.toLowerCase().includes('south america'));
      })
      .slice(0, 20)
      .map(f => ({
        id: f.id,
        type: 'earthquake' as const,
        title: `M ${f.properties.mag.toFixed(1)} — ${f.properties.place}`,
        description: f.properties.place,
        time: f.properties.time,
        url: f.properties.url,
        severity: getSeverity(f.properties.mag),
        mag: f.properties.mag,
        place: f.properties.place,
        depth: f.geometry.coordinates[2],
        lat: f.geometry.coordinates[1],
        lon: f.geometry.coordinates[0],
      }));
    return { items, ok: true };
  } catch (err) {
    console.error('Emergency: USGS API fetch failed:', err);
    return { items: [], ok: false };
  }
}

// Strip emoji, hashtags, and the repeated "SENAPREDInforma ¡ATENCIÓN!" boilerplate
function stripBoilerplate(text: string): string {
  return text
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '')
    .replace(/#?SENAPREDInforma|#\w+|¡ATENCIÓN!/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

// Cut at a word boundary so we never end mid-word (max chars, no trailing spaces/commas)
function cutAtWord(text: string, max: number): string {
  if (text.length <= max) return text.trim().replace(/[,\s]+$/, '');
  return text.slice(0, max).split(' ').slice(0, -1).join(' ').replace(/[,\s]+$/, '');
}

// Trim long post → readable model title
function compactAlert(text: string): string {
  const clean = stripBoilerplate(text);
  const region = clean.match(/(?:de la |del |de )?Regi[oó]n(?: del? | de la | )?[^\s.,;]+(?: [^\s.,;]+){0,2}/i);
  const regionStr = region ? `. ${region[0].trim()}` : '';
  const core = cutAtWord(clean.split(/(?=Regi[oó]n)/i)[0], 140);
  const joined = `${core}${regionStr}`.replace(/\s{2,}/g, ' ').replace(/\.\.+/g, '.').trim();
  return cutAtWord(joined, 170);
}

// Keyword → severity: SAE alerts escalate by urgency
function senapredSeverity(text: string): 'low' | 'moderate' | 'high' | 'critical' {
  const t = text.toLowerCase();
  if (/desborde|aluvión|aluvin|\bevacuar\b|evacue|evacuación/i.test(t)) return 'critical';
  if (/crecida|incendio|sae|alerta/.test(t)) return 'high';
  if (/preventiv|revision|monitoreo/.test(t)) return 'moderate';
  return 'low';
}

// SENAPRED alerts are scraped from Telegram's public preview (t.me/s/SenapredChile)
// and rendered separately from the earthquake chain: Telegram is the official live
// SAE feed. The CREF events page would require AWS AppSync Cognito/SigV4, which is
// fragile to reimplement, so we rely on the Telegram feed instead.
async function fetchSenapred(): Promise<{ items: EmergencyItem[]; ok: boolean }> {
  let okFlag = false;
  const run = async (): Promise<EmergencyItem[]> => {
    try {
      const res = await fetch('https://t.me/s/SenapredChile', {
        headers: { 'user-agent': BROWSER_UA },
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) throw new Error(`Telegram returned ${res.status}`);
      okFlag = true;
      const html = await res.text();

    // t.me web preview: each post is a <div class="tgme_widget_message_wrap"> wrapper
    const items: EmergencyItem[] = [];

    // ponytail: split on the post wrapper marker, then read its data-post/<time>/text
    const parts = html.split(/(?=<div class="tgme_widget_message_wrap js-widget_message_wrap">)/g).slice(1);
    for (const part of parts) {
      const postMatch = part.match(/data-post="SenapredChile\/(\d+)"/);
      if (!postMatch) continue;
      const timeMatch = part.match(/<time datetime="([^"]+)"/);
      const textMatch = part.match(/<div class="tgme_widget_message_text js-message_text"[^>]*>([\s\S]*?)<\/div>/);
      if (!timeMatch || !textMatch) continue;

      const time = Date.parse(timeMatch[1]);
      const raw = textMatch[1]
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<[^>]+>/g, '')
        .replace(/&#\d+;/g, (m) => String.fromCharCode(Number(m.slice(2, -1))))
        .replace(/&(\w+);/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (!raw) continue;

      // only surface actionable emergency posts, not streams/links
      if (!/SENAPREDInforma|SAE|evacu|evite|desborde|crecida|atención|alerta/i.test(raw)) continue;

      items.push({
        id: `senapred-${postMatch[1]}`,
        type: 'alert',
        title: compactAlert(raw),
        description: stripBoilerplate(raw).slice(0, 240),
        time: time || Date.now(),
        url: `https://t.me/SenapredChile/${postMatch[1]}`,
        severity: senapredSeverity(raw),
      });
    }

    items.sort((a, b) => b.time - a.time);
    const now = Date.now();
    return items.filter(a => now - a.time <= ALERT_MAX_AGE_MS).slice(0, 12);
    } catch (err) {
      console.error('Emergency: SENAPRED Telegram fetch failed:', err);
      return [];
    }
  };

  // ponytail: a transient Telegram hiccup must not cache senapred: [] for 5 min — retry once.
  // Si Telegram respondió (okFlag) pero no hay alertas recientes, no se reintenta:
  // un día sin alertas es un resultado válido y el reintento duplicaba la latencia.
  const first = await run();
  const items = first.length > 0 || okFlag ? first : await run();
  return { items, ok: okFlag };
}

export const GET: APIRoute = async () => {
  const { items, senapred, error, senapredError, source, coordinateSources } = await dedupeFetch<{
    items: EmergencyItem[];
    senapred: EmergencyItem[];
    error: boolean;
    senapredError: boolean;
    source: string | null;
    coordinateSources: EarthquakeSource[];
  }>('emergency', async () => {
    // Las fuentes son independientes: se piden a la vez. Antes iban en cadena
    // (Gael → Boostr → USGS → Telegram) y un arranque en frío sumaba la latencia
    // de todas, dejando el bloque de Emergencia en skeleton varios segundos.
    const [gael, boostr, senapred] = await Promise.all([
      fetchGael(),
      fetchBoostr(),
      fetchSenapred(), // independiente: SAE alerts (telegram oficial), no sismos
    ]);

    // error solo si TODAS las fuentes fallaron (HTTP/parse), no si un feed
    // legítimamente devuelve vacío — eso sería "no hay sismos", no un fallo de carga.
    let result = gael.items;
    let sourcesOk = gael.ok;
    let source: string | null = null;
    const coordinateSources = new Set<EarthquakeSource>();

    if (result.length > 0) {
      source = 'gael';
      const boostrCandidates = boostr.items
        .filter((item) => item.lat != null && item.lon != null)
        .map((item) => ({ time: item.time, mag: item.mag!, lat: item.lat!, lon: item.lon! }));
      if (attachCoordinates(result, boostrCandidates)) coordinateSources.add('boostr');

      // Boostr can be reachable but omit or lag individual CSN events. Use USGS
      // only for those unmatched events, preserving Boostr's coordinates when present.
      const missingCoordinates = result.filter((item) => item.lat == null || item.lon == null);
      if (missingCoordinates.length > 0) {
        const usgs = await fetchUSGS();
        sourcesOk = sourcesOk || usgs.ok;
        const usgsCandidates = usgs.items
          .filter((item) => item.lat != null && item.lon != null && item.mag != null)
          .map((item) => ({ time: item.time, mag: item.mag!, lat: item.lat!, lon: item.lon! }));
        if (attachCoordinates(missingCoordinates, usgsCandidates)) coordinateSources.add('usgs');
      }
    } else {
      result = boostr.items;
      sourcesOk = sourcesOk || boostr.ok;
      if (result.length > 0) source = 'boostr';
      else {
        const usgs = await fetchUSGS();
        result = usgs.items;
        sourcesOk = sourcesOk || usgs.ok;
        if (result.length > 0) source = 'usgs';
      }
    }
    // Most recent first so the latest event is always visible (matches senapred ordering)
    result.sort((a, b) => b.time - a.time);
    return {
      items: result.slice(0, 10),
      senapred: senapred.items,
      error: !sourcesOk,
      senapredError: !senapred.ok,
      source,
      coordinateSources: [...coordinateSources],
    };
  });

  return new Response(JSON.stringify({ items, senapred, error, senapredError, source, coordinateSources }), {
    headers: edgeCacheHeaders(300),
  });
};
