# Fetches, processes, and analyzes media from a URL.
#
# Pipeline:
#   1. url_fetch    — UrlContentFetcher downloads/transcribes content
#   2. media_processing — ContentMediaProcessor handles OCR/transcription
#   3. analysis     — MediaAnalysisService extracts newsworthy beats
#
class MediaIngestJob < ApplicationJob
  include ProcessingRunnable

  self.priority = Priority::Admin::Async
  retry_on StandardError, wait: :polynomially_longer, attempts: 3

  TIMEOUT = 10.minutes

  def perform(content_source_id, content_media_id = nil)
    @source = ContentSource.find(content_source_id)
    @media = content_media_id ? ContentMedia.unscoped.find(content_media_id) : nil

    start_processing_run!(target: @source, content_source: @source)

    Timeout.timeout(TIMEOUT) do
      # Step 1: Fetch content from URL
      with_outcome(:url_fetch, content_source: @source) do
        UrlContentFetcher.fetch(@source.source_url, source: @source)
      end

      # Step 2: Process media (download, OCR, transcription)
      with_outcome(:media_processing, content_source: @source) do
        ContentMediaProcessor.process(@source)
      end

      # Refresh media — processing may have updated or created it
      @media&.reload
      @media ||= @source.content_media.first

      # For YouTube: copy transcript from source to media
      if @media && @source.youtube_video? && @media.extracted_text.blank? && @source.raw_content.present?
        @media.update!(extracted_text: @source.raw_content)
      end

      # Step 3: Analysis (if text content available)
      if @media&.needs_analysis?
        with_outcome(:analysis, content_media: @media) do
          MediaAnalysisService.analyze!(@media)
        end
      end
    end

    complete_processing_run!(final_step: "complete")
  rescue Timeout::Error
    timeout_processing_run!(final_step: "timeout")
  rescue => e
    fail_processing_run!(error: e, final_step: "failed")
    raise
  end
end
