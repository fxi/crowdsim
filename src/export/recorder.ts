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

export interface ReelRecordHandle {
  stop: () => void;
}

export function startWebmRecording(
  canvas: HTMLCanvasElement,
  durationMs: number,
  onProgress: (pct: number) => void,
  onFinish: () => void,
): ReelRecordHandle {
  const stream = canvas.captureStream(60);
  const mimeCandidates = [
    'video/webm;codecs=vp9',
    'video/webm;codecs=vp8',
    'video/webm',
  ];
  const mimeType = mimeCandidates.find((m) => MediaRecorder.isTypeSupported(m)) ?? '';

  const recorder = new MediaRecorder(stream, {
    ...(mimeType ? { mimeType } : {}),
    videoBitsPerSecond: 14_000_000,
  });

  const chunks: BlobPart[] = [];
  recorder.ondataavailable = (ev) => {
    if (ev.data && ev.data.size > 0) chunks.push(ev.data);
  };

  const startedAt = performance.now();
  let stopped = false;

  const timer = window.setInterval(() => {
    const elapsed = performance.now() - startedAt;
    const pct = Math.min(100, Math.round((elapsed / durationMs) * 100));
    onProgress(pct);
    if (elapsed >= durationMs && !stopped) {
      stop();
    }
  }, 120);

  recorder.onstop = () => {
    window.clearInterval(timer);
    const blob = new Blob(chunks, { type: mimeType || 'video/webm' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `escaladexpo_reel_${Date.now()}.webm`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    onFinish();
  };

  recorder.start(250);

  const stop = () => {
    if (stopped) return;
    stopped = true;
    window.clearInterval(timer);
    if (recorder.state !== 'inactive') {
      recorder.stop();
    }
  };

  return { stop };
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
 * Uses File System Access API when available (Chrome/Edge on macOS),
 * or falls back to a short 12-frame keyframe batch download.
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
      return; // User canceled picker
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
      // Yield to browser UI every 4 frames
      if (i % 4 === 0) {
        await new Promise((r) => setTimeout(r, 0));
      }
    }
    return;
  }

  // Fallback for browsers without showDirectoryPicker: export 12 evenly spaced keyframes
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
