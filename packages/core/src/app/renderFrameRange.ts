import type {RendererSettings} from './Renderer';

/**
 * First and last frame of a render (both included): `settings.frameRange` when
 * given, otherwise `settings.range` converted from seconds.
 *
 * @remarks
 * Converting a frame number to seconds and back with `Math.ceil` is not exact
 * in floating point (496 / 30 * 30 = 496.00000000000006, which gives frame
 * 497), so callers that already know their frames pass them as `frameRange`.
 */
export function getRenderFrameRange(
  settings: Pick<RendererSettings, 'range' | 'frameRange'>,
  secondsToFrames: (seconds: number) => number,
): [number, number] {
  if (settings.frameRange) {
    return [settings.frameRange[0], settings.frameRange[1]];
  }
  return [
    secondsToFrames(settings.range[0]),
    secondsToFrames(settings.range[1]),
  ];
}
