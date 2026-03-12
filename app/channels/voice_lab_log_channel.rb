# frozen_string_literal: true

# Streams live subprocess output for VoiceLabRun eval/generation jobs.
# Clients subscribe with { run_id: 123 } and receive incremental log chunks.
class VoiceLabLogChannel < ApplicationCable::Channel
  def subscribed
    run = VoiceLabRun.find_by(id: params[:run_id])
    if run && current_user&.admin?
      stream_from "voice_lab_log_#{params[:run_id]}"
    else
      reject
    end
  end
end
