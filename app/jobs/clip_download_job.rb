# frozen_string_literal: true

class ClipDownloadJob < ApplicationJob
  self.priority = Priority::Pipeline

  def perform(video_gen_id)
    video_gen = VideoGen.find(video_gen_id)
    ClipDownloadService.new(video_gen).download_clips!
  end
end
