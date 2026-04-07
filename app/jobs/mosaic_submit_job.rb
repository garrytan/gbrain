# frozen_string_literal: true

class MosaicSubmitJob < ApplicationJob
  self.priority = Priority::Admin::Async
  retry_on MosaicApiService::MosaicServerError, wait: :polynomially_longer, attempts: 3
  retry_on MosaicApiService::MosaicRateLimitError, wait: :polynomially_longer, attempts: 3

  def perform(video_gen_id)
    video_gen = VideoGen.find(video_gen_id)
    MosaicSubmitService.new(video_gen).submit!
  rescue MosaicApiService::MosaicClientError, MosaicApiService::MosaicAuthError => e
    # Permanent errors — don't retry
    video_gen&.fail!(e.message)
    raise
  end
end
