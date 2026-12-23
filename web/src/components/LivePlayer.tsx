import { useEffect, useRef, useState } from 'react';
import { wsUrl } from '../api';

type MediaSourceCtor = typeof MediaSource;

function getMediaSource(): MediaSourceCtor | undefined {
  const w = window as unknown as { ManagedMediaSource?: MediaSourceCtor; MediaSource?: MediaSourceCtor };
  return w.ManagedMediaSource ?? w.MediaSource;
}

/**
 * Low-latency live video: fragmented MP4 over a WebSocket fed into Media Source Extensions.
 */
export function LivePlayer({ cameraId, fit = 'contain' }: { cameraId: string; fit?: 'contain' | 'cover' }) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [playing, setPlaying] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const video = videoRef.current!;
    const MS = getMediaSource();
    if (!MS) {
      setError('This browser does not support live video (Media Source Extensions).');
      return;
    }
    let ws: WebSocket | null = null;
    let closed = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let ms: MediaSource | null = null;
    let sb: SourceBuffer | null = null;
    let objectUrl = '';
    let queue: ArrayBuffer[] = [];

    const teardownMedia = () => {
      sb = null;
      if (ms && ms.readyState === 'open') {
        try {
          ms.endOfStream();
        } catch {
          /* ignore */
        }
      }
      ms = null;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      objectUrl = '';
      video.removeAttribute('src');
      video.load();
    };

    const pump = () => {
      if (!sb || sb.updating || !queue.length) return;
      try {
        const b = sb.buffered;
        if (b.length && video.currentTime - b.start(0) > 30) {
          sb.remove(b.start(0), video.currentTime - 10);
          return;
        }
        sb.appendBuffer(queue.shift()!);
      } catch (err) {
        // Decoder error or quota: start over from the next init segment.
        console.warn('live append failed', err);
        queue = [];
        ws?.close();
      }
    };

    const setupSource = (mime: string) => {
      teardownMedia();
      if (!MS.isTypeSupported(mime)) {
        setError(`This browser can't decode this stream (${mime}). Turn on “Transcode” in the device settings.`);
        return;
      }
      setError(null);
      const source = new MS();
      ms = source;
      objectUrl = URL.createObjectURL(source);
      video.disableRemotePlayback = true;
      video.src = objectUrl;
      source.addEventListener(
        'sourceopen',
        () => {
          if (ms !== source) return;
          sb = source.addSourceBuffer(mime);
          sb.mode = 'sequence';
          sb.addEventListener('updateend', pump);
          pump();
        },
        { once: true },
      );
    };

    const connect = () => {
      setPlaying(false);
      ws = new WebSocket(wsUrl(`/api/cameras/${cameraId}/live`));
      ws.binaryType = 'arraybuffer';
      ws.onmessage = (e) => {
        if (typeof e.data === 'string') {
          const msg = JSON.parse(e.data);
          if (msg.type === 'init') {
            queue = [];
            setupSource(msg.mime);
          }
          return;
        }
        queue.push(e.data as ArrayBuffer);
        if (queue.length > 120) {
          // Hopelessly behind (e.g. background tab); reconnect to resync at a keyframe.
          queue = [];
          ws?.close();
          return;
        }
        pump();
      };
      ws.onclose = () => {
        setPlaying(false);
        if (!closed) retry = setTimeout(connect, 1500);
      };
    };

    // Stay close to the live edge.
    const chase = setInterval(() => {
      if (!video.buffered.length) return;
      const end = video.buffered.end(video.buffered.length - 1);
      if (end - video.currentTime > 1.8 || video.currentTime < video.buffered.start(0)) video.currentTime = Math.max(0, end - 0.25);
      if (video.paused) video.play().catch(() => {});
    }, 1000);

    const onPlaying = () => setPlaying(true);
    video.addEventListener('playing', onPlaying);
    connect();

    return () => {
      closed = true;
      clearTimeout(retry);
      clearInterval(chase);
      video.removeEventListener('playing', onPlaying);
      if (ws) {
        ws.onclose = null;
        ws.close();
      }
      teardownMedia();
    };
  }, [cameraId]);

  return (
    <div className="live-player">
      <video ref={videoRef} muted playsInline autoPlay style={{ objectFit: fit }} />
      {error ? (
        <div className="player-overlay error">{error}</div>
      ) : !playing ? (
        <div className="player-overlay">
          <span className="spinner" />
        </div>
      ) : null}
    </div>
  );
}
