class Admin::UsersController < Admin::BaseController
  def index
    users = User.order(created_at: :desc)

    if params[:status].present?
      users = users.where(verification_status: params[:status])
    end

    @page = (params[:page] || 1).to_i
    @per_page = 20
    @total_count = users.count
    @total_pages = (@total_count / @per_page.to_f).ceil
    @users = users.offset((@page - 1) * @per_page).limit(@per_page)
  end

  def show
    @user = User.find(params[:id])
    @donation_receipts = @user.donation_receipts.order(created_at: :desc)
    @recent_comments = @user.comments.includes(:post).order(created_at: :desc).limit(10)

    # Load chat conversations
    @conversations = @user.chat_conversations.includes(:chat_messages).order(updated_at: :desc)
    @total_messages = @user.chat_conversations.joins(:chat_messages).count

    # Load political profile and memories
    @political_profile = @user.political_profile
    @memories = @user.memories.order(created_at: :desc)

  end

  def summary
    @user = User.find(params[:id])
    @conversations = @user.chat_conversations.includes(:chat_messages).order(updated_at: :desc)
    @total_messages = @user.chat_conversations.joins(:chat_messages).count
    @political_profile = @user.political_profile
    @memories = @user.memories.order(created_at: :desc)
    @user_summary = generate_user_summary

    render partial: "summary", locals: { user: @user, summary: @user_summary }
  end

  def edit
    @user = User.find(params[:id])
  end

  def update
    @user = User.find(params[:id])

    # Handle admin flag separately to avoid mass assignment vulnerability
    @user.assign_attributes(user_params)
    @user.admin = params[:user][:admin] == "1" if params[:user].key?(:admin)

    if @user.save
      redirect_to admin_user_path(@user), notice: "User updated successfully."
    else
      render :edit, status: :unprocessable_entity
    end
  end

  def verify
    @user = User.find(params[:id])
    @user.update!(verification_status: "verified")
    redirect_to admin_user_path(@user), notice: "User has been verified."
  end

  def unverify
    @user = User.find(params[:id])
    @user.update!(verification_status: "unverified")
    redirect_to admin_user_path(@user), notice: "User verification has been revoked."
  end

  def impersonate
    @user = User.find(params[:id])

    # Don't allow impersonating other admins
    if @user.admin?
      redirect_to admin_user_path(@user), alert: "Cannot impersonate admin users."
      return
    end

    session[:impersonated_user_id] = @user.id
    redirect_to root_path, notice: "Now impersonating #{@user.name || @user.email_address}"
  end

  def stop_impersonating
    session.delete(:impersonated_user_id)
    redirect_to admin_users_path, notice: "Stopped impersonating."
  end

  private

  def user_params
    # Note: :admin is handled separately in #update to avoid mass assignment vulnerability
    params.require(:user).permit(:name, :verification_status)
  end

  def generate_user_summary
    return nil if @conversations.empty? && @memories.empty? && @political_profile.blank?

    # Build context for the summary
    context_parts = []

    # Basic info
    context_parts << "User: #{@user.name || 'No name'} (#{@user.email_address})"
    context_parts << "District: #{@user.supervisor_district || 'Unknown'}"
    context_parts << "Verified: #{@user.verified? ? 'Yes' : 'No'}"
    context_parts << "Joined: #{@user.created_at.strftime('%B %Y')}"

    # Political profile
    if @political_profile.present?
      context_parts << "\n## Political Profile (Completeness: #{@political_profile.completeness_score}%)"
      context_parts << "Origin story: #{@political_profile.political_origin_story}" if @political_profile.political_origin_story.present?
      context_parts << "Goals: #{@political_profile.political_goals}" if @political_profile.political_goals.present?
      context_parts << "Motivation: #{@political_profile.garrys_list_motivation}" if @political_profile.garrys_list_motivation.present?

      if @political_profile.issue_positions.present? && @political_profile.issue_positions.any?
        positions = @political_profile.issue_positions.map { |p| "#{p['issue']}: #{p['stance']}" }.join(", ")
        context_parts << "Issue positions: #{positions}"
      end

      if @political_profile.admired_politicians.present? && @political_profile.admired_politicians.any?
        admired = @political_profile.admired_politicians.map { |p| "#{p['name']} (#{p['reasons']})" }.join("; ")
        context_parts << "Admires: #{admired}"
      end

      if @political_profile.disliked_politicians.present? && @political_profile.disliked_politicians.any?
        disliked = @political_profile.disliked_politicians.map { |p| "#{p['name']} (#{p['reasons']})" }.join("; ")
        context_parts << "Dislikes: #{disliked}"
      end
    end

    # Memories
    if @memories.any?
      context_parts << "\n## Memories (#{@memories.count} total)"
      @memories.limit(20).each do |m|
        context_parts << "- [#{m.memory_type}/#{m.category}] #{m.content} (confidence: #{m.confidence}%)"
      end
    end

    # Chat summary
    if @conversations.any?
      context_parts << "\n## Chat Activity"
      context_parts << "Total conversations: #{@conversations.count}"
      context_parts << "Total messages: #{@total_messages}"

      # Include recent conversation snippets
      context_parts << "\nRecent conversations:"
      @conversations.limit(5).each do |conv|
        messages = conv.chat_messages.by_created.limit(6)
        context_parts << "\n### #{conv.title || 'Untitled'} (#{conv.created_at.strftime('%b %d')})"
        messages.each do |msg|
          role = msg.role == "user" ? "User" : "Agent"
          context_parts << "#{role}: #{msg.content.truncate(200)}"
        end
      end
    end

    # Generate summary using Claude
    llm = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_SONNET))
    response = llm.chat(
      messages: [{ role: :user, content: "Summarize this user for an admin:\n\n#{context_parts.join("\n")}" }],
      system: "You are an admin assistant summarizing user data for Garry's List, a political engagement platform. Provide a concise, insightful summary of this user - who they are politically, what they care about, their engagement level, and any notable patterns. Be direct and useful for an admin trying to understand this user quickly. Do NOT include any title or header like 'User Summary:' - just start directly with the content.",
      max_tokens: 500
    )

    response[:content]
  rescue => e
    Rails.logger.error("Failed to generate user summary: #{e.message}")
    nil
  end
end
