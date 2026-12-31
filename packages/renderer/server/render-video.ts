import type {
  FfmpegExporterOptions,
  RenderVideoUserProjectSettings,
} from '@revideo/core';
import type {FfmpegSettings} from '@revideo/ffmpeg';
import {
  audioCodecs,
  concatenateMedia,
  createSilentAudioFile,
  doesFileExist,
  extensions,
  getVideoDuration,
  mergeAudioWithVideo,
} from '@revideo/ffmpeg';
import {EventName, sendEvent} from '@revideo/telemetry';
import motionCanvas, {exporterPlugin as imageExporterPlugin} from '@revideo/vite-plugin';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type {Browser, PuppeteerLaunchOptions} from 'puppeteer';
import puppeteer from 'puppeteer';
import type {InlineConfig, ServerOptions, ViteDevServer} from 'vite';
import {createServer} from 'vite';
import {rendererPlugin} from './renderer-plugin';
import {getParamDefaultsAndCheckValidity} from './validate-settings';

/**
 * Generate a timestamp string for file naming.
 * Format: YYYYMMDD-HHmmss
 */
function generateTimestamp(): string {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  const hours = String(now.getHours()).padStart(2, '0');
  const minutes = String(now.getMinutes()).padStart(2, '0');
  const seconds = String(now.getSeconds()).padStart(2, '0');
  
  return `${year}${month}${day}-${hours}${minutes}${seconds}`;
}

export interface RenderSettings {
  // Name of the video file (default is 'video.mp4')
  outFile?: `${string}.mp4` | `${string}.webm` | `${string}.mov`;

  // Folder where the video will be saved (default is './out')
  outDir?: string;

  /**
   * Enable timestamp versioning for output files.
   * When enabled, output files are saved with a timestamp suffix (e.g., video-20260118-153045.mp4)
   * to preserve different versions. A copy without timestamp is also created as the "latest" version.
   * 
   * Default: true
   */
  timestampVersioning?: boolean;

  ffmpeg?: FfmpegSettings;

  puppeteer?: PuppeteerLaunchOptions;

  workers?: number;
  logProgress?: boolean;

  projectSettings?: RenderVideoUserProjectSettings;

  /**
   * When using multiple workers, this is the port of the first worker.
   * Each worker will increment the port by 1.
   * If the port is already in use, the next port will be used.
   *
   * Default is 9000
   */
  viteBasePort?: number;

  /**
   * @deprecated Use `viteConfig.server` instead.
   */
  viteServerOptions?: Omit<ServerOptions, 'port'>;
  viteConfig?: InlineConfig;
  progressCallback?: (worker: number, progress: number) => void;
}

/**
 * We pass a lot of render settings to the client side of the renderer
 * via the URL. This function builds the URL with the necessary parameters.
 */
function buildUrl(
  port: number,
  fileName: string,
  workerId: number,
  totalNumOfWorkers: number,
  hiddenFolderId: string,
) {
  const fileNameEscaped = encodeURIComponent(fileName);
  const hiddenFolderIdEscaped = encodeURIComponent(hiddenFolderId);

  return `http://localhost:${port}/render?fileName=${fileNameEscaped}&workerId=${workerId}&totalNumOfWorkers=${totalNumOfWorkers}&hiddenFolderId=${hiddenFolderIdEscaped}`;
}

/**
 * Each worker runs the project's timeline once to count its frames and then
 * takes its share of them. The counts can differ between workers (a scene that
 * waits for something loading in real time runs longer in one of them), and
 * then the shares overlap or leave a gap. So the workers report their counts
 * and all use the largest: a count that is too long only makes the last worker
 * stop at the real end, one that is too short would cut the video.
 */
function createFrameCountAgreement(numOfWorkers: number) {
  const counts = new Map<number, number>();
  let resolveAgreed: (count: number) => void = () => {};
  let rejectAgreed: (error: Error) => void = () => {};
  const agreed = new Promise<number>((resolve, reject) => {
    resolveAgreed = resolve;
    rejectAgreed = reject;
  });
  // Nobody waits when the render has a fixed end; a failed worker must not leave an unhandled rejection.
  agreed.catch(() => {});

  return {
    submit(workerId: number, count: number): Promise<number> {
      counts.set(workerId, count);
      if (counts.size === numOfWorkers) {
        const values = [...counts.values()];
        const agreedCount = Math.max(...values);
        if (Math.min(...values) !== agreedCount) {
          const list = [...counts.entries()]
            .sort(([a], [b]) => a - b)
            .map(([worker, n]) => `worker ${worker}: ${n}`)
            .join(', ');
          console.warn(
            `[render] Workers counted different frame totals (${list}); all use ${agreedCount}`,
          );
        }
        resolveAgreed(agreedCount);
      }
      return agreed;
    },
    abort(error: Error) {
      rejectAgreed(error);
    },
  };
}

type FrameCountAgreement = ReturnType<typeof createFrameCountAgreement>;

/**
 * Starts the vite server and creates a puppeteer browser instance
 */
export async function initBrowserAndServer(
  workerId: number,
  fixedPort: number,
  projectFile: string,
  outputFolderName: string,
  settings: RenderSettings,
  variables?: Record<string, unknown>,
  hmr: boolean = false,
) {
  const initStart = Date.now();
  const args = [...(settings.puppeteer?.args ?? [])];
  // Single-process mode is useful on Linux in some render setups, but it is
  // unstable with Web Workers and local media on macOS/Windows. That matches
  // the MapLibre/media ERR_ABORTED + page-close failures seen in videolib.
  if (process.platform === 'linux') {
    args.includes('--single-process') || args.push('--single-process');
  }

  const resolvedProjectPath = path.join(process.cwd(), projectFile);
  console.log(
    `[render] Worker ${workerId}: init start ` +
      `(requestedPort=${fixedPort}, project=${resolvedProjectPath}, output=${outputFolderName})`,
  );

  // Extract plugins from viteConfig to merge them properly
  const {plugins: userPlugins, ...restViteConfig} = settings.viteConfig || {};

  try {
    const [browser, server] = await Promise.all([
      puppeteer.launch({headless: true, ...settings.puppeteer, args}),
      createServer({
        configFile: false,
        plugins: [
          motionCanvas({project: resolvedProjectPath, output: outputFolderName}),
          rendererPlugin(
            settings.projectSettings,
            variables,
            settings.ffmpeg,
            projectFile,
          ),
          imageExporterPlugin({outputPath: outputFolderName}),
          // Merge user plugins if provided
          ...(Array.isArray(userPlugins)
            ? userPlugins
            : userPlugins
              ? [userPlugins]
              : []),
        ],
        ...restViteConfig,
        server: {
          port: fixedPort,
          hmr,
          ...settings.viteServerOptions,
          ...restViteConfig?.server,
        },
      }).then(server => server.listen()),
    ]);

    if (!server.httpServer) {
      throw new Error('HTTP server is not initialized');
    }
    const address = server.httpServer.address();
    const resolvedPort =
      address && typeof address === 'object' ? address.port : null;
    if (resolvedPort === null) {
      throw new Error('Server address is null');
    }

    return {browser, server, resolvedPort};
  } catch (error: any) {
    console.error(
      `[render] Worker ${workerId}: init failed after ${Date.now() - initStart}ms: ` +
        `${error?.stack ?? error?.message ?? String(error)}`,
    );
    throw error;
  }
}


interface ProgressData {
  progress: number;
  currentFrame: number;
  totalFrames: number;
  startTime: number;
  lastUpdateTime: number;
}

function trackProgress(
  tracker: Map<number, ProgressData>,
  id: number,
  progress: number,
  elapsed: number = 0,
  eta: number = 0,
  currentFrame: number = 0,
  totalFrames: number = 0,
) {
  const existing = tracker.get(id);
  const now = Date.now();
  tracker.set(id, {
    progress,
    currentFrame,
    totalFrames,
    startTime: existing?.startTime ?? now,
    lastUpdateTime: now,
  });
}

function formatTime(ms: number): string {
  if (!isFinite(ms) || ms < 0) return '--:--';
  const totalSeconds = Math.floor(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${seconds.toString().padStart(2, '0')}`;
}

/**
 * Close browser and server with a timeout. If browser.close() hangs
 * (a known Puppeteer issue), force-kill the Chrome process after 15s.
 */
const CLEANUP_TIMEOUT_MS = 120_000;
const PAGE_GOTO_TIMEOUT_MS = 120_000;
const NO_PROGRESS_TIMEOUT_MS = 60_000;

async function gracefulCleanup(
  workerId: number,
  browser: Browser,
  server: ViteDevServer,
): Promise<void> {
  const closeWithTimeout = async (label: string, closeFn: () => Promise<void>) => {
    const start = Date.now();
    const timeoutId = setTimeout(
      () => rejectClose(new Error(`${label} close timed out after ${CLEANUP_TIMEOUT_MS}ms`)),
      CLEANUP_TIMEOUT_MS,
    );
    timeoutId.unref?.();

    let rejectClose: (error: Error) => void = () => {};
    try {
      await Promise.race([
        closeFn(),
        new Promise<never>((_, reject: (error: Error) => void) => {
          rejectClose = reject;
        }),
      ]);
      console.log(`[render] Worker ${workerId}: ${label} closed in ${Date.now() - start}ms`);
    } catch (err: any) {
      console.warn(`[render] Worker ${workerId}: ${label} close failed/timed out (${Date.now() - start}ms): ${err.message}`);
    } finally {
      clearTimeout(timeoutId);
    }
  };

  // Close browser — force-kill Chrome if it hangs
  const browserProcess = browser.process();
  await closeWithTimeout('browser', async () => {
    await browser.close();
  });
  // If Chrome process is still alive after close attempt, force kill it
  if (browserProcess && !browserProcess.killed) {
    try {
      browserProcess.kill('SIGKILL');
      console.warn(`[render] Worker ${workerId}: force-killed Chrome process (pid=${browserProcess.pid})`);
    } catch {
      // Process may have already exited
    }
  }

  // Close Vite server
  await closeWithTimeout('server', async () => {
    await server.close();
  });
}

/**
 * Navigates to the URL and renders the video on the page
 */
export async function renderVideoOnPage(
  id: number,
  browser: Browser,
  server: ViteDevServer,
  url: string,
  progressTracker: Map<number, ProgressData>,
  progressCallback?: (worker: number, progress: number) => void,
  logProgress?: boolean,
  frameCountAgreement?: FrameCountAgreement,
) {
  function printProgress() {
    let line = '';
    const now = Date.now();
    for (const [key, data] of progressTracker.entries()) {
      const realElapsed = now - data.startTime;
      const percent = (data.progress * 100).toFixed(0);
      const fps = realElapsed > 0 ? (data.currentFrame / (realElapsed / 1000)).toFixed(1) : '0.0';
      // Calculate ETA based on current progress and real elapsed time
      const eta = data.progress > 0 ? (realElapsed / data.progress) * (1 - data.progress) : Infinity;
      // Show if stuck (no update for 5+ seconds)
      const stuckTime = now - data.lastUpdateTime;
      const stuckIndicator = stuckTime > 5000 ? ` ⚠️ STUCK ${Math.floor(stuckTime/1000)}s` : '';
      line += `[Worker ${key}] ${percent}% | Frame: ${data.currentFrame}/${data.totalFrames} | FPS: ${fps} | Elapsed: ${formatTime(realElapsed)} | ETA: ${formatTime(eta)}${stuckIndicator} `;
    }

    if (line === '') {
      return;
    }

    console.log(line);
  }

  const interval = setInterval(() => {
    printProgress();
  }, 1000);

  const workerStart = Date.now();
  const page = await browser.newPage();
  page.setDefaultNavigationTimeout(PAGE_GOTO_TIMEOUT_MS);

  let sawProgress = false;
  let gotoFinished = false;
  let viteCacheErrors: string[] = [];
  const noProgressTimeout = setTimeout(() => {
    if (!sawProgress) {
      if (viteCacheErrors.length > 0) {
        console.error(
          `[render] Worker ${id}: ❌ VITE_CACHE_ERROR — No progress after ${NO_PROGRESS_TIMEOUT_MS}ms.\n` +
            `  ${viteCacheErrors.length} Vite dependency chunk(s) failed to load:\n` +
            viteCacheErrors.map(u => `    • ${u}`).join('\n') + '\n' +
            `  This is likely a Vite dep-optimization cache race (multiple workers sharing node_modules/.vite).\n` +
            `  Fix: stop all Vite/dev processes, then run:  rm -rf node_modules/.vite`,
        );
      } else {
        console.warn(
          `[render] Worker ${id}: no progress reported within ${NO_PROGRESS_TIMEOUT_MS}ms ` +
            `(gotoFinished=${gotoFinished}, url=${url})`,
        );
      }
    }
  }, NO_PROGRESS_TIMEOUT_MS);

  if (!server.httpServer) {
    throw new Error('HTTP server is not initialized');
  }
  const address = server.httpServer.address();
  const port = address && typeof address === 'object' ? address.port : null;
  if (port === null) {
    throw new Error('Server address is null');
  }

  // only report for worker 0
  if (id === 0) {
    sendEvent(EventName.RenderStarted);
  }

  // Attach logs from puppeteer to the console
  page.on('console', msg => {
    for (let i = 0; i < msg.args().length; ++i) {
      const message = msg.args()[i];
      if (message.toString().includes('[vite]')) {
        continue;
      }

      console.log(`Worker ${id}: ${msg.args()[i]}`);
    }
  });

  page.on('pageerror', error => {
    console.error(
      `[render] Worker ${id}: pageerror: ${error.stack ?? error.message}`,
    );
  });

  page.on('requestfailed', request => {
    const url = request.url();
    const errorText = request.failure()?.errorText ?? 'unknown';

    if (url.includes('/.vite/deps/') || url.includes('/.vite/deps_temp/')) {
      viteCacheErrors.push(url);
      console.error(
        `[render] Worker ${id}: requestfailed (vite-cache) ${request.method()} ${url} -> ${errorText}`,
      );
    } else {
      console.warn(
        `[render] Worker ${id}: requestfailed ${request.method()} ${url} -> ${errorText}`,
      );
    }
  });

  page.exposeFunction('logProgress', (progress: number, elapsed: number = 0, eta: number = 0, currentFrame: number = 0, totalFrames: number = 0) => {
    if (!sawProgress) {
      sawProgress = true;
      clearTimeout(noProgressTimeout);
      console.log(
        `[render] Worker ${id}: first progress after ${Date.now() - workerStart}ms ` +
          `(progress=${(progress * 100).toFixed(1)}%, frame=${currentFrame}/${totalFrames})`,
      );
    }
    if (progressCallback) {
      progressCallback(id, progress);
    }
    if (logProgress) {
      trackProgress(progressTracker, id, progress, elapsed, eta, currentFrame, totalFrames);
    }
  });

  const renderingComplete = new Promise<void>((resolve, reject) => {
    let settled = false;

    const markSettled = () => {
      if (settled) {
        return false;
      }
      settled = true;
      clearInterval(interval);
      clearTimeout(noProgressTimeout);
      return true;
    };

    page.exposeFunction('onRenderComplete', async () => {
      if (!markSettled()) {
        return;
      }
      console.log(`[render] Worker ${id}: onRenderComplete fired, closing browser & server...`);
      const closeStart = Date.now();
      await gracefulCleanup(id, browser, server);
      console.log(`[render] Worker ${id}: cleanup done in ${Date.now() - closeStart}ms`);
      resolve();
    });

    page.exposeFunction('onRenderFailed', async (errorMessage: string) => {
      if (!markSettled()) {
        return;
      }
      console.error(`[render] Worker ${id}: onRenderFailed: ${errorMessage}`);
      await gracefulCleanup(id, browser, server);
      reject(new Error(errorMessage));
    });

    page.exposeFunction('browserError', (message: string) => {
      if (!markSettled()) {
        return;
      }
      console.error(`[render] Worker ${id}: browserError: ${message}`);
      reject(new Error(message));
    });

    page.on('error', async error => {
      if (!markSettled()) {
        return;
      }
      console.error(
        `[render] Worker ${id}: page crashed/error event: ${error.stack ?? error.message}`,
      );
      await gracefulCleanup(id, browser, server);
      reject(new Error(`Worker ${id} page crashed: ${error.message}`));
    });

    page.on('close', async () => {
      if (!markSettled()) {
        return;
      }
      console.error(
        `[render] Worker ${id}: page closed unexpectedly before render completion ` +
          `(gotoFinished=${gotoFinished}, sawProgress=${sawProgress})`,
      );
      await gracefulCleanup(id, browser, server);
      reject(new Error(`Worker ${id} page closed unexpectedly before render completion`));
    });
  });

  const gotoStart = Date.now();
  if (frameCountAgreement) {
    await page.exposeFunction('agreeOnFrameCount', (count: number) =>
      frameCountAgreement.submit(id, count),
    );
  }
  console.log(`[render] Worker ${id}: page.goto start -> ${url}`);
  try {
    await page.goto(url, {waitUntil: 'load'});
    gotoFinished = true;
  } catch (error: any) {
    clearInterval(interval);
    clearTimeout(noProgressTimeout);
    console.error(
      `[render] Worker ${id}: page.goto failed after ${Date.now() - gotoStart}ms: ` +
        `${error?.stack ?? error?.message ?? String(error)}`,
    );
    await gracefulCleanup(id, browser, server);
    throw error;
  }

  return renderingComplete;
}

/**
 * Initializes the browser and starts rendering the video
 */
async function initializeBrowserAndStartRendering(
  projectFile: string,
  outputFileName: string,
  outputFolderName: string,
  i: number,
  numOfWorkers: number,
  settings: RenderSettings,
  hiddenFolderId: string,
  variables?: Record<string, unknown>,
  progressCallback?: (worker: number, progress: number) => void,
  frameCountAgreement?: FrameCountAgreement,
) {
  const port =
    (settings.viteBasePort !== undefined ? settings.viteBasePort : 9000) + i;

  const progressTracker = new Map<number, ProgressData>();

  const {browser, server, resolvedPort} = await initBrowserAndServer(
    i,
    port,
    projectFile,
    outputFolderName,
    settings,
    variables,
  );

  const url = buildUrl(
    resolvedPort,
    `${outputFileName}-${i}`,
    i,
    numOfWorkers,
    hiddenFolderId,
  );

  return renderVideoOnPage(
    i,
    browser,
    server,
    url,
    progressTracker,
    progressCallback,
    settings.logProgress,
    frameCountAgreement,
  );
}

/**
 * Collects audio and video files from each worker and returns them.
 */
async function collectAudioAndVideoFiles(
  numOfWorkers: number,
  outputFileName: string,
  hiddenFolderId: string,
  format: FfmpegExporterOptions['format'],
) {
  const audioFiles: string[] = [];
  const videoFiles: string[] = [];
  const missingVideo = [];
  const missingAudio = [];
  for (let i = 0; i < numOfWorkers; i++) {
    const videoFilePath = `${os.tmpdir()}/revideo-${outputFileName}-${i}-${hiddenFolderId}/visuals.${extensions[format]}`;
    const audioFilePath = `${os.tmpdir()}/revideo-${outputFileName}-${i}-${hiddenFolderId}/audio.wav`;

    if (!(await doesFileExist(videoFilePath))) {
      missingVideo.push({worker: i, path: videoFilePath});
    }
    if (!(await doesFileExist(audioFilePath))) {
      missingAudio.push({worker: i, videoPath: videoFilePath, audioPath: audioFilePath});
    }
    videoFiles.push(videoFilePath);
    audioFiles.push(audioFilePath);
  }

  if (missingVideo.length > 0) {
    const details = missingVideo.map(m => `  Worker ${m.worker}: ${m.path}`).join('\n');
    throw new Error(
      `Video generation failed: visuals.${extensions[format]} not found for ${missingVideo.length} worker(s).\n` +
      `Check the logs above for renderer or ffmpeg errors.\n${details}`,
    );
  }

  for (const missing of missingAudio) {
    const duration = await getVideoDuration(missing.videoPath);
    console.log(
      `[render] Worker ${missing.worker}: no audio.wav found; creating ${duration.toFixed(3)}s silent audio track`,
    );
    await createSilentAudioFile(missing.audioPath, duration);
  }

  return {audioFiles, videoFiles};
}

/**
 * Concatenates audio and video files and merges them into a single video file.
 */
async function concatenateAudioAndVideoFiles(
  outputFileName: string,
  outputFolder: string,
  audioFiles: string[],
  videoFiles: string[],
  format: FfmpegExporterOptions['format'],
) {
  console.log(`[render] concatenateAudioAndVideoFiles: ${videoFiles.length} videos, ${audioFiles.length} audios`);
  const step1Start = Date.now();
  await concatenateMedia(
    videoFiles,
    path.join(outputFolder, `${outputFileName}-visuals.${extensions[format]}`),
  );
  console.log(`[render] Video concatenation done in ${((Date.now() - step1Start) / 1000).toFixed(1)}s`);

  const step2Start = Date.now();
  await concatenateMedia(
    audioFiles,
    path.join(outputFolder, `${outputFileName}-audio.wav`),
  );
  console.log(`[render] Audio concatenation done in ${((Date.now() - step2Start) / 1000).toFixed(1)}s`);

  const step3Start = Date.now();
  await mergeAudioWithVideo(
    path.join(outputFolder, `${outputFileName}-audio.wav`),
    path.join(outputFolder, `${outputFileName}-visuals.${extensions[format]}`),
    path.join(outputFolder, `${outputFileName}.${extensions[format]}`),
    audioCodecs[format],
  );
  console.log(`[render] Audio-video merge done in ${((Date.now() - step3Start) / 1000).toFixed(1)}s`);
}

/**
 * Deletes all partial files after concatenation is done
 */
async function cleanup(
  outputFileName: string,
  outputFolderName: string,
  numOfWorkers: number,
  hiddenFolderId: string,
  format: FfmpegExporterOptions['format'],
) {
  const cleanupFolders = [];
  const cleanupFiles = [];
  for (let i = 0; i < numOfWorkers; i++) {
    cleanupFolders.push(
      `${os.tmpdir()}/revideo-${outputFileName}-${i}-${hiddenFolderId}`,
    );
    cleanupFiles.push(
      path.join(
        process.cwd(),
        outputFolderName,
        `${outputFileName}-${i}.${extensions[format]}`,
      ),
    );
  }

  cleanupFiles.push(
    path.join(process.cwd(), outputFolderName, `${outputFileName}-audio.wav`),
  );
  cleanupFiles.push(
    path.join(
      process.cwd(),
      outputFolderName,
      `${outputFileName}-visuals.${extensions[format]}`,
    ),
  );

  const folderCleanupPromises = cleanupFolders.map(folder =>
    fs.promises.rm(folder, {recursive: true, force: true}).catch(() => {}),
  );

  const fileCleanupPromises = cleanupFiles.map(file =>
    fs.promises.unlink(file).catch(() => {}),
  );

  await Promise.all([...folderCleanupPromises, ...fileCleanupPromises]);
}

const defaultSettings: RenderSettings = {
  projectSettings: {
    exporter: {
      name: '@revideo/core/wasm',
    },
  },
};

interface RenderVideoParams {
  projectFile: string;
  variables?: Record<string, unknown>;
  settings?: RenderSettings;
}

/**
 * Renders a video to a file.
 * @param projectFile - Path to the project.ts file.
 * @param variables - Variables to pass to your project (see https://docs.re.video/parameterized-video)
 * @param progressCallback - Callback function to track rendering progress. Progress is a number between 0 and 1.
 * @param settings - Settings for the rendering process.
 * @returns - Path to the rendered video file.
 */
export async function renderVideo({
  projectFile,
  variables,
  settings = defaultSettings,
}: RenderVideoParams): Promise<string> {
  const {
    outputFileName,
    outputFolderName,
    numOfWorkers,
    hiddenFolderId,
    format,
  } = getParamDefaultsAndCheckValidity(settings, projectFile);

  // Start rendering
  const frameCountAgreement = createFrameCountAgreement(numOfWorkers);
  const renderPromises = [];
  for (let i = 0; i < numOfWorkers; i++) {
    renderPromises.push(
      initializeBrowserAndStartRendering(
        projectFile,
        outputFileName,
        outputFolderName,
        i,
        numOfWorkers,
        settings,
        hiddenFolderId,
        variables,
        settings.progressCallback,
        frameCountAgreement,
      ).catch(error => {
        // Workers still waiting for the frame count fail instead of waiting forever.
        frameCountAgreement.abort(
          new Error(`Worker ${i} failed before the frame count was agreed`),
        );
        throw error;
      }),
    );
  }

  // Wait for workers to finish rendering
  console.log(`[render] Waiting for ${numOfWorkers} worker(s) to finish...`);
  const workersStart = Date.now();
  await Promise.all(renderPromises);
  console.log(`[render] All ${numOfWorkers} worker(s) finished in ${((Date.now() - workersStart) / 1000).toFixed(1)}s`);

  // Collect and concatenate audio and video files
  console.log('[render] Collecting audio/video files from workers...');
  const collectStart = Date.now();
  const {audioFiles, videoFiles} = await collectAudioAndVideoFiles(
    numOfWorkers,
    outputFileName,
    hiddenFolderId,
    format,
  );
  console.log(`[render] Collected ${videoFiles.length} video + ${audioFiles.length} audio files in ${Date.now() - collectStart}ms`);

  console.log('[render] Starting ffmpeg concatenation...');
  const concatStart = Date.now();
  await concatenateAudioAndVideoFiles(
    outputFileName,
    outputFolderName,
    audioFiles,
    videoFiles,
    format,
  );
  console.log(`[render] FFmpeg concatenation done in ${((Date.now() - concatStart) / 1000).toFixed(1)}s`);

  console.log('[render] Cleaning up temp files...');
  await cleanup(
    outputFileName,
    outputFolderName,
    numOfWorkers,
    hiddenFolderId,
    format,
  );
  console.log('[render] Cleanup done');

  const finalOutputPath = path.join(outputFolderName, `${outputFileName}.${extensions[format]}`);

  // Handle timestamp versioning
  const timestampVersioning = settings.timestampVersioning ?? true;
  if (timestampVersioning) {
    const timestamp = generateTimestamp();
    const timestampedFileName = `${outputFileName}-${timestamp}.${extensions[format]}`;
    const timestampedPath = path.join(outputFolderName, timestampedFileName);
    const finalizeStart = Date.now();

    console.log(
      `[render] Finalizing output files ` +
        `(latest=${finalOutputPath}, timestamped=${timestampedPath})`,
    );
    
    // Rename the output file to include timestamp
    const renameStart = Date.now();
    await fs.promises.rename(finalOutputPath, timestampedPath);
    console.log(`[render] Timestamp rename done in ${Date.now() - renameStart}ms`);
    
    // Create a copy without timestamp as the "latest" version
    const copyStart = Date.now();
    await fs.promises.copyFile(timestampedPath, finalOutputPath);
    console.log(`[render] Latest copy done in ${Date.now() - copyStart}ms`);
    
    console.log(`Timestamped version saved to: ${timestampedPath}`);
    console.log(`Latest version saved to: ${finalOutputPath}`);
    console.log(`[render] Finalization done in ${Date.now() - finalizeStart}ms`);
    
    return timestampedPath;
  }

  return finalOutputPath;
}

interface RenderPartialVideoProps extends RenderVideoParams {
  workerId: number;
  numWorkers: number;
  settings?: Omit<RenderSettings, 'workers'>;
}

export const renderPartialVideo = async ({
  projectFile,
  variables,
  settings = defaultSettings,
  numWorkers,
  workerId,
}: RenderPartialVideoProps) => {
  const {outputFileName, outputFolderName, hiddenFolderId, format} =
    getParamDefaultsAndCheckValidity(settings, projectFile);

  await initializeBrowserAndStartRendering(
    projectFile,
    outputFileName,
    outputFolderName,
    workerId,
    numWorkers,
    settings,
    hiddenFolderId,
    variables,
    settings.progressCallback,
  );

  const videoFilePath = `${os.tmpdir()}/revideo-${outputFileName}-${workerId}-${hiddenFolderId}/visuals.${extensions[format]}`;
  const audioFilePath = `${os.tmpdir()}/revideo-${outputFileName}-${workerId}-${hiddenFolderId}/audio.wav`;

  if (!(await doesFileExist(videoFilePath))) {
    throw new Error(
      `Video generation failed: visuals.${extensions[format]} not found for worker ${workerId}.\n` +
      `Expected path: ${videoFilePath}\n` +
      `Check the logs above for renderer or ffmpeg errors.`,
    );
  }

  if (!(await doesFileExist(audioFilePath))) {
    const duration = await getVideoDuration(videoFilePath);
    console.log(
      `[render] Worker ${workerId}: no audio.wav found; creating ${duration.toFixed(3)}s silent audio track`,
    );
    await createSilentAudioFile(audioFilePath, duration);
  }

  return {audioFile: audioFilePath, videoFile: videoFilePath};
};
