namespace :transcription do
  desc "Show transcription statistics and cost estimate"
  task stats: :environment do
    needs_transcript = ContentMedia.needs_transcript
    total = needs_transcript.count

    puts "Video Transcription Status"
    puts "=" * 50
    puts ""
    puts "Content Media:"
    puts "  Total videos: #{ContentMedia.videos.count}"
    puts "  Needs transcription: #{total}"
    puts "  Already transcribed: #{ContentMedia.videos.where.not(ocr_completed_at: nil).count}"
    puts ""

    if total > 0
      estimate = VideoTranscriber.estimate_cost(needs_transcript)
      puts "Cost Estimate:"
      puts "  Videos with duration: #{estimate[:videos]}"
      puts "  Total duration: #{estimate[:total_minutes]} minutes"
      puts "  Estimated cost: $#{estimate[:estimated_cost]}"
      puts ""
      puts "Note: Videos without duration metadata are not included in estimate"
    end

    # Breakdown by media type
    puts "By Type:"
    puts "  Videos: #{ContentMedia.where(media_type: 'video').count}"
    puts "  Animated GIFs: #{ContentMedia.where(media_type: 'animated_gif').count} (no audio)"
    puts "  YouTube: #{ContentMedia.where(media_type: 'youtube').count} (metadata only)"
  end

  desc "Transcribe all videos needing transcription"
  task all: :environment do
    needs_transcript = ContentMedia.needs_transcript

    if needs_transcript.count == 0
      puts "No videos need transcription"
      exit 0
    end

    puts "Starting batch transcription..."
    puts ""

    transcriber = VideoTranscriber.new(verbose: true)
    stats = transcriber.transcribe_batch(needs_transcript)

    puts ""
    puts "Complete!"
    puts "  Transcribed: #{stats[:processed]}"
    puts "  Skipped: #{stats[:skipped]}"
    puts "  Errors: #{stats[:errors]}"
  end

  desc "Transcribe a single video by ContentMedia ID"
  task :one, [:media_id] => :environment do |_task, args|
    unless args[:media_id]
      puts "Usage: bin/rails 'transcription:one[MEDIA_ID]'"
      exit 1
    end

    media = ContentMedia.find(args[:media_id])

    puts "Transcribing media ##{media.id}..."
    puts "  Type: #{media.media_type}"
    puts "  URL: #{media.original_url&.truncate(60)}"
    puts ""

    transcriber = VideoTranscriber.new(verbose: true)
    result = transcriber.transcribe_single(media)

    puts ""
    case result
    when :success
      puts "Transcript:"
      puts "-" * 50
      puts media.reload.extracted_text
    when :skipped
      puts "Skipped (#{media.youtube? ? 'YouTube' : media.animated_gif? ? 'GIF' : 'already transcribed'})"
    when :error
      puts "Failed to transcribe"
    end
  end

  desc "Show videos with transcripts"
  task list: :environment do
    transcribed = ContentMedia.videos.where.not(extracted_text: nil).order(created_at: :desc).limit(20)

    puts "Recent Transcribed Videos (last 20)"
    puts "=" * 70
    puts ""

    transcribed.each do |media|
      puts "##{media.id} (#{media.media_type})"
      puts "  Source: #{media.content_source&.title&.truncate(50) || media.original_url&.truncate(50)}"
      puts "  Transcript: #{media.extracted_text&.truncate(100)}"
      puts ""
    end

    puts "Total transcribed: #{ContentMedia.videos.where.not(extracted_text: nil).count}"
  end
end
