import React from 'react';

interface AIImage {
  index: number;
  media_id: number | null;
  concept: string;
  url: string | null;
  status: 'ready' | 'generating' | 'error' | 'content_policy_error';
}

interface BundlePhoto {
  media_id: number;
  url: string | null;
  source: string | null;
}

export interface ImageWorkshopData {
  ai_images: AIImage[];
  bundle_photos: BundlePhoto[];
  selected_index: number | null;
  status?: string;
}

interface ImageWorkshopGridProps {
  data: ImageWorkshopData;
  onSelect?: (mediaId: number, index: number) => void;
}

function ImageSkeleton() {
  return (
    <div className="aspect-[16/9] bg-fog/40 rounded-lg animate-pulse flex items-center justify-center">
      <svg className="w-8 h-8 text-hills/30" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M2.25 15.75l5.159-5.159a2.25 2.25 0 013.182 0l5.159 5.159m-1.5-1.5l1.409-1.409a2.25 2.25 0 013.182 0l2.909 2.909M3.75 21h16.5A2.25 2.25 0 0022.5 18.75V5.25A2.25 2.25 0 0020.25 3H3.75A2.25 2.25 0 001.5 5.25v13.5A2.25 2.25 0 003.75 21z" />
      </svg>
    </div>
  );
}

function ImageCard({ image, isSelected, onClick }: {
  image: AIImage;
  isSelected: boolean;
  onClick: () => void;
}) {
  if (image.status === 'generating') {
    return (
      <div className="space-y-2">
        <ImageSkeleton />
        <p className="text-xs text-hills italic truncate">{image.concept}</p>
      </div>
    );
  }

  if (image.status === 'error' || image.status === 'content_policy_error' || !image.url) {
    return (
      <div className="space-y-2">
        <div className="aspect-[16/9] bg-fog/20 rounded-lg border border-fog-dark/30 flex items-center justify-center">
          <span className="text-xs text-hills/50">
            {image.status === 'content_policy_error' ? 'Content policy' : 'Failed'}
          </span>
        </div>
        <p className="text-xs text-hills italic truncate">{image.concept}</p>
      </div>
    );
  }

  return (
    <div className="space-y-2 cursor-pointer group" onClick={onClick}>
      <div className={`relative rounded-lg overflow-hidden ${isSelected ? 'ring-2 ring-bridge' : 'ring-1 ring-fog-dark/30 group-hover:ring-bridge/50'} transition-all`}>
        <img
          src={image.url}
          alt={image.concept}
          className="w-full aspect-[16/9] object-cover"
          loading="lazy"
        />
        {isSelected && (
          <div className="absolute top-2 right-2 w-6 h-6 bg-bridge rounded-full flex items-center justify-center">
            <svg className="w-4 h-4 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M5 13l4 4L19 7" />
            </svg>
          </div>
        )}
        <div className="absolute bottom-0 left-0 right-0 bg-gradient-to-t from-black/60 to-transparent px-2 py-1.5">
          <span className="text-xs font-medium text-white">Option {image.index}</span>
        </div>
      </div>
      <p className="text-xs text-hills leading-snug line-clamp-2">{image.concept}</p>
    </div>
  );
}

export function ImageWorkshopGrid({ data, onSelect }: ImageWorkshopGridProps) {
  const { ai_images, bundle_photos, selected_index } = data;

  return (
    <div className="p-4 space-y-6">
      {/* AI-generated images */}
      <div>
        <h3 className="text-xs font-medium text-hills uppercase tracking-wide mb-3">
          AI-Generated Options
        </h3>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          {ai_images.map((image) => (
            <ImageCard
              key={image.index}
              image={image}
              isSelected={selected_index === image.index}
              onClick={() => {
                if (image.media_id && onSelect) {
                  onSelect(image.media_id, image.index);
                }
              }}
            />
          ))}
        </div>
      </div>

      {/* Bundle photos */}
      {bundle_photos.length > 0 && (
        <div>
          <h3 className="text-xs font-medium text-hills uppercase tracking-wide mb-3">
            Source Photos
          </h3>
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
            {bundle_photos.map((photo) => (
              <div key={photo.media_id} className="space-y-1 cursor-pointer group">
                <div className="rounded-lg overflow-hidden ring-1 ring-fog-dark/30 group-hover:ring-bridge/50 transition-all">
                  {photo.url ? (
                    <img
                      src={photo.url}
                      alt={photo.source || 'Source photo'}
                      className="w-full aspect-[16/9] object-cover"
                      loading="lazy"
                    />
                  ) : (
                    <div className="aspect-[16/9] bg-fog/20 flex items-center justify-center">
                      <span className="text-xs text-hills/50">No preview</span>
                    </div>
                  )}
                </div>
                {photo.source && (
                  <p className="text-[10px] text-hills truncate">{photo.source}</p>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Selection hint */}
      {selected_index == null && ai_images.some(img => img.status === 'ready') && (
        <p className="text-xs text-hills text-center">
          Click an image to select it as the featured image
        </p>
      )}
    </div>
  );
}
