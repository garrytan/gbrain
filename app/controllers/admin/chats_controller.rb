class Admin::ChatsController < Admin::BaseController
  def index
    # Section 1: Metrics
    @total_conversations = ChatConversation.count
    @active_users_7d = ChatConversation.where("updated_at >= ?", 7.days.ago)
                         .select(:user_id).distinct.count
    @avg_messages = ChatConversation.average(:message_count).to_f.round(1)
    @total_messages = ChatMessage.count
    @messages_per_day = ChatMessage.where("created_at >= ?", 30.days.ago)
                          .group("DATE(created_at)").count

    # Section 2: Knowledge Gaps (from tool call metadata)
    tool_calls_data = ChatMessage.tool_calls_since(90.days.ago, limit: 5000)
    @knowledge_gaps = ChatMessage.knowledge_gap_summary(tool_calls_data)

    # Section 3: Topic Heatmap (from LLM-classified channel_id on user messages)
    @topic_counts = ChatMessage.classified_topic_summary(Channel.active.to_a)

    # Section 4: Recent Chats
    @pagy, @recent_chats = pagy(
      ChatConversation.includes(:user).order(updated_at: :desc), limit: 50
    )

    # Section 5: Longest Chats (7 days)
    @longest_chats = ChatConversation.includes(:user)
                       .where("updated_at >= ?", 7.days.ago)
                       .order(message_count: :desc).limit(20)

    # Preload tools used for both conversation tables (single query)
    all_conv_ids = @recent_chats.map(&:id) + @longest_chats.map(&:id)
    @tools_by_conversation = load_tools_by_conversation(all_conv_ids)

    # Section 6: Errors
    @error_messages = ChatMessage.includes(chat_conversation: :user)
                        .where("metadata->>'error' IS NOT NULL")
                        .order(created_at: :desc).limit(50)

    # Section 7: Profile Enrichment
    chatting_user_ids = ChatConversation.distinct.pluck(:user_id)
    @profile_stats = compute_profile_stats(chatting_user_ids)

    # Section 8: Engagement
    @engagement_stats = compute_engagement_stats
  end

  def show
    @conversation = ChatConversation.includes(:user).find(params[:id])
    @messages = @conversation.chat_messages.by_created

    # Batch-load all cited sources in one query
    all_source_ids = @messages.flat_map { |m| Array(m.cited_source_ids) }.compact.uniq
    @sources_by_id = all_source_ids.any? ? ContentSource.where(id: all_source_ids).index_by(&:id) : {}
  end

  private

  def compute_profile_stats(user_ids)
    return empty_profile_stats if user_ids.empty?

    profiles = UserPoliticalProfile.where(user_id: user_ids)
    memories = UserMemory.where(user_id: user_ids).active

    {
      total_chatting_users: user_ids.size,
      users_with_profile: profiles.count,
      avg_completeness: profiles.average(:completeness_score).to_f.round(1),
      completeness_buckets: {
        low: profiles.where("completeness_score <= 25").count,
        medium: profiles.where("completeness_score > 25 AND completeness_score <= 50").count,
        high: profiles.where("completeness_score > 50 AND completeness_score <= 75").count,
        excellent: profiles.where("completeness_score > 75").count
      },
      total_memories: memories.count,
      memories_per_user: user_ids.size > 0 ? (memories.count.to_f / user_ids.size).round(1) : 0,
      memory_categories: memories.group(:category).count.sort_by { |_, v| -v },
      users_with_address: User.where(id: user_ids).where.not(city: [nil, ""]).count,
      users_with_district: User.where(id: user_ids).where.not(districts: nil).count
    }
  end

  def empty_profile_stats
    {
      total_chatting_users: 0, users_with_profile: 0, avg_completeness: 0,
      completeness_buckets: { low: 0, medium: 0, high: 0, excellent: 0 },
      total_memories: 0, memories_per_user: 0, memory_categories: [],
      users_with_address: 0, users_with_district: 0
    }
  end

  def compute_engagement_stats
    convos_per_user = ChatConversation.group(:user_id).count
    total_users = convos_per_user.size
    return empty_engagement_stats if total_users == 0

    # Return rate
    users_2plus = convos_per_user.count { |_, c| c >= 2 }
    users_3plus = convos_per_user.count { |_, c| c >= 3 }
    users_5plus = convos_per_user.count { |_, c| c >= 5 }

    # New vs returning this week
    week_ago = 7.days.ago
    users_this_week = ChatConversation.where("updated_at >= ?", week_ago)
                        .distinct.pluck(:user_id)
    users_with_prior = ChatConversation.where(user_id: users_this_week)
                         .where("created_at < ?", week_ago)
                         .distinct.pluck(:user_id)
    new_this_week = users_this_week.size - users_with_prior.size
    returning_this_week = users_with_prior.size

    # Conversation count distribution (for histogram)
    distribution = Hash.new(0)
    convos_per_user.each_value { |c| distribution[[c, 10].min] += 1 }

    {
      total_users: total_users,
      return_2plus: users_2plus,
      return_3plus: users_3plus,
      return_5plus: users_5plus,
      return_rate_2plus: ((users_2plus.to_f / total_users) * 100).round(1),
      return_rate_3plus: ((users_3plus.to_f / total_users) * 100).round(1),
      return_rate_5plus: ((users_5plus.to_f / total_users) * 100).round(1),
      new_this_week: new_this_week,
      returning_this_week: returning_this_week,
      distribution: distribution.sort_by(&:first)
    }
  end

  def load_tools_by_conversation(conv_ids)
    return {} if conv_ids.empty?
    ChatMessage.where(chat_conversation_id: conv_ids, role: "assistant")
      .where("metadata->'tool_calls' IS NOT NULL")
      .pluck(:chat_conversation_id, Arel.sql("metadata->'tool_calls'"))
      .group_by(&:first)
      .transform_values { |rows| rows.flat_map { |_, tc| Array(tc).filter_map { |t| t&.dig("name") } }.uniq }
  end

  def empty_engagement_stats
    {
      total_users: 0, return_2plus: 0, return_3plus: 0, return_5plus: 0,
      return_rate_2plus: 0, return_rate_3plus: 0, return_rate_5plus: 0,
      new_this_week: 0, returning_this_week: 0, distribution: []
    }
  end
end
