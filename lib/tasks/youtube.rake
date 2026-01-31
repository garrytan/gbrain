namespace :youtube do
  desc "Show YouTube transcript statistics"
  task stats: :environment do
    puts "YouTube Media Statistics:"
    puts "  Total: #{ContentMedia.youtube.count}"
    puts "  With transcript: #{ContentMedia.youtube.where.not(extracted_text: nil).count}"
    puts "  Pending: #{ContentMedia.youtube.where(processing_status: 'pending').count}"
    puts "  Complete: #{ContentMedia.youtube.where(processing_status: 'complete').count}"
    puts "  Failed: #{ContentMedia.youtube.where(processing_status: 'error').count}"
    puts "  Retriable: #{ContentMedia.youtube.retriable.count}"
  end

  desc "Retry failed YouTube transcript fetches"
  task retry_failed: :environment do
    include GracefulShutdown

    failed = ContentMedia.youtube.retriable
    puts "Found #{failed.count} retriable YouTube media"

    failed.find_each.with_index do |media, idx|
      break if should_stop?

      puts "[#{idx + 1}/#{failed.count}] Retrying #{media.source_id}..."
      media.reset_for_retry!
      result = YoutubeTranscriptService.fetch_and_store(media, verbose: true)
      puts "  Result: #{result[:success] ? 'success' : result[:error]}"
    end
  end

  desc "Fetch transcript for specific video"
  task :transcribe, [:video_id] => :environment do |t, args|
    unless args[:video_id]
      puts "Usage: rake youtube:transcribe[VIDEO_ID]"
      exit 1
    end

    media = ContentMedia.find_by(media_type: :youtube, source_id: args[:video_id])

    unless media
      puts "No ContentMedia found for video #{args[:video_id]}"
      puts "Fetching transcript directly..."
      service = YoutubeTranscriptService.new(verbose: true)
      result = service.fetch_transcript(args[:video_id])
      if result[:success]
        puts "\nTranscript (#{result[:transcript].length} chars):"
        puts result[:transcript].truncate(500)
      else
        puts "Error: #{result[:error]}"
      end
      exit
    end

    puts "Found ContentMedia ##{media.id}"
    result = YoutubeTranscriptService.fetch_and_store(media, verbose: true)

    if result[:success]
      puts "\nTranscript stored (#{media.reload.extracted_text&.length || 0} chars)"
    else
      puts "Error: #{result[:error]}"
    end
  end

  desc "Fetch transcripts for all pending YouTube media"
  task fetch_pending: :environment do
    include GracefulShutdown

    pending = ContentMedia.youtube.where(processing_status: 'pending')
    puts "Found #{pending.count} pending YouTube media"

    pending.find_each.with_index do |media, idx|
      break if should_stop?

      puts "[#{idx + 1}/#{pending.count}] Fetching #{media.source_id}..."
      result = YoutubeTranscriptService.fetch_and_store(media, verbose: true)
      puts "  Result: #{result[:success] ? 'success' : result[:error]}"

      # Rate limit
      sleep 0.5
    end
  end
end
