import * as path from 'path';
import * as fs from 'fs';
import { spawn, ChildProcess } from 'child_process';
import { app } from 'electron';
import {
  VideoMetadata,
  VideoFormat,
  DownloadOptions,
  DownloadProgress,
  SupportedPlatform,
} from '../types/ipc';
import { getSettings } from './settingsService';
import { getPlatformHandler } from './platformHandler';

/* ── Cached Cookie Configuration ──────────────────────── */
let cachedCookieArgs: string[] = [];

/* ── Facebook URL detection ───────────────────────────── */

function isFacebookUrl(url: string): boolean {
  return /facebook\.com|fb\.watch|fb\.com/i.test(url);
}


/* ── Binary path resolution ───────────────────────────── */

function getBundledAssetPath(filename: string): string {
  const isDev = process.env.NODE_ENV === 'development';
  if (isDev) {
    // In development: assets/ is at the project root
    return path.join(process.cwd(), 'assets', filename);
  } else {
    // In production: extraResources puts assets/ next to app.asar
    return path.join(process.resourcesPath, 'assets', filename);
  }
}

function getUserDataBinaryPath(filename: string): string {
  // Store binaries in a standard subdirectory within userData
  const binDir = path.join(app.getPath('userData'), 'bin');
  if (!fs.existsSync(binDir)) {
    fs.mkdirSync(binDir, { recursive: true });
  }
  return path.join(binDir, filename);
}

function ensureBinaryExists(filename: string): string {
  const userDataPath = getUserDataBinaryPath(filename);
  
  if (!fs.existsSync(userDataPath)) {
    const bundledPath = getBundledAssetPath(filename);
    if (!fs.existsSync(bundledPath)) {
      throw new Error(`Bundled base binary not found at: ${bundledPath}`);
    }
    
    // Copy the read-only bundled binary to the writable userData runtime path
    console.log(`[ytDlpService] Cloning ${filename} to userData for execution: ${userDataPath}`);
    fs.copyFileSync(bundledPath, userDataPath);
  }
  
  return userDataPath;
}

export function getYtDlpPath(): string {
  return getUserDataBinaryPath('yt-dlp.exe');
}

function ensureYtDlpExists(): string {
  return ensureBinaryExists('yt-dlp.exe');
}

export function ensureFFmpegExists(): string {
  return ensureBinaryExists('ffmpeg.exe');
}

/* ── Helper: format seconds to MM:SS or HH:MM:SS ─────── */

function formatDuration(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${m}:${String(s).padStart(2, '0')}`;
}

/* ── Helper: map quality label from resolution ────────── */

function getQualityLabel(height: number | null): string {
  if (!height) return 'audio';
  if (height >= 2160) return '2160p';
  if (height >= 1440) return '1440p';
  if (height >= 1080) return '1080p';
  if (height >= 720)  return '720p';
  if (height >= 480)  return '480p';
  if (height >= 360)  return '360p';
  if (height >= 240)  return '240p';
  return '144p';
}

/* ── Spawn helper: run yt-dlp and collect stdout ──────── */

function runYtDlp(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const ytDlpPath = ensureYtDlpExists();
    const ffmpegPath = ensureFFmpegExists();

    // Inject --ffmpeg-location so yt-dlp uses our bundled FFmpeg
    const fullArgs = ['--ffmpeg-location', path.dirname(ffmpegPath), ...args];

    console.log(`[ytDlpService] Spawning yt-dlp: ${ytDlpPath}`);
    console.log(`[ytDlpService] FFmpeg location: ${path.dirname(ffmpegPath)}`);
    console.log(`[ytDlpService] Arguments: ${fullArgs.join(' ')}`);
    
    // Force UTF-8 so JSON parsing doesn't break on Unicode characters (e.g. Vietnamese)
    const proc = spawn(ytDlpPath, fullArgs, { 
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' }
    });

    let stdout = '';
    let stderr = '';

    proc.stdout.on('data', (data: Buffer) => {
      stdout += data.toString();
      console.log(`[ytDlpService] Received stdout chunk (${data.length} bytes)`);
    });
    proc.stderr.on('data', (data: Buffer) => { stderr += data.toString(); });

    proc.on('close', (code) => {
      console.log(`[ytDlpService] Process exited with code ${code}`);
      if (code === 0) {
        console.log(`[ytDlpService] Total stdout: ${stdout.length} bytes`);
        resolve(stdout.trim());
      } else {
        console.error(`[ytDlpService] stderr output: ${stderr.trim()}`);
        reject(new Error(`yt-dlp exited with code ${code}: ${stderr.trim()}`));
      }
    });

    proc.on('error', (err) => {
      console.error(`[ytDlpService] Spawn error: ${err.message}`);
      reject(new Error(`Failed to spawn yt-dlp: ${err.message}`));
    });
  });
}

/* ── Shared output parser ─────────────────────────────── */

/**
 * Parses raw yt-dlp JSON (-J) output into VideoMetadata entries.
 * Shared by both the Facebook branch and the generic fallback chain
 * so the mapping logic is never duplicated.
 */
function parseYtDlpOutput(
  raw: string,
  platform: SupportedPlatform | undefined,
  cleanUrl: string,
): { results: VideoMetadata[]; warnings: string[] } {
  const data = JSON.parse(raw);

  let entries: any[] = [];
  if (data._type === 'playlist' || data.entries) {
    entries = data.entries || [];
  } else {
    entries = [data];
  }

  const warnings: string[] = [];

  const results: VideoMetadata[] = entries
    .map((entry: any) => {
      let rawTitle =
        entry.title ||
        entry.track ||
        entry.fulltitle ||
        entry.alt_title ||
        entry.display_id ||
        'Untitled Track';

      if (rawTitle === 'Unknown Title') {
        rawTitle = 'Untitled Track';
      }

      if (platform === 'soundcloud') {
        console.log(
          `[ytDlpService] SC entry → id: ${entry.id}, title: "${rawTitle}", ` +
          `has_thumbnail: ${!!(entry.thumbnail || entry.artwork_url)}`,
        );
      }

      if (
        !entry ||
        !entry.id ||
        rawTitle === '[Deleted video]' ||
        rawTitle === '[Private video]'
      ) {
        warnings.push(
          `Skipped unavailable or private track in playlist (id: ${entry?.id || 'unknown'})`,
        );
        return null;
      }

      const thumbnail =
        entry.thumbnail ||
        entry.artwork_url ||
        (entry.thumbnails && entry.thumbnails.length > 0
          ? entry.thumbnails[entry.thumbnails.length - 1]?.url
          : '') ||
        '';

      let entryUrl: string;
      if (entry.webpage_url) {
        entryUrl = entry.webpage_url;
      } else if (entry.url && entry.url.startsWith('http')) {
        entryUrl = entry.url;
      } else if (platform === 'youtube' && entry.id) {
        entryUrl = `https://www.youtube.com/watch?v=${entry.id}`;
      } else {
        entryUrl = cleanUrl;
      }

      const formats: VideoFormat[] = (entry.formats || [])
        .filter((f: any) => f.ext !== 'mhtml')
        .map((f: any) => ({
          formatId: f.format_id || '',
          ext: f.ext || '',
          resolution: f.resolution || (f.height ? `${f.width}x${f.height}` : 'audio only'),
          qualityLabel: getQualityLabel(f.height || null),
          filesize: f.filesize || f.filesize_approx || null,
          vcodec: f.vcodec || 'none',
          acodec: f.acodec || 'none',
        }));

      return {
        id: entry.id || '',
        url: entryUrl,
        title: rawTitle,
        thumbnail,
        duration: entry.duration || 0,
        durationFormatted: formatDuration(entry.duration || 0),
        uploader: entry.uploader || entry.channel || entry.artist || 'Unknown',
        platform: platform || 'youtube',
        formats,
      };
    })
    .filter(Boolean) as VideoMetadata[];

  return { results, warnings };
}

/* ── Facebook auth-error classifier ───────────────────────────── */

/**
 * Returns true when yt-dlp stderr/message text indicates a Facebook
 * authentication requirement rather than a generic network or parse error.
 */
function isFacebookAuthError(msg: string): boolean {
  const m = msg.toLowerCase();
  return (
    m.includes('not logged in') ||
    m.includes('login required') ||
    m.includes('checkpoint_required') ||
    m.includes('checkpoint required') ||
    m.includes('content not available') ||
    m.includes("this content isn't available") ||
    m.includes('you must log in') ||
    m.includes('[private video]') ||
    // Catch-all: any reference to login inside a Facebook-specific exit
    (m.includes('facebook') && m.includes('login'))
  );
}

export async function fetchVideoInfo(url: string, platform?: SupportedPlatform): Promise<{ data: VideoMetadata[], warnings: string[] }> {
  console.log(`[ytDlpService] fetchVideoInfo started for URL: ${url} (platform: ${platform || 'unknown'})`);

  const settings = getSettings();
  const handler = getPlatformHandler(platform);

  // Sanitize URL via platform handler
  const cleanUrl = handler.sanitizeUrl(url);
  const playlistArgs = handler.getExtractArgs(cleanUrl);

  /* ── Facebook: dedicated auth path (bypasses generic cookie chain) ── */
  if (isFacebookUrl(cleanUrl)) {
    // Lazy import avoids circular dependency:
    // facebookSessionManager → getYtDlpPath (ytDlpService)
    // ytDlpService → facebookSessionManager
    const { facebookSessionManager } = await import('./facebookSessionManager');
    const fbCookieArgs = await facebookSessionManager.getWorkingCookieArgs();

    // Two candidates: with auth (if available), then unauthenticated fallback
    const fbCandidates: string[][] = [];
    if (fbCookieArgs.length > 0) {
      fbCandidates.push(fbCookieArgs);
    }
    fbCandidates.push([]); // always try without auth as last resort

    const hasAuth = fbCookieArgs.length > 0;
    let firstFbError: any = null;

    for (const [i, cookieArgs] of fbCandidates.entries()) {
      const logLabel = cookieArgs.length ? cookieArgs.join(' ') : 'No cookies';
      console.log(`[ytDlpService] Facebook fetch attempt using: [${logLabel}]`);

      try {
        const raw = await runYtDlp([
          ...cookieArgs,
          '-J',
          ...playlistArgs,
          '--no-warnings',
          '--sleep-interval', '1',
          cleanUrl,
        ]);

        const { results, warnings } = parseYtDlpOutput(raw, platform, cleanUrl);

        if (results.length === 0) {
          throw new Error('No accessible videos found. All tracks were skipped.');
        }

        console.log(`[ytDlpService] Facebook fetch succeeded: ${results.length} item(s)`);
        return { data: results, warnings };
      } catch (err: any) {
        firstFbError ??= err;
        const msg = err.message;

        // Rate-limit / HTTP 429 — surface a clear message, NOT the auth prompt
        if (
          msg.toLowerCase().includes('rate') ||
          msg.toLowerCase().includes('429') ||
          msg.toLowerCase().includes('too many requests')
        ) {
          throw new Error('Facebook rate limit hit. Please wait a moment and try again.');
        }

        // Auth signal on the FIRST attempt only (the logged-in one if we have cookies).
        // The no-cookie fallback after a logged-in failure always "needs login" for
        // private content — classifying it would hide the real error behind a login prompt.
        if (i === 0 && isFacebookAuthError(msg)) {
          throw new Error('FACEBOOK_AUTH_REQUIRED: ' + msg);
        }

        // Other errors → try next candidate
        console.warn(`[ytDlpService] Facebook attempt failed (${logLabel}): ${msg}`);
      }
    }

    const firstMsg = firstFbError?.message || 'Unknown error';
    if (hasAuth) {
      // Logged in but yt-dlp still failed — show the logged-in attempt's real error.
      throw new Error(
        `Facebook download failed even with your login (${firstMsg}). ` +
        'Update yt-dlp in Settings, or log out and log in to Facebook again.',
      );
    }
    throw new Error('FACEBOOK_AUTH_REQUIRED: All auth attempts failed. ' + firstMsg);
  }

  /* ── YouTube / SoundCloud: existing generic cookie chain ── */
  let candidateArgs: string[][] = [];

  // 1. Cached successful arguments
  if (cachedCookieArgs.length > 0) {
    candidateArgs.push(cachedCookieArgs);
  }

  // 2. User-selected option
  if (settings.cookieSource !== 'none' && settings.cookieSource !== 'auto') {
    if (settings.cookieSource === 'file' && settings.cookieFilePath) {
      candidateArgs.push(['--cookies', settings.cookieFilePath]);
    } else {
      // yt-dlp format: BROWSER::PROFILE_NAME (double colon separates browser and profile)
      const profileName = settings.cookieProfile || 'Default';
      candidateArgs.push(['--cookies-from-browser', `${settings.cookieSource}::${profileName}`]);
    }
  }

  // 3. Fallbacks — only try browsers that are actually installed
  const fallbacks: string[][] = [
    [], // Baseline (no cookies) — always try first
  ];

  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || '';
    const appData = process.env.APPDATA || '';

    // Chrome — yt-dlp format: chrome::ProfileDir
    const chromeUserData = path.join(localAppData, 'Google', 'Chrome', 'User Data');
    if (fs.existsSync(chromeUserData)) {
      fallbacks.push(['--cookies-from-browser', 'chrome::Default']);
      if (fs.existsSync(path.join(chromeUserData, 'Profile 1'))) {
        fallbacks.push(['--cookies-from-browser', 'chrome::Profile 1']);
      }
      if (fs.existsSync(path.join(chromeUserData, 'Profile 2'))) {
        fallbacks.push(['--cookies-from-browser', 'chrome::Profile 2']);
      }
    }

    // Edge
    const edgeUserData = path.join(localAppData, 'Microsoft', 'Edge', 'User Data');
    if (fs.existsSync(edgeUserData)) {
      fallbacks.push(['--cookies-from-browser', 'edge::Default']);
    }

    // Firefox (no profile dir needed — yt-dlp auto-detects)
    const firefoxProfiles = path.join(appData, 'Mozilla', 'Firefox', 'Profiles');
    if (fs.existsSync(firefoxProfiles)) {
      fallbacks.push(['--cookies-from-browser', 'firefox']);
    }
  } else {
    // Non-Windows: keep original fallbacks for compatibility
    fallbacks.push(
      ['--cookies-from-browser', 'chrome::Default'],
      ['--cookies-from-browser', 'edge::Default'],
      ['--cookies-from-browser', 'firefox'],
    );
  }

  candidateArgs.push(...fallbacks);

  // Remove duplicate argument sets
  const uniqueCandidates: string[][] = [];
  const seenStr = new Set<string>();
  for (const args of candidateArgs) {
    const key = args.join('|');
    if (!seenStr.has(key)) {
      seenStr.add(key);
      uniqueCandidates.push(args);
    }
  }

  let lastError: any = null;
  // Track the first content-related error separately from cookie infrastructure errors.
  // This way, if baseline fails with a real YouTube error (e.g. "sign in required"),
  // but subsequent cookie attempts fail with "could not copy database",
  // we surface the meaningful content error instead of the cookie error.
  let firstContentError: any = null;

  for (let i = 0; i < uniqueCandidates.length; i++) {
    const cookieArgs = uniqueCandidates[i];
    const logLabel = cookieArgs.length ? cookieArgs.join(' ') : 'No cookies';
    console.log(`[ytDlpService] Info attempt ${i + 1}/${uniqueCandidates.length} using args: [${logLabel}]`);

    try {
      const raw = await runYtDlp([
        ...cookieArgs,
        '-J',
        ...playlistArgs,
        '--no-warnings',
        cleanUrl,
      ]);

      console.log(`[ytDlpService] Raw JSON received, parsing...`);

      // We succeeded! Cache this cookie config so we don't repeat the loop
      if (cookieArgs.join('|') !== cachedCookieArgs.join('|')) {
        console.log(`[ytDlpService] Caching successful cookie args for future use.`);
        cachedCookieArgs = cookieArgs;
      }

      const { results, warnings } = parseYtDlpOutput(raw, platform, cleanUrl);
      console.log(`[ytDlpService] Parsed data: ${results.length} item(s)`);

      if (results.length === 0) {
        throw new Error('No accessible videos found in the specific URL/Playlist. All tracks were skipped.');
      }

      return { data: results, warnings };
    } catch (err: any) {
      console.warn(`[ytDlpService] Attempt ${i + 1} failed: ${err.message}`);
      lastError = err;

      // Classify the error
      const msg = err.message.toLowerCase();

      // Cookie infrastructure errors — these mean "this browser can't provide cookies",
      // NOT "the video itself is inaccessible". Always retry with next candidate.
      const isCookieInfraError =
        msg.includes('could not find') ||
        msg.includes('could not copy') ||
        msg.includes('failed to decrypt') ||
        msg.includes('dpapi') ||
        msg.includes('no cookies were found') ||
        msg.includes('could not read') ||
        msg.includes('cookies database');

      if (isCookieInfraError) {
        console.log(`[ytDlpService] Cookie infrastructure error, trying next candidate...`);
        continue; // Always skip to next — this is not a content error
      }

      // Content/auth errors — the video exists but needs auth or is restricted
      if (!firstContentError) {
        firstContentError = err;
      }

      const isRecoverable =
        msg.includes('bot') ||
        msg.includes('sign in') ||
        msg.includes('locked') ||
        msg.includes('403') ||
        msg.includes('429') ||
        msg.includes('http error') ||
        msg.includes('unable to extract') ||
        msg.includes('permission denied');

      if (!isRecoverable) {
        console.warn(`[ytDlpService] Non-recoverable error pattern detected, breaking retry loop.`);
        break;
      }
    }
  }

  // If we reach here, all fallbacks failed.
  // Prefer the first content error (the real problem) over cookie infra errors.
  const bestError = firstContentError || lastError;
  const errMsg = bestError?.message || 'Unknown processing error';
  let friendlyMsg = 'An unexpected error occurred while fetching video info.';
  const lowerMsg = errMsg.toLowerCase();

  // Try to parse the error message to give helpful UX
  if (lowerMsg.includes('locked')) {
    friendlyMsg = 'Your browser database is locked. Please close your browser and try again.';
  } else if (lowerMsg.includes('bot') || lowerMsg.includes('sign in') || lowerMsg.includes('403') || lowerMsg.includes('429')) {
    friendlyMsg = 'YouTube bot detection triggered or login required. Please close your browser and try again. Make sure you are logged into YouTube.';
  } else if (lowerMsg.includes('unable to extract')) {
    friendlyMsg = 'YouTube structure changed or video is restricted. Check your cookie settings.';
  } else if (lowerMsg.includes('could not find') && lowerMsg.includes('cookies')) {
    friendlyMsg = 'No supported browser with cookies found. Please install Chrome, Edge, or Firefox and log in to the target site, or set a cookie source in Settings.';
  } else if (lowerMsg.includes('could not copy') || lowerMsg.includes('failed to decrypt') || lowerMsg.includes('dpapi')) {
    friendlyMsg = 'Could not read browser cookies (browser encryption prevents access). Try closing your browser completely, or use a cookies.txt file in Settings.';
  } else {
    friendlyMsg = `Failed with: ${errMsg.substring(0, 200)}`;
  }

  // Clear cache if we failed completely, so next URL tries afresh
  cachedCookieArgs = [];
  throw new Error(friendlyMsg);
}

/* ── PUBLIC: Download video/audio ─────────────────────── */

export interface DownloadHandle {
  proc: ChildProcess;
  promise: Promise<string>;
}

/**
 * Start a download and return both the ChildProcess (for cancellation)
 * and a Promise that resolves to the output file path.
 */
export async function downloadVideo(
  options: DownloadOptions,
  onProgress: (progress: DownloadProgress) => void,
): Promise<DownloadHandle> {
  const ytDlpPath = ensureYtDlpExists();
  const ffmpegPath = ensureFFmpegExists();

  // Determine output directory
  const outputDir = options.outputDir || app.getPath('downloads');
  // Use custom file name if provided, otherwise default to video title
  // ALWAYS use %(title)s — each task targets a single track URL (playlists are split during fetch)
  // Facebook: private videos are all titled "Facebook", so add the video ID. Otherwise yt-dlp sees the
  // first file, skips the rest as "already downloaded" and still exits 0 (reported as completed).
  // Title is capped at 200 chars so the ID suffix cannot push the name past the 255-char limit.
  const defaultName = isFacebookUrl(options.url)
    ? '%(title).200s [%(id)s].%(ext)s'
    : '%(title)s.%(ext)s';
  const fileNamePart = options.customFileName
    ? `${options.customFileName}.%(ext)s`
    : defaultName;
  const outputTemplate = path.join(outputDir, fileNamePart);

  // Pre-compute expected output path from known data (avoids yt-dlp stdout encoding issues)
  const ext = options.format === 'mp3' ? 'mp3' : 'mp4';
  const expectedFilePath = options.customFileName
    ? path.join(outputDir, `${options.customFileName}.${ext}`)
    : ''; // If no custom name, we'll have to rely on yt-dlp stdout

  // Determine effective cookie args — Facebook gets its own auth strategy
  let effectiveCookieArgs: string[] = [...cachedCookieArgs];

  if (isFacebookUrl(options.url)) {
    // Lazy import avoids circular dependency with facebookSessionManager
    const { facebookSessionManager } = await import('./facebookSessionManager');
    effectiveCookieArgs = await facebookSessionManager.getWorkingCookieArgs();
    console.log(`[ytDlpService] Facebook download using cookie args: [${effectiveCookieArgs.join(' ') || 'none'}]`);
  }

  // Build yt-dlp arguments
  const args: string[] = [
    '--ffmpeg-location', path.dirname(ffmpegPath),
    ...effectiveCookieArgs, // Apply cookie args (Facebook-specific or cached generic)
    '--no-playlist',        // Each task is a single track/video — never download the entire playlist
    '--no-warnings',
    '--newline',            // ensures progress lines are newline-separated
    '-o', outputTemplate,
  ];

  // Facebook rate-limiting: avoid triggering their throttle/ban
  if (isFacebookUrl(options.url)) {
    args.push('--sleep-interval', '1', '--max-sleep-interval', '3');
  }

  if (options.platform === 'soundcloud' || options.format === 'mp3') {
    // Extract audio as MP3 (Forced for SoundCloud, optional for YouTube)
    args.push(
      '-x',                       // extract audio
      '--audio-format', 'mp3',
      '--audio-quality', '0',     // best quality
    );
  } else {
    // Download video as MP4
    if (options.quality === 'best') {
      args.push(
        '-f', 'bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/best',
        '--merge-output-format', 'mp4',
      );
    } else {
      const qualityHeight = options.quality.replace('p', '');
      args.push(
        '-f', `bestvideo[height<=${qualityHeight}][ext=mp4]+bestaudio[ext=m4a]/best[height<=${qualityHeight}][ext=mp4]/best`,
        '--merge-output-format', 'mp4',
      );
    }
  }

  args.push(options.url);

  console.log(`[ytDlpService] Spawning: ${ytDlpPath} ${args.join(' ')}`);
  console.log(`[ytDlpService] Expected output: ${expectedFilePath || '(will parse from stdout)'}`);

  // Force UTF-8 so the destination string preserves Unicode instead of ? fallback
  const proc = spawn(ytDlpPath, args, { 
    windowsHide: true,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8' }
  });

  const promise = new Promise<string>((resolve, reject) => {
    let lastFilePath = '';

    proc.stdout.on('data', (data: Buffer) => {
      const lines = data.toString().split('\n');
      for (const line of lines) {
        // Parse progress lines robustly
        if (line.includes('[download]') && line.includes('%')) {
          const percentStr = line.match(/([\d.]+)%/)?.[1];
          const sizeStr = line.match(/of\s+(?:~\s*)?(\s*[\d.]+[a-zA-Z]+)/)?.[1] || '—';
          const speedStr = line.match(/at\s+([^\s]+)/)?.[1] || '—';
          let etaStr = line.match(/ETA\s+([^\s]+)/)?.[1] || '—';
          
          if (!line.includes('ETA')) {
             const inMatch = line.match(/in\s+([\d:]+)/);
             if (inMatch) etaStr = inMatch[1];
          }

          if (percentStr) {
            const percent = parseFloat(percentStr);
            let downloadedStr = '—';
            if (sizeStr !== '—') {
              const sizeVal = parseFloat(sizeStr);
              const sizeUnit = sizeStr.replace(/[\d.]/g, '');
              downloadedStr = `${((percent / 100) * sizeVal).toFixed(1)}${sizeUnit}`;
            }

            onProgress({
              percent,
              total: sizeStr,
              speed: speedStr,
              eta: etaStr,
              downloaded: downloadedStr,
            });
          }
        }

        // Capture destination file path (fallback for when we don't have customFileName)
        const destMatch = line.match(/(?:Destination|Merging formats into)\s*"?(.+\.\w+)"?/);
        if (destMatch) {
          lastFilePath = path.normalize(destMatch[1].replace(/"/g, '').trim());
          if (!path.isAbsolute(lastFilePath)) {
            lastFilePath = path.resolve(outputDir, lastFilePath);
          }
        }

        // Already downloaded
        if (line.includes('has already been downloaded')) {
          onProgress({ percent: 100, total: '—', speed: '—', eta: '00:00', downloaded: '—' });
        }
      }
    });

    let stderrOut = '';

    proc.stderr.on('data', (data: Buffer) => {
      stderrOut += data.toString();
      console.error(`[ytDlpService] stderr: ${data.toString()}`);
    });

    proc.on('close', (code) => {
      if (code === 0) {
        // Send 100% completion
        onProgress({ percent: 100, total: '—', speed: '—', eta: '00:00', downloaded: '—' });

        // Priority: use our pre-computed path (correct Unicode) if it exists on disk,
        // then fall back to yt-dlp's parsed path, then the output directory.
        let resolvedPath = outputDir;
        if (expectedFilePath && fs.existsSync(expectedFilePath)) {
          resolvedPath = expectedFilePath;
          console.log(`[ytDlpService] Resolved via expectedFilePath: ${resolvedPath}`);
        } else if (lastFilePath && fs.existsSync(lastFilePath)) {
          resolvedPath = lastFilePath;
          console.log(`[ytDlpService] Resolved via parsed stdout: ${resolvedPath}`);
        } else {
          // Last resort: scan outputDir for recently modified files matching the extension
          try {
            const files = fs.readdirSync(outputDir)
              .filter(f => f.endsWith(`.${ext}`))
              .map(f => ({ name: f, mtime: fs.statSync(path.join(outputDir, f)).mtimeMs }))
              .sort((a, b) => b.mtime - a.mtime);
            if (files.length > 0) {
              resolvedPath = path.join(outputDir, files[0].name);
              console.log(`[ytDlpService] Resolved via directory scan: ${resolvedPath}`);
            }
          } catch (e) {
            console.error(`[ytDlpService] Directory scan failed:`, e);
          }
        }

        resolve(resolvedPath);
      } else {
        const errorMsg = stderrOut.split('\n').find(line => line.includes('ERROR:')) 
                         || stderrOut.trim().split('\n')[0] 
                         || 'Unknown error';
        reject(new Error(`yt-dlp download failed (code ${code}): ${errorMsg.trim()}`));
      }
    });

    proc.on('error', (err) => {
      reject(new Error(`Failed to spawn yt-dlp: ${err.message}`));
    });
  });

  return { proc, promise };
}

