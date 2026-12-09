import { ArrayBufferTarget, Muxer } from 'mp4-muxer';

export function downloadCanvasPng(canvas: HTMLCanvasElement, filename: string): void {
  canvas.toBlob((blob) => {
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }, 'image/png');
}

export type Mp4Preset = 'whatsapp' | 'reel';

export interface Mp4ExportOptions {
  preset: Mp4Preset;
  durationSec: number;
  stepAndRender: (frameIndex: number, fps: number) => void;
  onProgress: (pct: number, frame: number, total: number) => void;
  shouldCancel: () => boolean;
}

const H264_CANDIDATES = [
  'avc1.4d002a', // Main Profile Level 4.2 (best WhatsApp + Instagram + iOS/Android compatibility)
  'avc1.42E028', // Constrained Baseline Level 4.0
  'avc1.64002a', // High Profile Level 4.2
];

async function pickSupportedH264Config(
  width: number,
  height: number,
  fps: number,
  bitrate: number,
): Promise<VideoEncoderConfig | null> {
  if (typeof VideoEncoder === 'undefined' || typeof VideoFrame === 'undefined') {
    return null;
  }

  for (const codec of H264_CANDIDATES) {
    const config: VideoEncoderConfig = {
      codec,
      width,
      height,
      bitrate,
      framerate: fps,
      avc: { format: 'avc' },
      hardwareAcceleration: 'prefer-hardware',
    };
    try {
      const support = await VideoEncoder.isConfigSupported(config);
      if (support.supported) return config;
    } catch {
      // Try next candidate
    }
  }

  // Fallback without hardware preference
  for (const codec of H264_CANDIDATES) {
    const config: VideoEncoderConfig = {
      codec,
      width,
      height,
      bitrate,
      framerate: fps,
      avc: { format: 'avc' },
    };
    try {
      const support = await VideoEncoder.isConfigSupported(config);
      if (support.supported) return config;
    } catch {
      // Try next candidate
    }
  }

  return null;
}

/**
 * Deterministic MP4 (H.264 + faststart) exporter using WebCodecs + mp4-muxer.
 * Produces standard yuv420p H.264 MP4 files compatible with WhatsApp & Instagram Reels.
 */
export async function exportMp4Video(
  canvas: HTMLCanvasElement,
  opts: Mp4ExportOptions,
): Promise<{ ok: boolean; error?: string }> {
  const width = canvas.width;
  const height = canvas.height;
  const fps = opts.preset === 'whatsapp' ? 30 : 60;
  const bitrate = opts.preset === 'whatsapp' ? 5_200_000 : 10_500_000;
  const totalFrames = Math.round(opts.durationSec * fps);

  const encoderConfig = await pickSupportedH264Config(width, height, fps, bitrate);
  if (!encoderConfig) {
    return {
      ok: false,
      error: 'WebCodecs H.264 non supporté par ce navigateur (utiliser Chrome, Edge ou Safari récent).',
    };
  }

  const target = new ArrayBufferTarget();
  const muxer = new Muxer({
    target,
    video: {
      codec: 'avc',
      width,
      height,
    },
    fastStart: 'in-memory',
    firstTimestampBehavior: 'offset',
  });

  let encodeError: string | null = null;
  const encoder = new VideoEncoder({
    output: (chunk, meta) => {
      muxer.addVideoChunk(chunk, meta);
    },
    error: (err) => {
      encodeError = err.message || 'Erreur VideoEncoder';
    },
  });

  encoder.configure(encoderConfig);

  const frameDurationUs = Math.round(1_000_000 / fps);
  const keyFrameInterval = fps * 2; // Keyframe every 2s for crisp mobile seeking

  for (let i = 0; i < totalFrames; i++) {
    if (opts.shouldCancel() || encodeError) break;

    opts.stepAndRender(i, fps);

    // Backpressure: wait briefly if hardware encoder queue builds up
    while (encoder.encodeQueueSize > 6 && !encodeError) {
      await new Promise((r) => setTimeout(r, 8));
    }
    if (encodeError) break;

    const frame = new VideoFrame(canvas, {
      timestamp: i * frameDurationUs,
      duration: frameDurationUs,
    });
    encoder.encode(frame, { keyFrame: i % keyFrameInterval === 0 });
    frame.close();

    if (i % 3 === 0 || i === totalFrames - 1) {
      const pct = Math.round(((i + 1) / totalFrames) * 100);
      opts.onProgress(pct, i + 1, totalFrames);
      await new Promise((r) => setTimeout(r, 0));
    }
  }

  if (encodeError) {
    try {
      encoder.close();
    } catch {
      // ignore
    }
    return { ok: false, error: encodeError };
  }

  await encoder.flush();
  encoder.close();

  if (opts.shouldCancel()) {
    return { ok: false };
  }

  muxer.finalize();
  const blob = new Blob([target.buffer], { type: 'video/mp4' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  const tag = opts.preset === 'whatsapp' ? 'whatsapp_30fps' : 'reel_60fps';
  a.download = `escaladexpo_${tag}_${width}x${height}.mp4`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 2500);

  return { ok: true };
}

interface DirHandleLike {
  getFileHandle(name: string, opts: { create: boolean }): Promise<{
    createWritable(): Promise<{
      write(data: Blob): Promise<void>;
      close(): Promise<void>;
    }>;
  }>;
}

/**
 * Deterministic frame-by-frame PNG sequence export.
 */
export async function exportPngSequence(
  canvas: HTMLCanvasElement,
  totalFrames: number,
  stepAndRender: (frameIndex: number) => void,
  onProgress: (frame: number, total: number) => void,
): Promise<void> {
  const picker = (window as unknown as { showDirectoryPicker?: () => Promise<DirHandleLike> })
    .showDirectoryPicker;

  if (picker) {
    let dirHandle: DirHandleLike;
    try {
      dirHandle = await picker();
    } catch {
      return;
    }

    for (let i = 0; i < totalFrames; i++) {
      stepAndRender(i);
      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob((b) => resolve(b), 'image/png'),
      );
      if (blob) {
        const name = `frame_${String(i).padStart(4, '0')}.png`;
        const fileHandle = await dirHandle.getFileHandle(name, { create: true });
        const writable = await fileHandle.createWritable();
        await writable.write(blob);
        await writable.close();
      }
      onProgress(i + 1, totalFrames);
      if (i % 4 === 0) {
        await new Promise((r) => setTimeout(r, 0));
      }
    }
    return;
  }

  const fallbackCount = Math.min(12, totalFrames);
  const stride = Math.max(1, Math.floor(totalFrames / fallbackCount));
  for (let k = 0; k < fallbackCount; k++) {
    for (let s = 0; s < stride; s++) {
      stepAndRender(k * stride + s);
    }
    downloadCanvasPng(canvas, `frame_${String(k).padStart(4, '0')}.png`);
    onProgress(k + 1, fallbackCount);
    await new Promise((r) => setTimeout(r, 140));
  }
}
