import React, { useState, useRef, useCallback } from 'react';
import { createRoot } from 'react-dom/client';

interface VideoThumbnailSelectorProps {
  videoUrl: string;
  mediaId: number;
  onClose: () => void;
}

function Spinner() {
  return (
    <svg className="animate-spin h-4 w-4" viewBox="0 0 24 24" fill="none">
      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z" />
    </svg>
  );
}

function VideoThumbnailSelector({ videoUrl, mediaId, onClose }: VideoThumbnailSelectorProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleLoadedMetadata = useCallback((e: React.SyntheticEvent<HTMLVideoElement>) => {
    const video = e.target as HTMLVideoElement;
    setDuration(video.duration);
  }, []);

  const handleSeeked = useCallback((e: React.SyntheticEvent<HTMLVideoElement>) => {
    const video = e.target as HTMLVideoElement;
    setCurrentTime(video.currentTime);
  }, []);

  const handleSliderChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const time = parseFloat(e.target.value);
    setCurrentTime(time);
    if (videoRef.current) {
      videoRef.current.currentTime = time;
    }
  }, []);

  const handleBackdropClick = useCallback((e: React.MouseEvent) => {
    if (e.target === e.currentTarget) {
      onClose();
    }
  }, [onClose]);

  const saveFrame = useCallback(async () => {
    setSaving(true);
    setError(null);

    try {
      const csrfToken = document.querySelector<HTMLMetaElement>('[name="csrf-token"]')?.content || '';

      const response = await fetch(`/admin/content_media/${mediaId}/set_thumbnail`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': csrfToken,
          'Accept': 'application/json',
        },
        body: JSON.stringify({ timestamp: currentTime }),
      });

      const data = await response.json();

      if (data.success) {
        window.location.reload();
      } else {
        setError(data.error || 'Failed to save thumbnail');
        setTimeout(() => setError(null), 5000);
        setSaving(false);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Network error');
      setTimeout(() => setError(null), 5000);
      setSaving(false);
    }
  }, [mediaId, currentTime]);

  const formatTime = (seconds: number): string => {
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    return `${mins}:${secs.toString().padStart(2, '0')}`;
  };

  return (
    <div
      className="fixed inset-0 bg-black/50 flex items-center justify-center z-50"
      onClick={handleBackdropClick}
    >
      <div
        className="bg-white rounded-lg p-6 max-w-3xl w-full mx-4 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 className="text-lg font-semibold text-earth-dark mb-4">Set Video Thumbnail</h2>

        <p className="text-sm text-hills mb-4">
          Scrub to the frame you want to use as the thumbnail, then click Save.
        </p>

        <video
          ref={videoRef}
          src={videoUrl}
          className="w-full rounded bg-black"
          onLoadedMetadata={handleLoadedMetadata}
          onSeeked={handleSeeked}
          preload="metadata"
        />

        <input
          type="range"
          min={0}
          max={duration || 1}
          step={0.1}
          value={currentTime}
          onChange={handleSliderChange}
          className="w-full mt-4 accent-bridge"
        />

        <div className="text-sm text-hills mt-1">
          {formatTime(currentTime)} / {formatTime(duration)}
        </div>

        {error && (
          <div className="text-red-600 text-sm mt-3 p-2 bg-red-50 rounded">
            {error}
          </div>
        )}

        <div className="flex justify-end gap-3 mt-6">
          <button
            onClick={onClose}
            className="px-4 py-2 text-sm border border-fog-dark rounded hover:bg-fog transition-colors"
            disabled={saving}
          >
            Cancel
          </button>
          <button
            onClick={saveFrame}
            disabled={saving}
            className="px-4 py-2 text-sm bg-bridge text-white rounded hover:bg-bridge/90 transition-colors disabled:opacity-50 flex items-center gap-2"
          >
            {saving ? (
              <>
                <Spinner />
                Extracting frame...
              </>
            ) : (
              'Save as Thumbnail'
            )}
          </button>
        </div>
      </div>
    </div>
  );
}

// Function to open the modal - exposed on window for use from Stimulus
export function openVideoThumbnailSelector(videoUrl: string, mediaId: number): void {
  const container = document.createElement('div');
  container.id = 'video-thumbnail-modal';
  document.body.appendChild(container);

  const root = createRoot(container);

  const handleClose = () => {
    root.unmount();
    container.remove();
  };

  root.render(
    <VideoThumbnailSelector
      videoUrl={videoUrl}
      mediaId={mediaId}
      onClose={handleClose}
    />
  );
}

// Expose on window for Stimulus controller access (IIFE bundles can't use ES imports)
declare global {
  interface Window {
    openVideoThumbnailSelector: typeof openVideoThumbnailSelector;
  }
}
window.openVideoThumbnailSelector = openVideoThumbnailSelector;

export default VideoThumbnailSelector;
