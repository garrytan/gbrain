namespace :transcription do
  desc "Check ffmpeg installation and test audio extraction"
  task check: :environment do
    puts "ffmpeg Check"
    puts "=" * 50
    puts ""

    # Check if ffmpeg exists
    ffmpeg_path = `which ffmpeg`.strip
    if ffmpeg_path.empty?
      puts "❌ ffmpeg not found in PATH"
      puts ""
      puts "Install with: brew install ffmpeg"
      exit 1
    end

    puts "✓ ffmpeg found: #{ffmpeg_path}"

    # Get version
    version = `ffmpeg -version 2>&1`.lines.first&.strip
    puts "✓ Version: #{version}"
    puts ""

    # Check for libmp3lame (needed for audio extraction)
    config = `ffmpeg -version 2>&1`.lines.find { |l| l.include?("configuration:") }
    if config&.include?("--enable-libmp3lame")
      puts "✓ libmp3lame enabled (required for MP3 encoding)"
    else
      puts "⚠ libmp3lame not detected - MP3 encoding may fail"
    end
    puts ""

    # Test audio extraction with a sample video if one exists
    puts "Testing audio extraction..."
    test_video = ContentMedia.videos.joins(:file_attachment).first

    if test_video.nil?
      puts "  No video found in database to test with"
      puts "  Skipping extraction test"
    else
      puts "  Using media ##{test_video.id} (#{test_video.media_type})"

      begin
        Tempfile.create(["test_video", ".mp4"], binmode: true) do |tempfile|
          tempfile.write(test_video.attached_file.download)
          tempfile.rewind

          input_size = File.size(tempfile.path)
          puts "  Input: #{(input_size / 1.megabyte.to_f).round(2)}MB"

          audio_path = tempfile.path.sub(/\.\w+$/, ".mp3")

          # Run ffmpeg
          success = system(
            "ffmpeg", "-i", tempfile.path,
            "-vn",               # No video
            "-acodec", "libmp3lame",
            "-ab", "64k",        # 64kbps
            "-ac", "1",          # Mono
            "-y",                # Overwrite
            audio_path,
            out: File::NULL, err: File::NULL
          )

          if success && File.exist?(audio_path)
            output_size = File.size(audio_path)
            puts "  Output: #{(output_size / 1.kilobyte.to_f).round(1)}KB"
            puts "  ✓ Audio extraction works!"
            File.delete(audio_path)
          else
            puts "  ❌ ffmpeg failed to extract audio"
            puts ""
            puts "  Try running manually to see error:"
            puts "  ffmpeg -i /path/to/video.mp4 -vn -acodec libmp3lame -ab 64k -ac 1 output.mp3"
            exit 1
          end
        end
      rescue => e
        puts "  ❌ Error: #{e.message}"
        exit 1
      end
    end

    puts ""
    puts "All checks passed! ✓"
  end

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
    # Set up logging to file AND stdout per CLAUDE.md
    log_file = Rails.root.join("log", "transcription.log")
    file = File.open(log_file, "w")
    file.sync = true

    original_stdout = $stdout
    original_stderr = $stderr

    tee_class = Class.new do
      def initialize(file, original)
        @file = file
        @original = original
      end
      def write(str)
        @file.write(str)
        @original.write(str)
      end
      def puts(*args)
        args.each { |a| write("#{a}\n") }
      end
      def flush
        @file.flush
        @original.flush
      end
    end

    $stdout = tee_class.new(file, original_stdout)
    $stderr = tee_class.new(file, original_stderr)

    at_exit { $stdout = original_stdout; $stderr = original_stderr; file.close }

    puts "Log file: #{log_file}"
    puts ""

    begin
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
    rescue => e
      puts ""
      puts "FATAL: #{e.class}: #{e.message}"
      puts e.backtrace.first(15).join("\n")
      raise
    end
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
