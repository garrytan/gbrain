# frozen_string_literal: true

# Single authorization policy for Gatekeeper.
# Answers: "what role does this user have in this newsroom?"
#
#   policy = NewsroomPolicy.new(user: current_user, newsroom: Current.newsroom)
#   policy.role                                # => :editor
#   policy.editor.authorized?                  # => true (cascading)
#   policy.editor.authorize!                   # => raise or self
#   policy.editor.scope(Post, owned_by: :author)  # => role-filtered scope
#   policy.scope(Post)                         # => newsroom boundary only
#
class NewsroomPolicy
  ROLES = %i[author editor admin].freeze

  attr_reader :user, :newsroom

  def initialize(user:, newsroom:)
    @user = user
    @newsroom = newsroom
  end

  def role
    return nil unless membership
    membership.role.to_sym
  end

  def super_admin = Role.new(self, :super_admin)
  def admin       = Role.new(self, :admin)
  def editor      = Role.new(self, :editor)
  def author      = Role.new(self, :author)

  # Policy-level scope — just the newsroom boundary.
  def scope(relation)
    relation.where(newsroom: newsroom)
  end

  private

  def membership
    return @membership if defined?(@membership)
    @membership = user&.newsroom_memberships&.find_by(newsroom: newsroom)
  end

  # Role value object. Handles authorization checks and scoping.
  #
  # Cascading: admin.authorized? is true for admins and super_admins.
  # editor.authorized? is true for editors, admins, and super_admins.
  # author.authorized? is true for authors, editors, admins, and super_admins.
  #
  class Role
    attr_reader :policy, :name

    def initialize(policy, name)
      @policy = policy
      @name = name
    end

    def authorized?
      case name
      when :super_admin
        policy.user&.admin? || false
      when :admin
        policy.super_admin.authorized? || policy.role == :admin
      when :editor
        policy.admin.authorized? || policy.role == :editor
      when :author
        policy.editor.authorized? || policy.role == :author
      else
        false
      end
    end

    def authorize!
      raise Gatekeeper::NotAuthorizedError unless authorized?
      self
    end

    # Role-filtered scope. Passes through the policy's newsroom scope,
    # then narrows by ownership for roles below editor.
    #
    #   policy.editor.scope(Post)                      # => Post.where(newsroom:)
    #   policy.author.scope(Post, owned_by: :author)   # => Post.where(newsroom:, author: user)
    #   policy.editor.scope(Post, owned_by: :author)   # => Post.where(newsroom:) (editors see all)
    #
    def scope(relation, owned_by: nil)
      base = policy.scope(relation)
      if owned_by && !policy.editor.authorized?
        base.where(owned_by => policy.user)
      else
        base
      end
    end
  end
end
