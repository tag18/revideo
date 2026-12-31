import type {SignalValue, SimpleSignal} from '@revideo/core';
import {
  DependencyContext,
  PlaybackState,
  clamp,
  isReactive,
  useLogger,
  usePlayback,
  useThread,
} from '@revideo/core';
import {computed, initial, nodeName, signal} from '../decorators';
import type {RectProps} from './Rect';
import {Rect} from './Rect';

export interface MediaProps extends RectProps {
  src?: SignalValue<string>;
  loop?: SignalValue<boolean>;
  playbackRate?: number;
  volume?: number;
  startTime?: SignalValue<number>;
  endTime?: SignalValue<number>;
  play?: boolean;
  awaitCanPlay?: SignalValue<boolean>;
  allowVolumeAmplificationInPreview?: SignalValue<boolean>;
}

const reactivePlaybackRate = `
The \`playbackRate\` of a \`Video\` cannot be reactive.

Make sure to use a concrete value and not a function:

\`\`\`ts wrong
video.playbackRate(() => 7);
\`\`\`

\`\`\`ts correct
video.playbackRate(7);
\`\`\`

If you're using a signal, extract its value before passing it to the property:

\`\`\`ts wrong
video.playbackRate(mySignal);
\`\`\`

\`\`\`ts correct
video.playbackRate(mySignal());
\`\`\`
`;

@nodeName('Media')
export abstract class Media extends Rect {
  @signal()
  public declare readonly src: SimpleSignal<string, this>;

  @initial(false)
  @signal()
  public declare readonly loop: SimpleSignal<boolean, this>;

  @initial(1)
  @signal()
  public declare readonly playbackRate: SimpleSignal<number, this>;

  @initial(0)
  @signal()
  protected declare readonly startTime: SimpleSignal<number, this>;

  @initial(Infinity)
  @signal()
  protected declare readonly endTime: SimpleSignal<number, this>;

  @initial(0)
  @signal()
  protected declare readonly time: SimpleSignal<number, this>;

  @initial(false)
  @signal()
  protected declare readonly playing: SimpleSignal<boolean, this>;

  @initial(true)
  @signal()
  protected declare readonly awaitCanPlay: SimpleSignal<boolean, this>;

  @initial(false)
  @signal()
  protected declare readonly allowVolumeAmplificationInPreview: SimpleSignal<
    boolean,
    this
  >;

  protected declare volume: number;

  protected static readonly amplificationPool: Record<
    string,
    {
      audioContext: AudioContext;
      sourceNode: MediaElementAudioSourceNode;
      gainNode: GainNode;
    }
  > = {};
  protected lastTime = -1;

  // Absolute scene time (seconds) when play() was last called.
  // Used to detect when a non-looping audio has finished even if its
  // internal time signal is unreliable (e.g., bound to a thread that no
  // longer ticks during multi-worker render seek).
  protected playStartedAtSeconds: number | null = null;

  // Playback anchored to the frame counter: the playback frame at which the
  // current play() (or playback-rate change) took effect, the media time at
  // that frame, the rate, and the time binding installed then. Audio export
  // computes positions from these (getPositionAtFrame) rather than from the
  // time signal: the signal follows the thread that called play(), which stops
  // ticking when that thread ends, and waitFor/tween set a thread's time to
  // exact event times between frames. Either way the signal drifts from the
  // frames that the renderer splits between workers.
  // The position of a play() anchor is completed at the end of its frame
  // (settlePlaybackAnchor) with the time its thread advanced during that
  // frame: audio export has always read a sound's first position after that
  // advance, so single-worker output is unchanged.
  protected playAnchor: {
    frame: number;
    position: number;
    rate: number;
    binding: () => number;
    pending: {clock: () => number; start: number} | null;
  } | null = null;

  public constructor(props: MediaProps) {
    super(props);
    if (!this.awaitCanPlay()) {
      this.scheduleSeek(this.time());
    }

    if (props.play) {
      this.play();
    }
    this.volume = props.volume ?? 1;
    this.setVolume(this.volume);
  }

  public isPlaying(): boolean {
    return this.playing();
  }

  public getCurrentTime(): number {
    return this.clampTime(this.time());
  }

  public getDuration(): number {
    const duration = this.mediaElement().duration;
    return isNaN(duration) ? 0 : duration;
  }

  public getVolume(): number {
    return this.volume;
  }

  public getUrl(): string {
    return this.mediaElement().src;
  }

  public override dispose() {
    this.pause();
    this.remove();
    super.dispose();
  }

  @computed()
  public override completion(): number {
    return this.clampTime(this.time()) / this.getDuration();
  }

  protected abstract mediaElement(): HTMLMediaElement;

  protected abstract seekedMedia(): HTMLMediaElement;

  protected abstract fastSeekedMedia(): HTMLMediaElement;

  protected abstract override draw(
    context: CanvasRenderingContext2D,
  ): Promise<void>;

  protected setCurrentTime(value: number) {
    const media = this.mediaElement();
    if (media.readyState < 2) return;

    media.currentTime = value;
    this.lastTime = value;
    if (media.seeking) {
      DependencyContext.collectPromise(
        new Promise<void>(resolve => {
          let resolved = false;
          
          const cleanup = () => {
            media.removeEventListener('seeked', onSeeked);
            media.removeEventListener('error', onError);
          };
          
          const onSeeked = () => {
            if (!resolved) {
              resolved = true;
              cleanup();
              resolve();
            }
          };
          
          const onError = () => {
            if (!resolved) {
              resolved = true;
              const errorCode = media.error?.code;
              const errorMessage = this.getErrorReason(errorCode);
              useLogger().error({
                message: `Media seek failed`,
                remarks: `Media "${this.key}" (src: ${this.src()}) failed to seek to ${value}s. Error: ${errorMessage}`,
                inspect: this.key,
              });
              cleanup();
              resolve();
            }
          };
          
          media.addEventListener('seeked', onSeeked);
          media.addEventListener('error', onError);
        }),
      );
    }
  }

  public setVolume(volume: number) {
    if (volume < 0) {
      console.warn(
        `volumes cannot be negative - the value will be clamped to 0.`,
      );
    }
    // Update instance volume so getVolume() returns the new value
    this.volume = Math.max(volume, 0);
    
    const media = this.mediaElement();
    media.volume = Math.min(Math.max(volume, 0), 1);

    if (volume > 1) {
      if (this.allowVolumeAmplificationInPreview()) {
        this.amplify(media, volume);
        return;
      }
      console.warn(
        `you have set the volume of node ${this.key} to ${volume} - your video will be exported with the correct volume, but the browser does not support volumes higher than 1 by default. To enable volume amplification in the preview, set the "allowVolumeAmplificationInPreview" of your <Video/> or <Audio/> tag to true. Note that amplification for previews will not work if you use autoplay within the player due to browser autoplay policies: https://developer.chrome.com/blog/autoplay/#webaudio.`,
      );
    }
  }

  @computed()
  protected amplify(node: HTMLMediaElement, volume: number) {
    const key = `${this.src()}/${this.key}`;

    if (Media.amplificationPool[key]) {
      Media.amplificationPool[key].gainNode.gain.value = volume;
      return;
    }

    const audioContext = new AudioContext();
    const sourceNode = audioContext.createMediaElementSource(node);
    const gainNode = audioContext.createGain();

    gainNode.gain.value = volume;
    sourceNode.connect(gainNode);
    gainNode.connect(audioContext.destination);

    Media.amplificationPool[key] = {audioContext, sourceNode, gainNode};

    if (typeof window === 'undefined' || audioContext.state !== 'suspended') {
      return;
    }

    // Start audio context after user interation, neccessary due to browser autoplay policies
    const handleInteraction = () => {
      Media.amplificationPool[key].audioContext.resume();
      window.removeEventListener('click', handleInteraction);
    };
    window.addEventListener('click', handleInteraction);
  }

  protected setPlaybackRate(playbackRate: number) {
    let value: number;
    if (isReactive(playbackRate)) {
      value = playbackRate();
      useLogger().warn({
        message: 'Invalid value set as the playback rate',
        remarks: reactivePlaybackRate,
        inspect: this.key,
        stack: new Error().stack,
      });
    } else {
      value = playbackRate;
    }
    this.playbackRate.context.setter(value);

    if (this.playing()) {
      if (value === 0) {
        this.pause();
      } else {
        const time = useThread().time;
        const start = time();
        const offset = this.time();
        const position = this.getPositionAtFrame() ?? offset;
        const binding = () => this.clampTime(offset + (time() - start) * value);
        this.time(binding);
        this.anchorPlayback(position, value, binding, null);
      }
    }
  }

  protected scheduleSeek(time: number) {
    this.waitForCanPlay(this.mediaElement(), () => {
      const media = this.mediaElement();
      // Wait until the media is ready to seek again as
      // setting the time before the video doesn't work reliably.
      media.currentTime = time;
    });
  }

  /**
   * Waits for the canplay event to be fired before calling onCanPlay.
   *
   * If the media is already ready to play, onCanPlay is called immediately.
   * @param onCanPlay - The function to call when the media is ready to play.
   * @returns
   */
  protected waitForCanPlay(media: HTMLMediaElement, onCanPlay: () => void) {
    if (media.readyState >= 2) {
      onCanPlay();
      return;
    }

    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      cleanup();
      onCanPlay();
    };

    const cleanup = () => {
      media.removeEventListener('canplay', onCanPlayHandler);
      media.removeEventListener('error', onErrorHandler);
      media.removeEventListener('abort', onAbortHandler);
      if (timeoutId !== undefined) clearTimeout(timeoutId);
    };

    const onCanPlayHandler = () => {
      settle();
    };

    const onAbortHandler = () => {
      const srcSignal = this.src();
      console.warn(
        `[${this.constructor.name}] Media load aborted: ${srcSignal}. ` +
        `Continuing without waiting (readyState=${media.readyState}).`,
      );
      settle();
    };

    const onErrorHandler = () => {
      const reason = this.getErrorReason(media.error?.code);
      const srcSignal = this.src();
      const mediaSrc = media.src;
      const nodeKey = this.key;
      const nodeName = this.constructor.name;
      console.error(`
================== MEDIA LOAD ERROR ==================
Component: ${nodeName}
Key: ${nodeKey}
src() signal value: ${srcSignal}
media.src DOM value: ${mediaSrc}
Error code: ${media.error?.code}
Reason: ${reason}
Stack trace:
${new Error().stack}
======================================================
      `.trim());
      settle();
    };

    // Timeout: if media doesn't load or error within 15 seconds, resolve
    // anyway to prevent the render pipeline from hanging forever.
    // This handles cases where net::ERR_ABORTED doesn't fire any DOM event
    // (common in Chrome --single-process mode).
    const timeoutId = setTimeout(() => {
      if (!settled) {
        const srcSignal = this.src();
        console.warn(
          `[${this.constructor.name}] Media load timeout (15s): ${srcSignal}. ` +
          `readyState=${media.readyState}. Continuing without media.`,
        );
        settle();
      }
    }, 15000);

    media.addEventListener('canplay', onCanPlayHandler);
    media.addEventListener('error', onErrorHandler);
    media.addEventListener('abort', onAbortHandler);
  }

  /**
   * Returns true if we should wait for the media to be ready to play.
   */
  protected waitForCanPlayNecessary(media: HTMLMediaElement): boolean {
    if (media.readyState >= 2) {
      return false;
    }

    return (
      this.awaitCanPlay() ||
      this.view().playbackState() === PlaybackState.Rendering
    );
  }

  public play() {
    const time = useThread().time;
    const start = time();
    const offset = this.time() || this.startTime();
    const playbackRate = this.playbackRate();
    this.playing(true);
    this.playStartedAtSeconds = start;
    const binding = () =>
      this.clampTime(offset + (time() - start) * playbackRate);
    this.time(binding);
    this.anchorPlayback(offset, playbackRate, binding, {
      clock: () => time(),
      start,
    });
  }

  public pause() {
    this.playing(false);
    this.playStartedAtSeconds = null;
    this.playAnchor = null;
    this.time.save();
    this.mediaElement().pause();
  }

  /**
   * Media time at a playback frame (by default the current one), computed
   * from the frame at which playback started instead of from the time signal.
   * Null when the playback is not anchored: not playing, started outside a
   * scene's playback, or its time was set directly since.
   */
  public getPositionAtFrame(frame?: number, fps?: number): number | null {
    const elapsed = this.anchoredElapsed(frame, fps);
    if (elapsed === null) return null;
    return this.clampTime(elapsed.position);
  }

  /**
   * Whether anchored, non-looping media has played to its end by a playback
   * frame. Null when the playback is not anchored (see getPositionAtFrame).
   */
  public hasFinishedAtFrame(frame: number, fps: number): boolean | null {
    const elapsed = this.anchoredElapsed(frame, fps);
    if (elapsed === null) return null;
    if (this.loop()) return false;
    const duration = this.getDuration();
    if (!(duration > 0) || !isFinite(duration)) return false;
    let endTime = this.endTime();
    if (endTime < 0) {
      endTime = duration + endTime;
    }
    return elapsed.position >= Math.min(endTime, duration);
  }

  private anchoredElapsed(
    frame?: number,
    fps?: number,
  ): {position: number} | null {
    const anchor = this.playAnchor;
    if (!anchor || this.time.context.raw() !== anchor.binding) return null;
    const at =
      frame !== undefined && fps !== undefined
        ? {frame, fps}
        : Media.currentPlayback();
    if (!at) return null;
    return {
      position:
        anchor.position + ((at.frame - anchor.frame) / at.fps) * anchor.rate,
    };
  }

  /**
   * Called by the scene at the end of every frame it computes, while
   * rendering and while seeking: completes the position of a playback started
   * in that frame with the time its calling thread advanced before the frame
   * ended (one frame if the thread went on to the next frame, none if it
   * finished). Audio export has always read a sound's first position after
   * that advance. Reads only the thread's clock, never the media element, so
   * every render worker gets the same value.
   */
  public settlePlaybackAnchor() {
    const anchor = this.playAnchor;
    if (
      !anchor?.pending ||
      this.time.context.raw() !== anchor.binding
    ) {
      return;
    }
    anchor.position +=
      (anchor.pending.clock() - anchor.pending.start) * anchor.rate;
    anchor.pending = null;
  }

  private anchorPlayback(
    position: number,
    rate: number,
    binding: () => number,
    pending: {clock: () => number; start: number} | null,
  ) {
    const at = Media.currentPlayback();
    this.playAnchor = at
      ? {frame: at.frame, position, rate, binding, pending}
      : null;
  }

  /**
   * The scene's playback frame, or null outside a scene's playback (where
   * export falls back to the time signal).
   */
  private static currentPlayback(): {frame: number; fps: number} | null {
    try {
      const playback = usePlayback();
      return {frame: playback.frame, fps: playback.fps};
    } catch {
      return null;
    }
  }

  /**
   * Returns true if this non-looping media's natural duration has elapsed
   * since play() was called. Returns false for looping media, media that
   * never started, or media whose duration is unknown.
   *
   * Uses the absolute scene time captured at play() rather than the
   * Media's internal time signal, which can be unreliable when the
   * binding thread no longer ticks (e.g., during range-render seek).
   *
   * @param currentSceneTime - Current scene time in seconds. Caller must
   * provide this because hasNaturallyFinished() may be called outside any
   * thread context (e.g., from the renderer collecting media assets).
   */
  public hasNaturallyFinished(currentSceneTime: number): boolean {
    if (this.playStartedAtSeconds === null) return false;
    if (this.loop()) return false;
    const duration = this.getDuration();
    if (!duration || duration <= 0 || isNaN(duration) || !isFinite(duration)) {
      return false;
    }
    const elapsed = currentSceneTime - this.playStartedAtSeconds;
    return elapsed >= duration;
  }

  /**
   * Returns the absolute scene time (in seconds) at which play() was
   * last called, or null if the media has never been played or has
   * been paused.
   */
  public getPlayStartedAt(): number | null {
    return this.playStartedAtSeconds;
  }

  public clampTime(time: number): number {
    const duration = this.getDuration();

    // Guard: if media metadata hasn't loaded yet (duration=0 or NaN), return 0
    // to avoid NaN from modulo-by-zero when looping.
    // Using !(duration > 0) handles 0, negative, NaN, and Infinity correctly.
    if (!(duration > 0)) {
      return 0;
    }

    const startTime = this.startTime();

    // Support negative endTime (e.g., -5 means duration - 5)
    let endTime = this.endTime();
    if (endTime < 0) {
      endTime = duration + endTime;
    }
    endTime = Math.min(endTime, duration);

    const effectiveDuration = endTime - startTime;

    // Guard against zero or negative effective duration
    if (effectiveDuration <= 0) {
      return startTime;
    }

    if (this.loop()) {
      // Loop within the startTime-endTime range
      time = ((time - startTime) % effectiveDuration) + startTime;
    }
    return clamp(startTime, endTime, time);
  }

  protected override collectAsyncResources() {
    super.collectAsyncResources();
    this.seekedMedia();
  }

  protected getErrorReason(errCode?: number) {
    let reason;
    switch (errCode) {
      case 1:
        reason = 'MEDIA_ERR_ABORTED';
        break;
      case 2:
        reason = 'MEDIA_ERR_NETWORK. This might be a 404 error.';
        break;
      case 3:
        reason =
          'MEDIA_ERR_DECODE. This might be an issue with your video file.';
        break;
      case 4:
        reason =
          'MEDIA_ERR_SRC_NOT_SUPPORTED. If you are sure that the path to the video is correct, this might be a CORS error.';
        break;
      default:
        reason = 'UNKNOWN';
    }

    return reason;
  }
}
