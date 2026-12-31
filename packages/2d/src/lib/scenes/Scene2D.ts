import type {
  AssetInfo,
  FullSceneDescription,
  Inspectable,
  InspectedAttributes,
  InspectedElement,
  Scene,
  ThreadGeneratorFactory,
} from '@revideo/core';
import {
  GeneratorScene,
  SceneRenderEvent,
  Vector2,
  transformVectorAsPoint,
  useLogger,
} from '@revideo/core';
import type {Node} from '../components';
import {Audio, Camera, Media, Video, View2D} from '../components';
import {is} from '../utils';

export class Scene2D extends GeneratorScene<View2D> implements Inspectable {
  private view: View2D | null = null;
  private registeredNodes = new Map<string, Node>();
  private readonly nodeCounters = new Map<string, number>();
  private assetHash = Date.now().toString();

  public constructor(
    description: FullSceneDescription<ThreadGeneratorFactory<View2D>>,
  ) {
    super(description);
    this.recreateView();
    if (import.meta.hot) {
      import.meta.hot.on('revideo:assets', () => {
        this.assetHash = Date.now().toString();
        this.getView().assetHash(this.assetHash);
      });
    }
  }

  public getView(): View2D {
    return this.view!;
  }

  public override async next(): Promise<void> {
    this.getView()
      ?.playbackState(this.playback.state)
      .globalTime(this.playback.time);
    await super.next();
    for (const node of this.registeredNodes.values()) {
      if (node instanceof Media) {
        node.settlePlaybackAnchor();
      }
    }
  }

  public async draw(context: CanvasRenderingContext2D) {
    context.save();
    this.renderLifecycle.dispatch([SceneRenderEvent.BeforeRender, context]);
    context.save();
    this.renderLifecycle.dispatch([SceneRenderEvent.BeginRender, context]);
    this.getView()
      .playbackState(this.playback.state)
      .globalTime(this.playback.time)
      .fps(this.playback.fps);
    await this.getView().render(context);
    this.renderLifecycle.dispatch([SceneRenderEvent.FinishRender, context]);
    context.restore();
    this.renderLifecycle.dispatch([SceneRenderEvent.AfterRender, context]);
    context.restore();
  }

  public override reset(previousScene?: Scene): Promise<void> {
    for (const key of this.registeredNodes.keys()) {
      try {
        this.registeredNodes.get(key)!.dispose();
      } catch (e: any) {
        this.logger.error(e);
      }
    }
    this.registeredNodes.clear();
    this.registeredNodes = new Map<string, Node>();
    this.nodeCounters.clear();
    this.recreateView();

    return super.reset(previousScene);
  }

  public inspectPosition(x: number, y: number): InspectedElement | null {
    const node = this.getNodeByPosition(x, y);
    return node?.key;
  }

  public getNodeByPosition(x: number, y: number): Node | null {
    return this.execute(() => this.getView().hit(new Vector2(x, y)) ?? null);
  }

  public validateInspection(
    element: InspectedElement | null,
  ): InspectedElement | null {
    return this.getNode(element)?.key ?? null;
  }

  public inspectAttributes(
    element: InspectedElement,
  ): InspectedAttributes | null {
    const node = this.getNode(element);
    if (!node) return null;

    const attributes: Record<string, any> = {
      stack: node.creationStack,
      key: node.key,
    };
    for (const {key, meta, signal} of node) {
      if (!meta.inspectable) continue;
      attributes[key] = signal();
    }

    return attributes;
  }

  public drawOverlay(
    element: InspectedElement,
    matrix: DOMMatrix,
    context: CanvasRenderingContext2D,
  ): void {
    const node = this.getNode(element);
    if (node) {
      this.execute(() => {
        const cameras = this.getView().findAll(is(Camera));
        const parentCameras = [];
        for (const camera of cameras) {
          const scene = camera.scene();
          if (!scene) continue;

          if (scene === node || scene.findFirst(n => n === node)) {
            parentCameras.push(camera);
          }
        }

        if (parentCameras.length > 0) {
          for (const camera of parentCameras) {
            try {
              const cameraParent = camera.parent();
              const cameraParentToWorld = cameraParent ? cameraParent.localToWorld() : new DOMMatrix();
              const cameraLocalToParent = camera.localToParent().inverse();
              const nodeLocalToWorld = node.localToWorld();

              node.drawOverlay(
                context,
                matrix
                  .multiply(cameraParentToWorld)
                  .multiply(cameraLocalToParent)
                  .multiply(nodeLocalToWorld),
              );
            } catch {
              // DOMMatrixReadOnly.multiply can throw on NaN-corrupted matrices
            }
          }
        } else {
          try {
            node.drawOverlay(context, matrix.multiply(node.localToWorld()));
          } catch {
            // DOMMatrixReadOnly.multiply can throw on NaN-corrupted matrices
          }
        }
      });
    }
  }

  public transformMousePosition(x: number, y: number): Vector2 | null {
    return transformVectorAsPoint(
      new Vector2(x, y),
      this.getView().localToParent().inverse(),
    );
  }

  public registerNode(node: Node, key?: string): [string, () => void] {
    const className = node.constructor?.name ?? 'unknown';
    const counter = (this.nodeCounters.get(className) ?? 0) + 1;
    this.nodeCounters.set(className, counter);

    if (key && this.registeredNodes.has(key)) {
      useLogger().error({
        message: `Duplicated node key: "${key}".`,
        inspect: key,
        stack: new Error().stack,
      });
      key = undefined;
    }

    key ??= `${this.name}/${className}[${counter}]`;
    this.registeredNodes.set(key, node);
    const currentNodeMap = this.registeredNodes;
    return [key, () => currentNodeMap.delete(key!)];
  }

  public getNode(key: any): Node | null {
    if (typeof key !== 'string') return null;
    return this.registeredNodes.get(key) ?? null;
  }

  public *getDetachedNodes() {
    for (const node of this.registeredNodes.values()) {
      if (!node.parent() && node !== this.view) yield node;
    }
  }

  public override getMediaAssets(): Array<AssetInfo> {
    // Current scene time used to detect audios whose natural duration has
    // already elapsed. Computed from playback frame to avoid relying on
    // useThread() which is not available outside generator contexts.
    const currentSceneTime = this.playback.frame / this.playback.fps;
    // Audio started inside a scene's playback is anchored to the frame
    // counter (Media.getPositionAtFrame): its position and end follow from the
    // frames played since play(), the same in every render worker.
    const frame = this.playback.frame;
    const fps = this.playback.fps;

    // Exclude detached nodes (parent() === null). Such nodes were removed
    // from the tree via remove() (e.g., user/engine cleanup of completed SFX)
    // but remain in registeredNodes until dispose() is called. Without this
    // check, completed audios that were detached can still be collected and
    // re-emitted at the worker's start frame in range renders.
    const allAudios = Array.from(this.registeredNodes.values())
      .filter((node): node is Audio => node instanceof Audio)
      .filter(audio => audio.parent() !== null);

    const playingVideos = Array.from(this.registeredNodes.values())
      .filter((node): node is Video => node instanceof Video)
      .filter(video => video.parent() !== null)
      .filter(video => (video as Video).isPlaying());

    // Filter out audio that has finished playing
    // Looping audio is not filtered out since it will continue playing
    const playingAudios = allAudios
      .filter(audio => {
        const isPlaying = (audio as Audio).isPlaying();
        if (!isPlaying) return false;
        
        // Looping audio should always be included
        if (audio.loop()) return true;

        const finishedAtFrame = (audio as Audio).hasFinishedAtFrame(frame, fps);
        if (finishedAtFrame !== null) return !finishedAtFrame;

        // Use absolute scene-time tracking to detect finished audio.
        // Unlike currentTime/duration check, this is reliable even when
        // the audio's internal time signal is bound to a thread that no
        // longer ticks (e.g., SFX scheduled before a worker's frame range
        // during a range render). Without this, such audios remain
        // playing=true with currentTime stuck at 0, and would otherwise
        // be re-emitted at the worker's start frame.
        if ((audio as Audio).hasNaturallyFinished(currentSceneTime)) {
          return false;
        }
        
        const currentTime = audio.getCurrentTime();
        const duration = audio.getDuration();
        
        // Skip if duration is not available yet
        if (!duration || duration <= 0 || isNaN(duration)) return true;
        
        // Filter out audio that has finished playing (currentTime reached duration)
        // Only filter if currentTime is actually moving (not stuck at 0)
        if (currentTime > 0 && currentTime >= duration - 0.01) {
          return false;
        }
        
        // Keep all other playing audio
        return true;
      });

    const returnObjects: AssetInfo[] = [];

    returnObjects.push(
      ...playingVideos.map(vid => ({
        key: vid.key,
        type: 'video' as const,
        src: vid.src(),
        decoder: vid.decoder(),
        playbackRate:
          typeof vid.playbackRate === 'function'
            ? vid.playbackRate()
            : vid.playbackRate,
        volume: vid.getVolume(),
        currentTime: vid.getCurrentTime(),
        duration: vid.getDuration(),
      })),
    );

    returnObjects.push(
      ...playingAudios.map(audio => {
        const anchored = (audio as Audio).getPositionAtFrame(frame, fps);
        let currentTime = anchored ?? audio.getCurrentTime();
        const duration = audio.getDuration();
        const isLooping = audio.loop();

        // Recompute currentTime from absolute scene-time when the audio's
        // internal time signal is unreliable (stuck at 0). This happens when
        // the audio was started inside a thread that is no longer the active
        // thread (common during range-render seek). Without this, looping
        // audio (e.g., BGM) is reported with currentTime=0 at every frame
        // and gets emitted from source offset 0 instead of its true position.
        // Only needed for audio that is not anchored to the frame counter.
        const playStartedAt = (audio as Audio).getPlayStartedAt();
        if (
          anchored === null &&
          playStartedAt !== null &&
          duration &&
          duration > 0 &&
          !isNaN(duration) &&
          isFinite(duration)
        ) {
          const elapsed = currentSceneTime - playStartedAt;
          if (elapsed > 0) {
            const accurate = isLooping
              ? elapsed % duration
              : Math.min(elapsed, duration);
            // Prefer the accurate value when the reported currentTime
            // appears to be stuck (significantly behind elapsed).
            if (currentTime < accurate - 0.05) {
              currentTime = accurate;
            }
          }
        }
        
        return {
          key: audio.key,
          type: 'audio' as const,
          src: audio.src(),
          playbackRate:
            typeof audio.playbackRate === 'function'
              ? audio.playbackRate()
              : audio.playbackRate,
          volume: audio.getVolume(),
          currentTime: currentTime,
          duration: duration,
          loop: isLooping,
        };
      }),
    );

    return returnObjects;
  }

  public override stopAllMedia() {
    const playingMedia = Array.from(this.registeredNodes.values())
      .filter((node): node is Media => node instanceof Media)
      .filter(video => (video as Media).isPlaying());

    for (const media of playingMedia) {
      media.dispose();
    }
  }

  public override adjustVolume(volumeScale: number) {
    const mediaNodes = Array.from(this.registeredNodes.values()).filter(
      (node): node is Media => node instanceof Media,
    );

    for (const media of mediaNodes) {
      media.setVolume(media.getVolume() * volumeScale);
    }
  }

  protected recreateView() {
    this.execute(() => {
      const size = this.getSize();
      this.view = new View2D({
        position: size.scale(this.resolutionScale / 2),
        scale: this.resolutionScale,
        assetHash: this.assetHash,
        size,
      });
    });
  }
}
