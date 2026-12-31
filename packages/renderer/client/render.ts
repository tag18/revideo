import type {Project, RenderVideoUserProjectSettings} from '@revideo/core';
import {
  Color,
  Renderer,
  Vector2,
  getFullRenderingSettings,
} from '@revideo/core';

declare global {
  interface Window {
    onRenderComplete: () => void;
    onRenderFailed: (msg: string) => void;
    /**
     * Exposed by renderVideo: reports the frame count this worker found and
     * resolves to the count every worker uses.
     */
    agreeOnFrameCount?: (count: number) => Promise<number>;
  }
}

/**
 * Render the project.
 */
export const render = async (
  project: Project,
  workerId: number,
  totalNumOfWorkers: number,
  hiddenFolderId: string,
  overwriteRenderSettings: RenderVideoUserProjectSettings,
) => {
  try {
    const renderer = new Renderer(project);

    const renderSettingsFromProject = getFullRenderingSettings(project);

    // Frame rate override must be applied before any frame/time conversion so
    // that worker frame ranges are computed on the same frame grid the render
    // loop will use.
    const fps = overwriteRenderSettings.fps ?? renderSettingsFromProject.fps;
    renderer.setFps(fps);

    // Range calculation
    const range =
      overwriteRenderSettings.range ?? project.settings.shared.range;

    const {firstGlobalFrame, lastGlobalFrame} =
      await getGlobalFirstAndLastFrame(project, renderer, range[0], range[1], fps);

    const {firstWorkerFrame, lastWorkerFrame} =
      await getWorkerFirstAndLastFrame(
        firstGlobalFrame,
        lastGlobalFrame,
        workerId,
        totalNumOfWorkers,
      );

    // Overwrite settings with user provided settings
    let background = renderSettingsFromProject.background;
    if (overwriteRenderSettings.background) {
      background = new Color(overwriteRenderSettings.background);
    }

    let size = renderSettingsFromProject.size;
    if (overwriteRenderSettings.size) {
      size = new Vector2(
        overwriteRenderSettings.size.x,
        overwriteRenderSettings.size.y,
      );
    }

    // Scales the rendered canvas without changing the layout coordinate
    // system — used for fast low-resolution preview renders.
    const resolutionScale =
      overwriteRenderSettings.resolutionScale ??
      renderSettingsFromProject.resolutionScale;

    // Combine settings
    const combinedSettings = {
      ...renderSettingsFromProject,
      name: project.name,
      hiddenFolderId: hiddenFolderId,
      ...overwriteRenderSettings,
      background,
      size,
      fps,
      resolutionScale,
      range: [
        renderer.frameToTime(firstWorkerFrame),
        renderer.frameToTime(lastWorkerFrame),
      ] as [number, number],
      // The frames themselves: converting the times above back to frames is not exact.
      frameRange: [firstWorkerFrame, lastWorkerFrame] as [number, number],
    };

    console.log(
      `[renderer-client] Worker ${workerId}: renderer.render start ` +
        `(requested=${range[0]}s-${range[1]}s, frames=${firstWorkerFrame}-${lastWorkerFrame}, ` +
        `timeSlice=${combinedSettings.range[0].toFixed(3)}s-${combinedSettings.range[1].toFixed(3)}s)`,
    );

    await renderer.render(combinedSettings);
    console.log(`[renderer-client] Worker ${workerId}: renderer.render done`);
    window.onRenderComplete();
  } catch (e: any) {
    const message = e?.message ?? String(e);
    console.error(
      `[renderer-client] Worker ${workerId}: render failed: ${message}`,
    );
    if (e?.stack) {
      console.error(e.stack);
    }
    window.onRenderFailed(message);
  }
};

/**
 * Calculate the first and last "global" frame, i.e. frame independent of worker
 */
async function getGlobalFirstAndLastFrame(
  project: Project,
  renderer: Renderer,
  startSecondFromUser: number,
  endSecondFromUser: number,
  fps: number,
) {
  const firstGlobalFrame = renderer.timeToFrame(startSecondFromUser);
  let lastGlobalFrame: number;

  // If end value is provided by user, lastFrame can be obtained.
  if (isFinite(endSecondFromUser)) {
    lastGlobalFrame = renderer.timeToFrame(endSecondFromUser);
  } else {
    // Otherwise, endSecondFromUser is infinity, so lastGlobalFrame is the duration of the video.
    const settings = {
      ...getFullRenderingSettings(project),
      name: project.name,
      fps,
    };
    lastGlobalFrame = await renderer.getNumberOfFrames(settings);
    if (window.agreeOnFrameCount) {
      const counted = lastGlobalFrame;
      lastGlobalFrame = await window.agreeOnFrameCount(counted);
      if (lastGlobalFrame !== counted) {
        console.log(
          `[renderer-client] counted ${counted} frames; all workers use ${lastGlobalFrame}`,
        );
      }
    }
  }

  return {firstGlobalFrame, lastGlobalFrame};
}

async function getWorkerFirstAndLastFrame(
  firstGlobalFrame: number,
  lastGlobalFrame: number,
  workerId: number,
  totalNumOfWorkers: number,
) {
  const videoDurationInFrames = lastGlobalFrame - firstGlobalFrame;
  const framesPerWorker = Math.ceil(videoDurationInFrames / totalNumOfWorkers);

  const offset = workerId === 0 ? 0 : 1;
  const firstWorkerFrame =
    firstGlobalFrame + framesPerWorker * workerId + offset;
  const lastWorkerFrame = Math.min(
    firstWorkerFrame + framesPerWorker - offset,
    lastGlobalFrame,
  );

  return {firstWorkerFrame, lastWorkerFrame};
}
