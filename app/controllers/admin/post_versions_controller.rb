# Manages PostVersion viewing, comparison, and restore.
#
# Diff pair selection:
#   ┌─────────────────────────────────────────────────┐
#   │ Versions: [v3] [v2] [v1]     Current Post       │
#   │                                                  │
#   │ Default: diff latest version vs Current Post     │
#   │ With ?version_id=2: diff v2 vs its successor     │
#   │ 0 versions: empty state                          │
#   │ 1 version: diff v1 vs Current Post               │
#   └─────────────────────────────────────────────────┘
#
class Admin::PostVersionsController < Admin::BaseController
  before_action :set_post
  before_action :set_version, only: [:preview, :restore]

  def index
    # Lightweight list query (no full snapshot blobs)
    @versions = @post.post_versions.select_for_list.includes(:superseded_by_processing_run).ordered

    # Determine diff pair
    if params[:version_id].present?
      @selected_version = @post.post_versions.find(params[:version_id])
      # Find the successor version (next higher version_number)
      @compare_version = @post.post_versions
        .where("version_number > ?", @selected_version.version_number)
        .order(version_number: :asc).first
    elsif @versions.any?
      @selected_version = @post.post_versions.find(@versions.first.id)
      @compare_version = nil # compare against current post
    end

    # Build diff data for the selected pair
    if @selected_version
      @diff_before = @selected_version.content_snapshot
      @diff_after = @compare_version ? @compare_version.content_snapshot : build_current_snapshot
    end
  end

  # GET /admin/posts/:post_id/post_versions/:id.json
  def show
    version = @post.post_versions.find(params[:id])
    render json: {
      id: version.id,
      display_version: version.display_version,
      trigger: version.snapshot_trigger,
      created_at: version.created_at.iso8601,
      initiated_by: version.initiated_by_user&.name,
      title: version.content_snapshot["title"],
      subtitle: version.content_snapshot["subtitle"],
      tldr: version.content_snapshot.dig("structured_content", "tldr"),
      body: version.content_snapshot.dig("structured_content", "body"),
      channels: version.content_snapshot["channel_names"] || [],
      edit_plan: version.edit_plan
    }
  end

  # GET /admin/posts/:post_id/post_versions/diff.json?from=:id&to=:id
  # "current" as an ID means the current post state
  def diff
    from_data = params[:from] == "current" ? current_post_content : version_content(params[:from])
    to_data = params[:to] == "current" ? current_post_content : version_content(params[:to])
    render json: { from: from_data, to: to_data }
  end

  def preview
    # Build a read-only copy with version content overlaid.
    # Must keep id/permaslugs so route helpers in _show_body work.
    @post_for_preview = @post
    @preview_snapshot = @version.content_snapshot

    # Override post accessors for snapshotted fields during render
    PostVersion::SNAPSHOT_FIELDS.each do |field|
      next unless @preview_snapshot.key?(field)
      @post_for_preview.send("#{field}=", @preview_snapshot[field])
    end

    render layout: "preview"
  end

  def restore
    @version.restore_to_post!
    redirect_to admin_post_post_versions_path(@post), notice: "Restored version #{@version.version_number}. A snapshot of the previous state was saved."
  end

  private

  def set_post
    @post = Post.find_by_slug_or_permaslug(params[:post_id])
    @post ||= Post.find_by(id: params[:post_id]) if params[:post_id].match?(/\A\d+\z/)
    raise ActiveRecord::RecordNotFound, "Post not found" unless @post
    raise ActiveRecord::RecordNotFound, "Post not found" unless posts_scope.exists?(id: @post.id)
  end

  def posts_scope
    scope = Post.where(newsroom: Current.newsroom)
    scope = scope.where(author: current_user) if current_newsroom_membership&.author?
    scope
  end

  def set_version
    @version = @post.post_versions.find(params[:id])
  end

  def version_content(version_id)
    v = @post.post_versions.find(version_id)
    {
      label: v.display_version,
      title: v.content_snapshot["title"],
      subtitle: v.content_snapshot["subtitle"],
      tldr: v.content_snapshot.dig("structured_content", "tldr"),
      body: v.content_snapshot.dig("structured_content", "body")
    }
  end

  def current_post_content
    {
      label: "Current",
      title: @post.title,
      subtitle: @post.subtitle,
      tldr: @post.tldr,
      body: @post.structured_content&.dig("body")
    }
  end

  # Build a snapshot-like hash from the current post state (for diffing against)
  def build_current_snapshot
    snapshot = {}
    PostVersion::SNAPSHOT_FIELDS.each do |field|
      snapshot[field] = @post.send(field)
    end
    snapshot["channel_names"] = @post.channels.pluck(:name)
    snapshot
  end
end
