# CRUD for blocks on a GenericEmailRun. Routed under
#   /admin/block_runs/GenericEmailRun/:runnable_id/email_blocks
#
# All mutations refuse to operate on runs that have already been generated
# (status outside %w[pending draft]).
class Admin::EmailBlocksController < Admin::BaseController
  ALLOWED_RUNNABLE_TYPES = %w[GenericEmailRun].freeze
  EDITABLE_STATUSES = %w[pending].freeze

  before_action :set_runnable
  before_action :require_editable

  def create
    block_type = params[:block_type].to_s
    unless EmailBlockable::BLOCK_TYPES.include?(block_type)
      return render_error("Unknown block type: #{block_type}")
    end
    if EmailBlockable::SYSTEM_BLOCK_TYPES.include?(block_type)
      # Greeting and unsubscribe are pinned system blocks — seeded at run
      # creation, not addable via the builder. Reject so a crafted POST
      # can't insert duplicates that the renderer would then emit twice.
      return render_error("Cannot add a #{block_type} block — it's a pinned system block seeded automatically.")
    end

    block = build_block(block_type)
    blocks = Array(@runnable.blocks) + [block]
    if @runnable.update(blocks: blocks)
      render_builder
    else
      render_error(@runnable.errors.full_messages.to_sentence)
    end
  end

  def update
    blocks = Array(@runnable.blocks).deep_dup
    block = blocks.find { |b| b["id"] == params[:id] }
    return render_error("Block not found") if block.nil?

    apply_attributes(block)
    if @runnable.update(blocks: blocks)
      render_builder
    else
      render_error(@runnable.errors.full_messages.to_sentence)
    end
  end

  def destroy
    blocks = Array(@runnable.blocks).deep_dup
    block = blocks.find { |b| b["id"] == params[:id] }
    return render_error("Block not found") if block.nil?
    if EmailBlockable::SYSTEM_BLOCK_TYPES.include?(block["type"])
      return render_error("Cannot delete the #{block['type']} block — it's pinned to every email.")
    end

    # AI blocks are deletable — removing the only AI block turns the run
    # into a fully static send (writer services short-circuit the LLM).
    blocks.reject! { |b| b["id"] == params[:id] }
    if @runnable.update(blocks: blocks)
      render_builder
    else
      render_error(@runnable.errors.full_messages.to_sentence)
    end
  end

  def reorder
    ids = Array(params[:block_ids])
    blocks = Array(@runnable.blocks).deep_dup
    reordered = ids.filter_map { |id| blocks.find { |b| b["id"] == id } }

    if reordered.length != blocks.length
      return render_error("Reorder ids do not match current block list")
    end

    # Enforce system-block positions: greeting first, unsubscribe last.
    # The frontend should prevent this, but belt-and-suspenders so no
    # drag accident ever ships an email with the unsubscribe at the top.
    reordered = enforce_system_block_positions(reordered)

    if @runnable.update(blocks: reordered)
      render_builder
    else
      render_error(@runnable.errors.full_messages.to_sentence)
    end
  end

  private

  def set_runnable
    type = params[:runnable_type].to_s
    unless ALLOWED_RUNNABLE_TYPES.include?(type)
      raise ActiveRecord::RecordNotFound, "Unknown runnable type: #{type}"
    end
    @runnable = type.constantize.find(params[:runnable_id])
  end

  def require_editable
    return if EDITABLE_STATUSES.include?(@runnable.status.to_s)
    render_error("Run is no longer editable (status: #{@runnable.status})")
  end

  def build_block(block_type)
    base = { "id" => SecureRandom.uuid, "type" => block_type }
    case block_type
    when "ai"
      base.merge(
        "instructions" => params[:instructions].presence || "Write a short personalized paragraph for this recipient.",
        "target_length" => (params[:target_length].presence || 80).to_i
      )
    when "text"
      base.merge(
        "content" => params[:content].presence || "New text block",
        "style" => params[:style].presence || "body"
      )
    when "image"
      handle_image_upload(base)
    when "cta"
      build_cta_block(base)
    when "divider"
      base.merge("weight" => params[:weight].presence || "thin")
    end
  end

  # Moves greeting blocks to the front and unsubscribe blocks to the back,
  # preserving the relative order of everything else. No-op when already
  # in position.
  def enforce_system_block_positions(blocks)
    greetings = blocks.select { |b| b["type"] == "greeting" }
    unsubs    = blocks.select { |b| b["type"] == "unsubscribe" }
    middle    = blocks.reject { |b| EmailBlockable::SYSTEM_BLOCK_TYPES.include?(b["type"]) }
    greetings + middle + unsubs
  end

  # Seeds a CTA block based on the admin's chosen kind.
  #   rsvp   → per-recipient RSVP token (dynamic_url resolved at approval)
  #   apply  → static link to the Apply Membership page
  #   custom → blank defaults, admin fills everything in
  def build_cta_block(base)
    case params[:cta_kind].to_s
    when "rsvp"
      base.merge(
        "label" => "RSVP Now",
        "style" => "button",
        "dynamic_url" => "rsvp"
      )
    when "apply"
      base.merge(
        "label" => "Apply for Membership",
        "url" => "#{AppConstants.site_base_url}/apply",
        "style" => "button"
      )
    else
      base.merge(
        "label" => params[:label].presence || "Learn more",
        "url" => params[:url].presence || "https://garryslist.org",
        "style" => params[:style].presence || "link"
      )
    end
  end

  def apply_attributes(block)
    case block["type"]
    when "ai"
      block["instructions"] = params[:instructions] if params.key?(:instructions)
      block["target_length"] = params[:target_length].to_i if params[:target_length].present?
    when "text"
      block["content"] = params[:content] if params.key?(:content)
      block["style"] = params[:style] if params[:style].present?
    when "image"
      handle_image_upload(block) if params[:file].present?
      block["alt"] = params[:alt] if params.key?(:alt)
      block["max_width"] = params[:max_width].to_i if params[:max_width].present?
      block["align"] = params[:align] if params[:align].present?
    when "cta"
      block["label"] = params[:label] if params.key?(:label)
      # dynamic_url CTAs (per-recipient) lock the URL field — admin can change
      # label and style, but not the URL (it's resolved at approval time).
      if block["dynamic_url"].blank?
        block["url"] = params[:url] if params.key?(:url)
      end
      block["style"] = params[:style] if params[:style].present?
    when "divider"
      block["weight"] = params[:weight] if params[:weight].present?
    end
  end

  ALLOWED_IMAGE_TYPES = %w[image/png image/jpeg image/jpg image/gif image/webp].freeze
  MAX_IMAGE_SIZE = 10.megabytes

  def handle_image_upload(block)
    file = params[:file]
    return block if file.blank?

    unless ALLOWED_IMAGE_TYPES.include?(file.content_type.to_s.downcase)
      raise ActionController::BadRequest, "image upload rejected: content_type #{file.content_type.inspect} not in allowlist"
    end
    if file.size > MAX_IMAGE_SIZE
      raise ActionController::BadRequest, "image upload rejected: size #{file.size} exceeds #{MAX_IMAGE_SIZE} bytes"
    end

    blob = ActiveStorage::Blob.create_and_upload!(io: file.tempfile, filename: file.original_filename, content_type: file.content_type)
    block.merge(
      "blob_id" => blob.id,
      "alt" => params[:alt].presence || file.original_filename.to_s
    )
  end

  def render_builder
    respond_to do |format|
      format.turbo_stream do
        render turbo_stream: [
          turbo_stream.replace("email-builder-block-list", partial: "admin/email_blocks/list", locals: { runnable: @runnable }),
          turbo_stream.replace("email-builder-preview", partial: "admin/email_blocks/preview", locals: { runnable: @runnable })
        ]
      end
      format.html { redirect_back fallback_location: admin_email_runs_path }
    end
  end

  def render_error(message)
    respond_to do |format|
      format.turbo_stream do
        render turbo_stream: turbo_stream.replace(
          "email-builder-flash",
          partial: "admin/email_blocks/flash",
          locals: { message: message, kind: "error" }
        ), status: :unprocessable_entity
      end
      format.html { redirect_back fallback_location: admin_email_runs_path, alert: message }
      format.json { render json: { error: message }, status: :unprocessable_entity }
    end
  end
end
