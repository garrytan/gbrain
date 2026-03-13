# frozen_string_literal: true

module VideoGensHelper
  # Format seconds into MM:SS for transcript timecodes
  def format_timestamp(seconds)
    return "00:00" unless seconds
    seconds = seconds.to_f
    mins = (seconds / 60).floor
    secs = (seconds % 60).floor
    format("%02d:%02d", mins, secs)
  end
end
