import DOMPurify from 'dompurify';
import { PostContext } from './types';

export function DraftPreview({ post }: { post: PostContext }) {
  return (
    <div className="p-5 max-w-none">
      {/* Channels */}
      {post.channels.length > 0 && (
        <div className="flex gap-1.5 mb-3">
          {post.channels.map(ch => (
            <span key={ch} className="text-[10px] font-medium uppercase tracking-wider text-hills bg-fog px-2 py-0.5 rounded">
              {ch}
            </span>
          ))}
        </div>
      )}

      {/* Title */}
      <h1 className="font-display text-2xl font-bold text-earth-dark leading-tight mb-1">
        {post.title}
      </h1>

      {/* Subtitle */}
      {post.subtitle && (
        <p className="text-sm text-hills mb-4">{post.subtitle}</p>
      )}

      {/* TLDR */}
      {post.tldr && (
        <div className="bg-fog/60 rounded px-3 py-2 mb-5 border-l-2 border-bridge/40">
          <p className="text-xs font-medium text-hills uppercase tracking-wide mb-0.5">TL;DR</p>
          <div
            className="text-sm text-earth leading-relaxed [&>p]:m-0"
            dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(post.tldr_html || post.tldr) }}
          />
        </div>
      )}

      {/* Image Caption */}
      {post.image_caption && (
        <div
          className="italic text-sm text-hills mb-4"
          dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(post.image_caption_html || post.image_caption) }}
        />
      )}

      {/* Body */}
      <div
        className="prose prose-sm max-w-none text-earth
          prose-headings:text-earth-dark prose-headings:font-display
          prose-a:text-bridge prose-a:no-underline hover:prose-a:underline
          prose-blockquote:border-bridge/30 prose-blockquote:text-hills
          prose-strong:text-earth-dark"
        dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(post.body_html || post.body) }}
      />
    </div>
  );
}
