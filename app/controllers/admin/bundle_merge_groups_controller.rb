class Admin::BundleMergeGroupsController < Admin::BaseController
  before_action :set_group, only: [:show, :merge, :dismiss, :dismiss_candidate, :add_candidates, :search_candidates, :unmerge]

  def index
    @groups = BundleMergeGroup.pending
      .includes(anchor_post: [:featured_content_media, { content_bundle: :content_bundle_items }],
                bundle_merge_candidates: { content_bundle: [{ post: :featured_content_media }, :content_bundle_items] })
      .order(created_at: :desc)

    @dismissed_count = BundleMergeGroup.dismissed.count
    @auto_merged_count = ContentBundle.merged.count
  end

  def dashboard
    @days = (params[:days] || 30).to_i
    scope = DedupMergeLog.recent(@days)

    @total_merges = scope.merges.count
    @total_flags = scope.flags.count
    @groups_merged = BundleMergeGroup.merged.where("merged_at > ?", @days.days.ago).count
    @groups_dismissed = BundleMergeGroup.dismissed.where("dismissed_at > ?", @days.days.ago).count
    @approval_rate = (@groups_merged + @groups_dismissed).positive? ?
      (@groups_merged.to_f / (@groups_merged + @groups_dismissed) * 100).round(1) : nil

    # Confirmation method breakdown
    @by_confirmation = scope.group(:confirmation_method).count

    # Top gravitational wells (targets with most merges)
    @top_wells = scope.merges
      .group(:target_bundle_id)
      .order(Arel.sql("count(*) DESC"))
      .limit(5)
      .count
      .map { |bundle_id, count| [ContentBundle.find_by(id: bundle_id), count] }
      .reject { |bundle, _| bundle.nil? }

    # Recent merge activity
    @recent_logs = scope.order(created_at: :desc).limit(20)
      .includes(:source_bundle, :target_bundle)

    # Threshold recommendations: score buckets with approval rates
    @recommendations = compute_threshold_recommendations(@days)
  end

  def show
    @candidates = @group.bundle_merge_candidates.pending
      .includes(content_bundle: [{ post: :featured_content_media }, :content_bundle_items, :content_sources])
  end

  def merge
    BundleMergeService.new(@group, merged_by: current_user).merge!
    redirect_to admin_bundle_merge_groups_path, notice: "Merged #{@group.bundle_merge_candidates.merged.count} candidate(s) into \"#{@group.anchor_post.title.truncate(50)}\"."
  rescue => e
    redirect_to admin_bundle_merge_group_path(@group), alert: "Merge failed: #{e.message}"
  end

  def dismiss
    @group.dismiss!(by: current_user)
    redirect_to admin_bundle_merge_groups_path, notice: "Group dismissed."
  end

  def dismiss_candidate
    candidate = @group.bundle_merge_candidates.find(params[:candidate_id])
    candidate.update!(status: :dismissed)

    # Auto-dismiss group if all candidates are dismissed
    if @group.bundle_merge_candidates.pending.none?
      @group.dismiss!(by: current_user)
    end

    redirect_back fallback_location: admin_bundle_merge_group_path(@group), notice: "Candidate dismissed."
  end

  def add_candidates
    post_ids = Array(params[:post_ids]).map(&:to_i)
    posts = Post.where(id: post_ids).includes(:content_bundle)
    added = 0

    posts.each do |post|
      next unless post.content_bundle
      candidate = @group.bundle_merge_candidates.find_or_create_by!(content_bundle: post.content_bundle) do |c|
        c.similarity_score = 0
      end
      added += 1 if candidate.previously_new_record?
    rescue ActiveRecord::RecordNotUnique
      next
    end

    redirect_back fallback_location: admin_bundle_merge_group_path(@group),
                  notice: "Added #{added} candidate(s)."
  end

  def unmerge
    candidate = @group.bundle_merge_candidates.find(params[:candidate_id])
    bundle = candidate.content_bundle

    if bundle.merged_into&.post&.published?
      redirect_back fallback_location: admin_bundle_merge_groups_path,
                    alert: "Cannot undo: target post is published"
      return
    end

    BundleUnmergeService.new(bundle).unmerge!
    candidate.update!(status: :pending)

    redirect_back fallback_location: admin_bundle_merge_group_path(@group),
                  notice: "Merge undone for Bundle##{bundle.id}"
  rescue => e
    redirect_back fallback_location: admin_bundle_merge_group_path(@group),
                  alert: "Undo failed: #{e.message}"
  end

  def search_candidates
    q = params[:q].to_s.strip
    results = Post.pending_review
      .where.not(id: @group.anchor_post_id)
      .order(created_at: :desc)
      .limit(20)

    if q.present?
      results = results.where("title ILIKE ?", "%#{q}%")
    end

    render json: results.map { |p|
      { id: p.id, title: p.title, created_at: p.created_at.strftime("%b %d, %H:%M") }
    }
  end

  private

  def set_group
    @group = BundleMergeGroup.find(params[:id])
  end

  # Group merge logs by score bucket and cross-reference with admin decisions
  def compute_threshold_recommendations(days)
    logs = DedupMergeLog.flags.recent(days)
    buckets = [
      { range: "0.0–0.3", min: 0.0, max: 0.3 },
      { range: "0.3–0.5", min: 0.3, max: 0.5 },
      { range: "0.5–0.7", min: 0.5, max: 0.7 },
      { range: "0.7–1.0", min: 0.7, max: 1.0 }
    ]

    buckets.map do |bucket|
      bucket_logs = logs.where(similarity_score: bucket[:min]...bucket[:max])
      bundle_ids = bucket_logs.pluck(:source_bundle_id)

      next if bundle_ids.empty?

      candidates = BundleMergeCandidate.where(content_bundle_id: bundle_ids)
      merged = candidates.where(status: :merged).count
      dismissed = candidates.where(status: :dismissed).count
      total = merged + dismissed

      next if total < 5  # Need enough data

      approval_rate = (merged.to_f / total * 100).round(1)
      {
        range: bucket[:range],
        total: total,
        merged: merged,
        dismissed: dismissed,
        approval_rate: approval_rate,
        warning: approval_rate < 50
      }
    end.compact
  end
end
