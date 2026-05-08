# Generates image concepts and images for the post's featured hero image.
#
# Two-action tool following the RunFactCheckTool pattern:
#   generate_concepts: editorial direction → ImageConceptService → text concepts for review
#   generate_images: approved concepts → ImageGenerationService (direct, sync) → images
#
# Images are generated synchronously with progress callbacks (~15s each, ~65s for 4).
# Results stored in conversation.working_draft["image_workshop"] for ReviewImageOptionsTool.
#
# Flow:
#   /image → agent distills editorial direction → generate_concepts
#   → admin reviews/edits concepts → generate_images → review_image_options show
#
module PostWriterTools
  class WorkshopImageTool < BaseTool
    MAX_IMAGES_PER_CONVERSATION = 30

    attr_writer :on_progress

    def self.name = "workshop_image"

    def self.description
      "Generate image concepts and images for the post's featured hero image. " \
      "First call with action 'generate_concepts' to get concept ideas for the admin to review. " \
      "Then call with action 'generate_images' to generate actual images from approved concepts. " \
      "Takes 15-60 seconds for image generation. After completion, use review_image_options " \
      "to display the generated images for the admin to compare and select."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: %w[generate_concepts generate_images],
            description: "generate_concepts: get concept ideas to review. generate_images: generate images from concepts."
          },
          concept_direction: {
            type: "string",
            description: "Editorial direction for concepts — what the image should convey, the mood, key visual element. " \
                         "Synthesize from the conversation with the admin."
          },
          count: {
            type: "integer",
            description: "Number of concepts/images to generate (1-4, default 3)"
          },
          concepts: {
            type: "array",
            items: { type: "string" },
            description: "For generate_images: specific concepts to use (overrides working_draft concepts)"
          }
        },
        required: ["action"]
      }
    end

    def call(input)
      case input["action"]
      when "generate_concepts"
        generate_concepts(input)
      when "generate_images"
        generate_images(input)
      else
        "Unknown action: #{input["action"]}. Use 'generate_concepts' or 'generate_images'."
      end
    rescue => e
      "Image workshop failed: #{e.message}"
    end

    private

    def generate_concepts(input)
      direction = input["concept_direction"].to_s.presence
      count = (input["count"] || 3).to_i.clamp(1, 4)

      progress("Generating #{count} image concepts from editorial direction...")

      concepts = ImageConceptService.new(
        post,
        section_text: direction,
        count: count,
        fast: true,
        style: ImageStyles.for_post(post)
      ).generate

      return "No concepts could be generated. Try providing a more specific editorial direction." if concepts.empty?

      # Store in working_draft
      if conversation
        draft = conversation.working_draft || {}
        draft["image_workshop"] = (draft["image_workshop"] || {}).merge(
          "concepts" => concepts,
          "status" => "concepts_ready"
        )
        conversation.update!(working_draft: draft)
      end

      # Format for chat
      concept_list = concepts.each_with_index.map { |c, i| "#{i + 1}. #{c}" }.join("\n\n")

      <<~RESULT
        ## Image Concepts

        #{concept_list}

        Review these concepts with the admin. They can approve them as-is, edit specific concepts, or ask for entirely new ones. When ready, call `workshop_image` with action `generate_images` to create the actual images.
      RESULT
    end

    def generate_images(input)
      concepts = input["concepts"].presence || working_draft_concepts
      return "No concepts available. Call generate_concepts first, or provide concepts directly." if concepts.blank?

      count = concepts.length
      check_generation_cap!(count)
      progress("Generating #{count} images in parallel...")

      bundle = post.content_bundle || create_bundle

      # Phase 1: Create all DB records upfront (fast, sequential, transactional)
      media_records = ActiveRecord::Base.transaction do
        concepts.map do |concept|
          source = ContentSource.create!(
            newsroom: post.newsroom,
            source_type: :ai_generated_image,
            source_url: "ai-image://#{SecureRandom.uuid}",
            title: "AI generated: #{post.title.to_s.truncate(80)}",
            crawl_status: :crawl_complete,
            metadata: {
              "concept" => concept,
              "model" => "gpt-image-1.5",
              "post_id" => post.id,
              "auto_generated" => false
            }
          )

          bundle.content_bundle_items.create!(
            content_source: source,
            role: :ai_generated_image,
            position: bundle.content_bundle_items.maximum(:position).to_i + 1
          )

          media = source.content_media.create!(
            media_type: :photo,
            processing_status: :downloading,
            metadata: { "source" => "ai_generated", "concept" => concept.truncate(500) }
          )

          { media: media, source: source, concept: concept }
        end
      end

      # Phase 2: Generate all images in parallel using Concurrent::Future
      # Each future runs ImageGenerationService.generate! in a thread pool thread.
      # This is the recommended concurrency pattern (not raw Thread.new).
      style = ImageStyles.for_post(post)
      futures = media_records.map do |record|
        Concurrent::Future.execute do
          ImageGenerationService.new(media: record[:media], concept: record[:concept], style: style).generate!
          record[:media].reload
          { status: "ready", media: record[:media] }
        rescue ImageGenerationService::ContentPolicyError => e
          record[:media].mark_error!(e.message)
          record[:media].update!(metadata: record[:media].metadata.to_h.merge("generation_error_type" => "content_policy"))
          { status: "content_policy_error", media: record[:media], error: e.message }
        rescue => e
          record[:media].mark_error!(e.message) rescue nil
          { status: "error", media: record[:media], error: e.message }
        end
      end

      progress("All #{count} images generating in parallel...")

      # Wait for all futures to complete (max 120s)
      futures.each_with_index do |future, i|
        future.wait(120)
        if future.fulfilled?
          result = future.value
          progress("Image #{i + 1} #{result[:status]}#{result[:status] == 'ready' ? '' : ": #{result[:error]&.truncate(60)}"}")
        else
          progress("Image #{i + 1} timed out")
        end
      end

      # Phase 3: Collect results from futures
      media_ids = []
      statuses = []
      futures.each_with_index do |future, i|
        if future.fulfilled?
          result = future.value
          if result[:status] == "ready"
            media_ids << result[:media].id
          else
            media_ids << nil
          end
          statuses << result[:status]
        else
          media_ids << nil
          statuses << "error"
        end
      end

      success_count = statuses.count("ready")
      workshop_status = success_count > 0 ? "images_ready" : "images_failed"

      # Store in working_draft (increment generation_count by attempted count for cost tracking)
      if conversation
        draft = conversation.working_draft || {}
        existing_workshop = draft["image_workshop"] || {}
        draft["image_workshop"] = existing_workshop.merge(
          "concepts" => concepts,
          "media_ids" => media_ids,
          "statuses" => statuses,
          "selected_index" => nil,
          "selected_media_id" => nil,
          "status" => workshop_status,
          "generation_count" => (existing_workshop["generation_count"] || 0) + count
        )
        conversation.update!(working_draft: draft)
      end

      if success_count == 0
        # Collect unique error types to give a useful diagnostic
        error_types = statuses.uniq - ["ready"]
        "All #{count} images failed to generate (#{error_types.join(', ')}). " \
        "This may be a service issue (check OPENAI_API_KEY) or content policy. " \
        "Try again or use different concepts."
      else
        "Generated #{success_count} of #{count} images. " \
        "Use `review_image_options` with action `show` to display the images for the admin to compare and select."
      end
    end

    def working_draft_concepts
      conversation&.working_draft&.dig("image_workshop", "concepts")
    end

    def create_bundle
      placeholder_source = ContentSource.create!(
        newsroom: post.newsroom,
        source_type: :uploaded_image,
        source_url: "upload://workshop-#{post.id}-#{SecureRandom.uuid}",
        title: post.title.presence || "Image workshop bundle",
        crawl_status: :crawl_complete
      )
      bundle = ContentBundle.create!(
        newsroom: post.newsroom,
        root_content_source: placeholder_source,
        bundle_type: :single,
        completeness_status: :bundle_complete,
        metadata: { "created_for" => "image_workshop", "post_id" => post.id }
      )
      bundle.content_bundle_items.create!(content_source: placeholder_source, role: :root, position: 0)
      post.update!(content_bundle: bundle)
      bundle
    end

    def check_generation_cap!(requested_count)
      return unless conversation
      workshop = conversation.working_draft&.dig("image_workshop") || {}
      current_count = workshop["generation_count"] || 0
      remaining = [MAX_IMAGES_PER_CONVERSATION - current_count, 0].max
      if current_count + requested_count > MAX_IMAGES_PER_CONVERSATION
        raise "Generation cap reached: #{current_count} images already generated in this conversation " \
              "(max #{MAX_IMAGES_PER_CONVERSATION}). #{remaining} remaining."
      end
    end

    def cleanup_orphaned_records(media, source)
      media&.destroy
      source&.reload&.destroy
    rescue => e
      Rails.logger.warn("[WorkshopImageTool] Cleanup failed: #{e.message}")
    end

    def progress(message)
      @on_progress&.call(message)
    end
  end
end
