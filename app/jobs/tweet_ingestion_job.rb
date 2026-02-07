# Processes a single conversation's worth of tweets.
# Enqueued by XIngestionJob (fan-out dispatcher) in concurrent mode.
#
# Each job handles one conversation_id worth of XPosts, running
# ThreadIngestionService for each tweet. This allows multiple
# conversations to be processed in parallel by Solid Queue workers.
#
class TweetIngestionJob < ApplicationJob
  include ProcessingRunnable

  queue_as :low

  # Limit to 1 job per conversation to prevent duplicate processing
  limits_concurrency to: 1, key: ->(x_account_id, conversation_id, _tweet_ids) { "tweet_ingest_#{conversation_id}" }

  retry_on StandardError, wait: :polynomially_longer, attempts: 3

  def proctitle_description
    x_account_id, conversation_id, tweet_ids = arguments
    "TweetIngestionJob(XAccount##{x_account_id},conv:#{conversation_id.to_s.last(8)},#{tweet_ids.size}tweets)"
  end

  def perform(x_account_id, conversation_id, tweet_ids)
    @x_account = XAccount.find(x_account_id)
    @conversation_id = conversation_id
    @tweet_ids = tweet_ids
    tweets = XPost.where(tweet_id: tweet_ids).should_ingest

    # Start tracking (no single target - this job processes multiple tweets)
    start_processing_run!

    log "Processing conversation #{conversation_id}: #{tweets.count} tweets for @#{@x_account.username}"

    service = ThreadIngestionService.new(@x_account, verbose: Rails.env.development?)

    tweets_processed = 0
    tweets.find_each do |xpost|
      tweet_data = xpost.raw_api_response
      next unless tweet_data

      begin
        service.ingest_tweet_with_context(tweet_data)

        # Link XPost → ContentSource and ContentBundle
        if service.created_bundle
          xpost.update!(
            content_source: xpost.content_source || ContentSource.find_by_url("https://x.com/#{xpost.author_username}/status/#{xpost.tweet_id}"),
            content_bundle: service.created_bundle
          )
          log "  Tweet #{xpost.tweet_id} → Bundle #{service.created_bundle.id}"
        end
        tweets_processed += 1
      rescue => e
        Sentry.capture_exception(e, level: :warning, extra: {
          tweet_id: xpost.tweet_id,
          conversation_id: conversation_id,
          x_account_id: x_account_id
        })
        log "  ERROR tweet #{xpost.tweet_id}: #{e.class}: #{e.message}"
        record_failure(operation_type: :crawl, error: e, service_name: "thread_ingestion")
      end
    end

    # Transcribe any videos before evaluation (transcript feeds into post generation)
    videos_transcribed = transcribe_videos(conversation_id)

    # Evaluate + generate posts for any bundles created
    # Find bundles linked to any XPost we just processed (handles reposts/quotes
    # where the bundle root may be from a different conversation)
    bundle_ids = XPost.where(tweet_id: tweet_ids).where.not(content_bundle_id: nil).pluck(:content_bundle_id).uniq
    bundles_queued = 0
    ContentBundle.where(id: bundle_ids).worthiness_unevaluated.find_each do |bundle|
      EvaluatePostWorthinessJob.perform_later(bundle.id)
      log "  Queued EvaluatePostWorthinessJob for bundle #{bundle.id}"
      bundles_queued += 1
    end

    log "Done: conversation #{conversation_id}"
    complete_processing_run!(final_step: "complete: #{tweets_processed} tweets, #{videos_transcribed} videos, #{bundles_queued} bundles")

  rescue => e
    fail_processing_run!(error: e, final_step: "failed")
    raise
  end

  private

  def transcribe_videos(conversation_id)
    videos = ContentMedia.needs_transcript
      .joins(:content_source)
      .where(content_sources: { conversation_id: conversation_id })

    return 0 if videos.empty?

    log "  Transcribing #{videos.count} video(s)..."
    transcriber = VideoTranscriber.new(verbose: false)
    count = 0
    videos.find_each do |media|
      start_time = Process.clock_gettime(Process::CLOCK_MONOTONIC)
      begin
        result = transcriber.transcribe_single(media)
        duration_ms = ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - start_time) * 1000).round(1)
        record_success(operation_type: :video_transcribe, duration_ms: duration_ms, content_media: media, service_name: "whisper")
        log "    Video #{media.id}: #{result}"
        count += 1
      rescue => e
        duration_ms = ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - start_time) * 1000).round(1)
        record_failure(operation_type: :video_transcribe, error: e, duration_ms: duration_ms, content_media: media, service_name: "whisper")
        log "    Video #{media.id}: FAILED - #{e.message}"
      end
    end
    count
  end

  def log(message)
    Rails.logger.info "[TweetIngestionJob] #{message}"
  end
end
