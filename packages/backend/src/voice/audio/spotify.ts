import { searchYouTube, type YouTubeSearchResult } from './youtube.js';

export interface SpotifyTrackInfo {
  id: string;
  title: string;
  artist: string;
  album: string;
  durationMs: number;
  spotifyUrl: string;
  isrc?: string;
}

export interface SpotifyResolvedInput {
  type: 'track' | 'album';
  name: string;
  tracks: SpotifyTrackInfo[];
}

type SpotifyArtist = {
  name?: string;
};

type SpotifyTrackObject = {
  id: string;
  name: string;
  duration_ms?: number;
  artists?: SpotifyArtist[];
  album?: {
    name?: string;
    artists?: SpotifyArtist[];
  };
  external_urls?: {
    spotify?: string;
  };
  external_ids?: {
    isrc?: string;
  };
};

type SpotifyAlbumObject = {
  id: string;
  name: string;
  artists?: SpotifyArtist[];
  external_urls?: {
    spotify?: string;
  };
  tracks?: {
    items?: SpotifyTrackObject[];
    next?: string | null;
  };
};

let cachedToken: {
  token: string;
  expiresAt: number;
} | null = null;

const REQUEST_TIMEOUT_MS = Number(process.env.SPOTIFY_REQUEST_TIMEOUT_MS || 10000);

function parseSpotifyInput(input: string): { type: 'track' | 'album'; id: string } | null {
  const s = String(input || '').trim().split(/\s+/)[0];

  const urlMatch = s.match(
    /^https?:\/\/open\.spotify\.com\/(?:intl-[a-z]{2}\/)?(track|album)\/([A-Za-z0-9]+)(?:\?.*)?$/i,
  );

  if (urlMatch) {
    return {
      type: urlMatch[1].toLowerCase() as 'track' | 'album',
      id: urlMatch[2],
    };
  }

  const uriMatch = s.match(/^spotify:(track|album):([A-Za-z0-9]+)$/i);

  if (uriMatch) {
    return {
      type: uriMatch[1].toLowerCase() as 'track' | 'album',
      id: uriMatch[2],
    };
  }

  return null;
}

function artistNames(artists?: SpotifyArtist[]): string {
  return (artists || [])
    .map((artist) => artist.name || '')
    .filter(Boolean)
    .join(', ');
}

async function fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    return await fetch(url, {
      ...init,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

async function getSpotifyToken(): Promise<string> {
  if (cachedToken && Date.now() < cachedToken.expiresAt - 60000) {
    return cachedToken.token;
  }

  const clientId = process.env.SPOTIFY_CLIENT_ID || '';
  const clientSecret = process.env.SPOTIFY_CLIENT_SECRET || '';

  if (!clientId || !clientSecret) {
    throw new Error('SPOTIFY_CLIENT_ID/SPOTIFY_CLIENT_SECRET missing');
  }

  const auth = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');

  const res = await fetchWithTimeout('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: {
      Authorization: `Basic ${auth}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
    }),
  });

  if (!res.ok) {
    throw new Error(`Spotify token failed: HTTP ${res.status}`);
  }

  const data = (await res.json()) as {
    access_token?: string;
    expires_in?: number;
  };

  if (!data.access_token) {
    throw new Error('Spotify token missing');
  }

  cachedToken = {
    token: data.access_token,
    expiresAt: Date.now() + Number(data.expires_in || 3600) * 1000,
  };

  return cachedToken.token;
}

async function spotifyGet<T>(pathOrUrl: string): Promise<T> {
  const token = await getSpotifyToken();
  const url = pathOrUrl.startsWith('http')
    ? pathOrUrl
    : `https://api.spotify.com/v1${pathOrUrl}`;

  const res = await fetchWithTimeout(url, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
    },
  });

  if (!res.ok) {
    throw new Error(`Spotify API failed: HTTP ${res.status}`);
  }

  return (await res.json()) as T;
}

function toTrackInfo(
  track: SpotifyTrackObject,
  albumName = '',
  fallbackArtist = '',
): SpotifyTrackInfo {
  const artist = artistNames(track.artists) || fallbackArtist || 'Unknown Artist';

  return {
    id: track.id,
    title: track.name || 'Unknown Title',
    artist,
    album: albumName || track.album?.name || '',
    durationMs: Number(track.duration_ms || 0),
    spotifyUrl: track.external_urls?.spotify || `https://open.spotify.com/track/${track.id}`,
    isrc: track.external_ids?.isrc || '',
  };
}

export async function resolveSpotifyInput(input: string): Promise<SpotifyResolvedInput> {
  const parsed = parseSpotifyInput(input);

  if (!parsed) {
    throw new Error('Invalid Spotify URL. Supported: track and album URLs.');
  }

  if (parsed.type === 'track') {
    const track = await spotifyGet<SpotifyTrackObject>(
      `/tracks/${encodeURIComponent(parsed.id)}`,
    );

    const info = toTrackInfo(track);

    return {
      type: 'track',
      name: `${info.artist} - ${info.title}`,
      tracks: [info],
    };
  }

  const album = await spotifyGet<SpotifyAlbumObject>(
    `/albums/${encodeURIComponent(parsed.id)}`,
  );

  const albumName = album.name || '';
  const albumArtist = artistNames(album.artists);
  const tracks: SpotifyTrackInfo[] = [];

  for (const item of album.tracks?.items || []) {
    tracks.push(toTrackInfo(item, albumName, albumArtist));
  }

  let next = album.tracks?.next || null;

  while (next) {
    const page = await spotifyGet<{
      items?: SpotifyTrackObject[];
      next?: string | null;
    }>(next);

    for (const item of page.items || []) {
      tracks.push(toTrackInfo(item, albumName, albumArtist));
    }

    next = page.next || null;
  }

  return {
    type: 'album',
    name: `${albumArtist} - ${albumName}`,
    tracks,
  };
}

function normalizeText(value: string): string {
  return String(value || '')
    .toLowerCase()
    .replace(/[“”"'`´]/g, '')
    .replace(/\(([^)]*)\)/g, ' ')
    .replace(/\[([^\]]*)\]/g, ' ')
    .replace(/[^a-z0-9äöüß]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenize(value: string): string[] {
  return normalizeText(value).split(' ').filter(Boolean);
}

function countTokenHits(haystack: string, tokens: string[]): number {
  const normalized = normalizeText(haystack);
  return tokens.filter((token) => normalized.includes(token)).length;
}

function scoreCandidate(track: SpotifyTrackInfo, candidate: YouTubeSearchResult): number {
  let score = 0;

  const titleNorm = normalizeText(track.title);
  const artistNorm = normalizeText(track.artist);
  const videoTitle = normalizeText(candidate.title);
  const channelTitle = normalizeText(candidate.artist);
  const combined = `${videoTitle} ${channelTitle}`;

  const titleTokens = tokenize(track.title);
  const artistTokens = tokenize(track.artist);

  if (titleNorm && videoTitle.includes(titleNorm)) score += 80;

  score += countTokenHits(videoTitle, titleTokens) * 12;
  score += countTokenHits(videoTitle, artistTokens) * 10;
  score += countTokenHits(channelTitle, artistTokens) * 8;

  if (artistNorm && titleNorm && combined.includes(`${artistNorm} ${titleNorm}`)) score += 40;
  if (artistNorm && titleNorm && combined.includes(`${titleNorm} ${artistNorm}`)) score += 40;

  if (/(official|audio|lyrics|lyric|topic)/.test(combined)) score += 12;
  if (/(live|cover|karaoke|nightcore|slowed|reverb|8d|remix|bootleg)/.test(combined)) score -= 35;
  if (/(reaction|review|tutorial|lesson|drum cover|piano cover)/.test(combined)) score -= 50;

  if (track.durationMs && candidate.duration) {
    const wantedSeconds = Math.round(track.durationMs / 1000);
    const diff = Math.abs(wantedSeconds - candidate.duration);

    if (diff <= 2) score += 35;
    else if (diff <= 5) score += 28;
    else if (diff <= 10) score += 18;
    else if (diff <= 20) score += 8;
    else if (diff >= 90) score -= 45;
    else if (diff >= 45) score -= 25;
  }

  if (artistTokens.length > 0 && countTokenHits(combined, artistTokens) === 0) {
    score -= 45;
  }

  if (channelTitle.includes('topic')) score += 10;

  return score;
}

export async function findBestYouTubeForSpotify(
  track: SpotifyTrackInfo,
): Promise<YouTubeSearchResult & { score: number }> {
  const queries = [
    `${track.artist} - ${track.title}`,
    `${track.artist} ${track.title} official audio`,
    track.album ? `${track.artist} ${track.title} ${track.album}` : '',
    `${track.title} ${track.artist}`,
  ].filter(Boolean);

  const seen = new Map<string, YouTubeSearchResult>();

  for (const query of queries) {
    try {
      const results = await searchYouTube(query, 5);

      for (const result of results) {
        if (result.id && !seen.has(result.id)) {
          seen.set(result.id, result);
        }
      }
    } catch {
      // Try next query.
    }
  }

  const scored = [...seen.values()]
    .map((result) => ({
      ...result,
      score: scoreCandidate(track, result),
    }))
    .sort((a, b) => b.score - a.score);

  if (!scored.length) {
    throw new Error('No YouTube match found');
  }

  if (scored[0].score < 20) {
    throw new Error(`No reliable YouTube match found for ${track.artist} - ${track.title}`);
  }

  return scored[0];
}
