# Interactive review tool for workshopped images.
#
# Five actions following the ReviewFactCheckItemTool pattern:
#   show:       Display generated images + bundle photos as structured JSON
#   select:     Mark an image as the chosen featured image
#   refine:     "More like this but [darker/warmer/etc]" — modify concept, regenerate one slot
#   regenerate: Replace one slot with an entirely new concept + image
#   history:    Show all AI-generated images for this post across sessions
#
# Returns structured JSON for the right-pane ImageWorkshopGrid component.
# Also returns a markdown summary for the chat stream.
#
module PostWriterTools
  class ReviewImageOptionsTool < BaseTool
    MAX_IMAGES_PER_CONVERSATION = WorkshopImageTool::MAX_IMAGES_PER_CONVERSATION

    attr_writer :on_progress

    def self.name = "review_image_options"

    def self.description
      "Review and interact with workshopped images. Actions:\n" \
      "- 'show': Display all generated images and bundle photos for comparison\n" \
      "- 'select': Select an image by index as the featured image\n" \
      "- 'refine': Regenerate one image with modifications ('more like this but darker')\n" \
      "- 'regenerate': Replace one image with an entirely new concept\n" \
      "- 'history': Show all AI-generated images for this post across sessions"
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: %w[show select refine regenerate history],
            description: "The review action to take"
          },
          index: {
            type: "integer",
            description: "1-based index of the image (for select/refine/regenerate)"
          },
          refinement: {
            type: "string",
            description: "For refine: how to modify the concept ('darker', 'more dramatic', etc.)"
          },
          new_concept: {
            type: "string",
            description: "For regenerate: entirely new concept to replace the image"
          }
        },
        required: ["action"]
      }
    end

    def call(input)
      input = input.with_indifferent_access
      action = input[:action]

      case action
      when "show"
        show_images
      when "select"
        select_image(input[:index].to_i)
      when "refine"
        refine_image(input[:index].to_i, input[:refinement].to_s)
      when "regenerate"
        regenerate_image(input[:index].to_i, input[:new_concept].to_s)
      when "history"
        show_history
      else
        "Unknown action: #{action}. Use show, select, refine, regenerate, or history."
      end
    rescue => e
      "Image review failed: #{e.message}"
    end

    private

    def show_images
      workshop = image_workshop_data
      return "No images found. Use `workshop_image` to generate images first." unless workshop

      raw_media_ids = workshop["media_ids"] || []
      return "No images generated yet." if raw_media_ids.compact.empty?

      # Pass raw (uncompacted) media_ids so indices align with concepts/statuses
      ai_images = load_ai_images(raw_media_ids, workshop)
      bundle_photos = load_bundle_photos(raw_media_ids.compact)
      selected_index = workshop["selected_index"]

      # Build chat summary
      ready_count = ai_images.count { |img| img["status"] == "ready" }
      bundle_count = bundle_photos.length

      summary = "## Image Options\n\n"
      summary += "**#{ready_count} AI-generated images** available"
      summary += " + **#{bundle_count} source photos**" if bundle_count > 0
      summary += ".\n\n"
      summary += "See the **Images** tab in the right pane to compare and select.\n\n"

      if selected_index
        summary += "Currently selected: **Option #{selected_index}**\n\n"
      end

      summary += "Tell me which image to use, or ask me to refine one (e.g., 'make option 2 darker')."
      summary
    end

    def select_image(index)
      workshop = image_workshop_data
      return "No images found. Generate images first." unless workshop

      media_ids = workshop["media_ids"] || []
      return "Invalid index: #{index}. Choose from 1-#{media_ids.length}." unless index >= 1 && index <= media_ids.length

      media_id = media_ids[index - 1]
      return "Image at index #{index} is not available (generation may have failed)." unless media_id

      workshop["selected_index"] = index
      workshop["selected_media_id"] = media_id
      save_workshop(workshop)

      "Selected image #{index}. This will be included in the edit plan as the featured image. " \
      "Include `{ \"type\": \"set_featured_image\", \"media_id\": #{media_id} }` in the edit plan."
    end

    def refine_image(index, refinement)
      workshop = image_workshop_data
      return "No images found. Generate images first." unless workshop
      return "Please provide a refinement direction." if refinement.blank?
      check_generation_cap!

      concepts = workshop["concepts"] || []
      media_ids = workshop["media_ids"] || []
      return "Invalid index: #{index}." unless index >= 1 && index <= concepts.length

      original_concept = concepts[index - 1]
      # Truncate refinement to prevent prompt injection via excessively long inputs
      sanitized_refinement = refinement.truncate(200).gsub(/[^\w\s,.\-!?'"]/, "")
      refined_concept = "#{original_concept}. Additional direction: #{sanitized_refinement}"

      progress("Refining image #{index}: #{refinement.truncate(60)}...")

      media = generate_single_image(refined_concept)
      # Always count the attempt for cost tracking (even on failure)
      workshop["generation_count"] = (workshop["generation_count"] || 0) + 1
      if media
        media_ids[index - 1] = media.id
        concepts[index - 1] = refined_concept
        workshop["media_ids"] = media_ids
        workshop["concepts"] = concepts
        workshop["statuses"][index - 1] = "ready" if workshop["statuses"]
        # Update selected_media_id if this was the selected slot
        if workshop["selected_index"] == index
          workshop["selected_media_id"] = media.id
        end
      end
      save_workshop(workshop)
      if media
        "Refined image #{index}. Use `review_image_options` with action `show` to see the updated grid."
      else
        "Refinement failed — the original image is still in place. Try a different direction."
      end
    end

    def regenerate_image(index, new_concept)
      workshop = image_workshop_data
      return "No images found. Generate images first." unless workshop
      return "Please provide a new concept." if new_concept.blank?
      check_generation_cap!

      media_ids = workshop["media_ids"] || []
      concepts = workshop["concepts"] || []
      return "Invalid index: #{index}." unless index >= 1 && index <= concepts.length

      progress("Regenerating image #{index}: #{new_concept.truncate(60)}...")

      media = generate_single_image(new_concept)
      # Always count the attempt for cost tracking (even on failure)
      workshop["generation_count"] = (workshop["generation_count"] || 0) + 1
      if media
        media_ids[index - 1] = media.id
        concepts[index - 1] = new_concept
        workshop["media_ids"] = media_ids
        workshop["concepts"] = concepts
        workshop["statuses"][index - 1] = "ready" if workshop["statuses"]
        # Update selected_media_id if this was the selected slot
        if workshop["selected_index"] == index
          workshop["selected_media_id"] = media.id
        end
      end
      save_workshop(workshop)
      if media
        "Regenerated image #{index}. Use `review_image_options` with action `show` to see the updated grid."
      else
        "Regeneration failed. Try a different concept."
      end
    end

    def show_history
      ai_media = ContentMedia.joins(:content_source)
        .where(content_sources: { source_type: :ai_generated_image })
        .where("content_sources.metadata->>'post_id' = ?", post.id.to_s)
        .order(created_at: :desc)
        .limit(50)

      return "No AI-generated images found for this post." if ai_media.empty?

      summary = "## Image History\n\n"
      summary += "**#{ai_media.count} AI-generated images** for this post:\n\n"

      ai_media.each_with_index do |media, i|
        concept = media.metadata&.dig("concept") || "Unknown concept"
        date = media.created_at.strftime("%b %d, %Y %H:%M")
        url = media.public_url rescue nil
        summary += "#{i + 1}. #{concept.truncate(80)} (#{date})"
        summary += " — #{url}" if url
        summary += "\n"
      end

      summary
    end

    # --- Helpers ---

    def image_workshop_data
      workshop = conversation&.working_draft&.dig("image_workshop")
      return workshop if workshop.present?

      # Fallback: reconstruct from DB if working_draft is stale
      # Use asc order to match generation order (concept 1 = oldest image)
      recent_media = ContentMedia.joins(:content_source)
        .where(content_sources: { source_type: :ai_generated_image })
        .where("content_sources.metadata->>'post_id' = ?", post.id.to_s)
        .order(created_at: :asc)
        .last(4)

      return nil if recent_media.empty?

      {
        "concepts" => recent_media.map { |m| m.metadata&.dig("concept") || "" },
        "media_ids" => recent_media.map(&:id),
        "statuses" => recent_media.map { |_| "ready" },
        "selected_index" => nil,
        "status" => "images_ready"
      }
    end

    def load_ai_images(media_ids, workshop)
      concepts = workshop["concepts"] || []
      statuses = workshop["statuses"] || []

      media_ids.each_with_index.map do |media_id, i|
        if media_id
          media = ContentMedia.find_by(id: media_id)
          {
            "index" => i + 1,
            "media_id" => media_id,
            "concept" => concepts[i] || "",
            "url" => (media&.public_url rescue nil),
            "status" => statuses[i] || (media&.processing_status == "complete" ? "ready" : "generating")
          }
        else
          {
            "index" => i + 1,
            "media_id" => nil,
            "concept" => concepts[i] || "",
            "url" => nil,
            "status" => statuses[i] || "error"
          }
        end
      end
    end

    def load_bundle_photos(exclude_ids)
      bundle = post.content_bundle
      return [] unless bundle

      # ContentSources link to bundles through content_bundle_items, not a direct FK
      bundle_source_ids = bundle.content_bundle_items.pluck(:content_source_id)
      return [] if bundle_source_ids.empty?

      ContentMedia.joins(:content_source)
        .where(content_source_id: bundle_source_ids)
        .where(media_type: :photo)
        .where.not(content_sources: { source_type: :ai_generated_image })
        .where.not(id: exclude_ids)
        .limit(8)
        .map do |media|
          {
            "media_id" => media.id,
            "url" => (media.public_url rescue nil),
            "source" => media.content_source&.title&.truncate(40)
          }
        end
    end

    def generate_single_image(concept)
      bundle = post.content_bundle
      return nil unless bundle

      source = ContentSource.create!(
        newsroom: post.newsroom,
        source_type: :ai_generated_image,
        source_url: "ai-image://#{SecureRandom.uuid}",
        title: "AI generated: #{post.title.to_s.truncate(80)}",
        crawl_status: :crawl_complete,
        metadata: { "concept" => concept, "model" => "gpt-image-1.5", "post_id" => post.id, "auto_generated" => false }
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

      ImageGenerationService.new(media: media, concept: concept, style: ImageStyles.for_post(post)).generate!
      media.reload
      media
    rescue ImageGenerationService::ContentPolicyError => e
      progress("Generation failed (content policy): #{e.message.truncate(80)}")
      media&.destroy
      source&.reload&.destroy rescue nil
      nil
    rescue Faraday::Error, Net::ReadTimeout, OpenAI::Error => e
      Rails.logger.error("[ReviewImageOptionsTool] Generation failed: #{e.class}: #{e.message}")
      progress("Generation failed: #{e.message.truncate(80)}")
      media&.destroy
      source&.reload&.destroy rescue nil
      nil
    end

    def check_generation_cap!(requested_count = 1)
      return unless conversation
      workshop = conversation.working_draft&.dig("image_workshop") || {}
      current_count = workshop["generation_count"] || 0
      remaining = [MAX_IMAGES_PER_CONVERSATION - current_count, 0].max
      if current_count + requested_count > MAX_IMAGES_PER_CONVERSATION
        raise "Generation cap reached: #{current_count} images already generated in this conversation " \
              "(max #{MAX_IMAGES_PER_CONVERSATION}). #{remaining} remaining."
      end
    end

    def save_workshop(workshop)
      return unless conversation
      draft = conversation.working_draft || {}
      draft["image_workshop"] = workshop
      conversation.update!(working_draft: draft)
    end


    def progress(message)
      @on_progress&.call(message)
    end
  end
end
